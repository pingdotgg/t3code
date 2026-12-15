import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  AuthTerminalOperateScope,
  EnvironmentId,
  PeerLink,
  PeerLinkSummary,
  ScheduledTaskId,
  ThreadId,
  WS_METHODS,
  type AuthEnvironmentScope,
  type AuthSessionState,
  type PeerLinkSummary as PeerLinkSummaryType,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { requestGuarded, runStreamGuarded } from "../src/rpc/client.ts";
import { createCommandPermissions } from "../src/state/commandPermissions.ts";
import { createPeerLinkEnvironmentAtoms } from "../src/state/peerLinks.ts";
import { createEnvironmentSessionAtoms } from "../src/state/session.ts";
import type { FakeHost, FakeSessionOverride } from "../testkit/FakeHost.ts";
import * as Story from "../testkit/story/Story.ts";

const encodePeerLink = Schema.encodeSync(PeerLink);
const encodePeerLinksList = Schema.encodeSync(
  Schema.Struct({ links: Schema.Array(PeerLinkSummary) }),
);

const ENV_ID = EnvironmentId.make("target");
const OTHER_ID = EnvironmentId.make("other");

const TARGET_HOST = Story.Host.define(ENV_ID, {
  label: "Target Host",
  httpBaseUrl: "https://target.example.test",
});
const OTHER_HOST = Story.Host.define(OTHER_ID, {
  label: "Other Host",
  httpBaseUrl: "https://other.example.test",
});

const PEER_SUMMARY: PeerLinkSummaryType = {
  environmentId: EnvironmentId.make("peer"),
  label: "Box",
  urls: ["https://box.example.test"],
  access: "auto",
  linkedAt: DateTime.makeUnsafe("2026-10-01T12:00:00Z"),
  expiresAt: DateTime.makeUnsafe("2026-10-31T12:00:00Z"),
  lastReachedAt: null,
  lastError: null,
  status: "reachable",
};

const makeAtomRuntime = Effect.fn("CommandPermissionsStory.makeAtomRuntime")(function* (
  state: Story.ClientStoryState,
) {
  const clock = yield* Clock.Clock;
  const scheduler = yield* Scheduler.Scheduler;
  return Atom.runtime(
    Layer.mergeAll(
      state.runtimeLayer(),
      Layer.succeed(Clock.Clock, clock),
      Layer.succeed(Scheduler.Scheduler, scheduler),
    ),
  );
});

const sessionRequestCount = (host: FakeHost) =>
  host.httpRequests.filter((request) => request.pathname === "/api/auth/session").length;

const exactGrant = (scopes: ReadonlyArray<AuthEnvironmentScope>): FakeSessionOverride => ({
  authenticated: true,
  scopes,
  permissions: scopes,
});

const awaitSessionAfter = (
  registry: AtomRegistry.AtomRegistry,
  sessionAtom: Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>,
  host: FakeHost,
  minRequests: number,
) =>
  Story.awaitAtom(
    registry,
    sessionAtom,
    (result) =>
      sessionRequestCount(host) >= minRequests && !AsyncResult.isInitial(result) && !result.waiting,
  );

const updateSession = Effect.fn("CommandPermissionsStory.updateSession")(function* (
  registry: AtomRegistry.AtomRegistry,
  sessionAtom: Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>,
  host: FakeHost,
  override: FakeSessionOverride | null,
  mount = false,
) {
  const nextRequestCount = sessionRequestCount(host) + 1;
  host.setSessionOverride(override);
  if (mount) {
    yield* AtomRegistry.mount(registry, sessionAtom);
  } else {
    registry.refresh(sessionAtom);
  }
  return yield* awaitSessionAfter(registry, sessionAtom, host, nextRequestCount);
});

const gatedSessionResponse = Effect.fn("CommandPermissionsStory.gatedSessionResponse")(function* (
  host: FakeHost,
  started: Deferred.Deferred<void>,
  release: Deferred.Deferred<void>,
  scopes: ReadonlyArray<AuthEnvironmentScope>,
) {
  yield* Deferred.succeed(started, undefined);
  yield* Deferred.await(release);
  return Response.json({
    authenticated: true,
    auth: host.serverConfig.auth,
    sessionMethod: "bearer-access-token",
    role: "owner",
    scopes,
    permissions: scopes,
  });
});

const expectAuthDeniedExit = <A, E>(
  exit: Exit.Exit<A, E>,
  requiredPermission: AuthEnvironmentScope,
) => {
  expect(exit._tag).toBe("Failure");
  if (exit._tag === "Failure") {
    expect(Cause.squash(exit.cause)).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredPermission,
    });
  }
};

describe("Spec: Command Permissions and Scope Enforcement", () => {
  it.effect(
    "enforces per-environment isolation, static/multi/dynamic scopes, and exact vs legacy grants",
    () =>
      Story.make({
        name: "permissions-scope-enforcement-matrix",
        hosts: [TARGET_HOST, OTHER_HOST],
      })(
        Story.Client.registerBearer(TARGET_HOST, { bearerToken: "target-token" }),
        Story.Client.registerBearer(OTHER_HOST, { bearerToken: "other-token" }),
        Story.Client.awaitConnected(TARGET_HOST),
        Story.Client.awaitConnected(OTHER_HOST),
        Story.do("verify isolation, static, multi, dynamic, and legacy rules", (state) =>
          Effect.gen(function* () {
            const targetHost = state.host(TARGET_HOST);
            const otherHost = state.host(OTHER_HOST);
            const atomRuntime = yield* makeAtomRuntime(state);
            const registry = yield* Story.atomRegistry();
            const sessions = createEnvironmentSessionAtoms(atomRuntime);
            const targetSession = sessions.sessionStateAtom(ENV_ID);
            const otherSession = sessions.sessionStateAtom(OTHER_ID);

            const setTarget = (override: FakeSessionOverride | null) =>
              updateSession(registry, targetSession, targetHost, override);
            const grant = (...scopes: ReadonlyArray<AuthEnvironmentScope>) =>
              setTarget(exactGrant(scopes));

            yield* updateSession(
              registry,
              targetSession,
              targetHost,
              exactGrant([AuthOrchestrationOperateScope]),
              true,
            );
            yield* updateSession(registry, otherSession, otherHost, exactGrant([]), true);

            // Per-environment isolation and referential memoization of permissionAtom.
            const deleteTask = createCommandPermissions(
              atomRuntime,
              WS_METHODS.scheduledTasksDelete,
            );
            expect(registry.get(deleteTask.permissionAtom(ENV_ID))).toBe(true);
            expect(deleteTask.permissionAtom(ENV_ID)).toBe(deleteTask.permissionAtom(ENV_ID));
            yield* deleteTask.authorize(registry, ENV_ID);
            expect(registry.get(deleteTask.permissionAtom(OTHER_ID))).toBe(false);
            expect((yield* deleteTask.authorize(registry, OTHER_ID).pipe(Effect.flip))._tag).toBe(
              "EnvironmentAuthorizationError",
            );

            // Representative static single-scope commands.
            const staticCases = [
              { method: WS_METHODS.serverRefreshProviders, scope: AuthOrchestrationReadScope },
              {
                method: WS_METHODS.serverReclaimDatabaseSpace,
                scope: AuthEnvironmentMaintainScope,
              },
              { method: WS_METHODS.providerMcpSignInStart, scope: AuthProvidersManageScope },
              { method: WS_METHODS.workflowsSaveDefinition, scope: AuthTerminalOperateScope },
              { method: WS_METHODS.peerLinksAnswerRequest, scope: AuthAccessWriteScope },
            ] as const;

            for (const { method, scope } of staticCases) {
              const command = createCommandPermissions(atomRuntime, method);
              yield* grant(AuthOrchestrationOperateScope);
              expect(registry.get(command.permissionAtom(ENV_ID))).toBe(false);
              expect(yield* command.authorize(registry, ENV_ID).pipe(Effect.flip)).toMatchObject({
                _tag: "EnvironmentAuthorizationError",
                requiredPermission: scope,
              });

              yield* grant(scope);
              expect(registry.get(command.permissionAtom(ENV_ID))).toBe(true);
              yield* command.authorize(registry, ENV_ID);
              expect(registry.get(command.permissionAtom(OTHER_ID))).toBe(false);
              expect((yield* command.authorize(registry, OTHER_ID).pipe(Effect.flip))._tag).toBe(
                "EnvironmentAuthorizationError",
              );

              yield* grant();
              expect(registry.get(command.permissionAtom(ENV_ID))).toBe(false);
              expect((yield* command.authorize(registry, ENV_ID).pipe(Effect.flip))._tag).toBe(
                "EnvironmentAuthorizationError",
              );
            }

            // Multi-scope command requires every listed grant.
            const secretScopes = [AuthSettingsWriteScope, AuthProvidersManageScope] as const;
            const checkSecret = createCommandPermissions(
              atomRuntime,
              WS_METHODS.serverCheckSecretSource,
            );
            yield* grant(AuthOrchestrationOperateScope);
            expect(registry.get(checkSecret.permissionAtom(ENV_ID))).toBe(false);
            for (const missing of secretScopes) {
              yield* grant(...secretScopes.filter((scope) => scope !== missing));
              expect(registry.get(checkSecret.permissionAtom(ENV_ID))).toBe(false);
              expect((yield* checkSecret.authorize(registry, ENV_ID).pipe(Effect.flip))._tag).toBe(
                "EnvironmentAuthorizationError",
              );
            }
            yield* grant(...secretScopes);
            expect(registry.get(checkSecret.permissionAtom(ENV_ID))).toBe(true);
            yield* checkSecret.authorize(registry, ENV_ID);

            // Dynamic input scopes: vcsInit, gitPreparePullRequestThread, gitRunStackedAction.
            const gitInit = createCommandPermissions(atomRuntime, WS_METHODS.vcsInit);
            const preparePr = createCommandPermissions(
              atomRuntime,
              WS_METHODS.gitPreparePullRequestThread,
            );
            const stackedAction = createCommandPermissions(
              atomRuntime,
              WS_METHODS.gitRunStackedAction,
            );
            const threadId = ThreadId.make("thread");
            const prepareInput = { cwd: "/repo", reference: "123", mode: "worktree", threadId };
            const stackedActions = [
              "commit",
              "push",
              "commit_push",
              "create_pr",
              "commit_push_pr",
            ] as const;

            yield* grant(AuthOrchestrationOperateScope);
            expect(
              (yield* gitInit.authorize(registry, ENV_ID).pipe(Effect.flip)).requiredPermission,
            ).toBe(AuthSourceControlWriteScope);

            yield* grant(AuthSourceControlWriteScope);
            yield* gitInit.authorize(registry, ENV_ID);
            expect(registry.get(preparePr.permissionAtom(ENV_ID, prepareInput))).toBe(false);
            expect(
              (yield* preparePr.authorize(registry, ENV_ID, prepareInput).pipe(Effect.flip))
                .requiredScope,
            ).toBe(AuthOrchestrationOperateScope);
            yield* preparePr.authorize(registry, ENV_ID, { ...prepareInput, threadId: undefined });

            for (const action of stackedActions) {
              const input = { actionId: "action", cwd: "/repo", action };
              const withThread = { ...input, threadId };
              expect(registry.get(stackedAction.permissionAtom(ENV_ID, input))).toBe(true);
              yield* stackedAction.authorize(registry, ENV_ID, input);

              const readsThread = action === "create_pr" || action === "commit_push_pr";
              expect(registry.get(stackedAction.permissionAtom(ENV_ID, withThread))).toBe(
                !readsThread,
              );
              if (readsThread) {
                expect(
                  yield* stackedAction.authorize(registry, ENV_ID, withThread).pipe(Effect.flip),
                ).toMatchObject({ requiredPermission: AuthOrchestrationReadScope });
              } else {
                yield* stackedAction.authorize(registry, ENV_ID, withThread);
              }
            }

            yield* grant(AuthSourceControlWriteScope, AuthOrchestrationOperateScope);
            expect(registry.get(preparePr.permissionAtom(ENV_ID, prepareInput))).toBe(true);
            yield* preparePr.authorize(registry, ENV_ID, prepareInput);

            yield* grant(AuthSourceControlWriteScope, AuthOrchestrationReadScope);
            for (const action of stackedActions) {
              const withThread = { actionId: "action", cwd: "/repo", action, threadId };
              expect(registry.get(stackedAction.permissionAtom(ENV_ID, withThread))).toBe(true);
              yield* stackedAction.authorize(registry, ENV_ID, withThread);
            }

            // Exact empty permissions vs legacy omitted permissions fallback.
            yield* setTarget({
              authenticated: true,
              scopes: [AuthOrchestrationOperateScope],
              permissions: [],
            });
            expect(registry.get(gitInit.permissionAtom(ENV_ID))).toBe(false);
            expect(yield* gitInit.authorize(registry, ENV_ID).pipe(Effect.flip)).toMatchObject({
              requiredPermission: AuthSourceControlWriteScope,
              requiredScope: AuthOrchestrationOperateScope,
            });

            yield* setTarget({ authenticated: true, scopes: [AuthOrchestrationOperateScope] });
            expect(registry.get(gitInit.permissionAtom(ENV_ID))).toBe(true);
            yield* gitInit.authorize(registry, ENV_ID);

            targetHost.setGrantedScopes([AuthOrchestrationOperateScope]);
            yield* setTarget(null);
            expect(registry.get(gitInit.permissionAtom(ENV_ID))).toBe(true);
            yield* gitInit.authorize(registry, ENV_ID);
          }),
        ),
      ),
  );

  it.effect(
    "handles session lifecycle states, peer-link command guarding, and unguarded RPC rejection",
    () => {
      let links: ReadonlyArray<PeerLinkSummaryType> = [];
      const linkPayloads: Array<unknown> = [];
      const unlinkPayloads: Array<unknown> = [];
      let unguardedWrites = 0;

      return Story.make({
        name: "permissions-lifecycle-peer-links-and-unguarded-rpc",
        hosts: [TARGET_HOST, OTHER_HOST],
      })(
        Story.Host.configure(TARGET_HOST, "handle peerLinks and guarded RPC counters", (host) => {
          host.setRpcHandler(WS_METHODS.peerLinksList, ({ socket, request }) =>
            Effect.sync(() => socket.sendExitSuccess(request.id, encodePeerLinksList({ links }))),
          );
          host.setRpcHandler(WS_METHODS.peerLinksLink, ({ socket, request }) =>
            Effect.sync(() => {
              linkPayloads.push(request.payload);
              links = [PEER_SUMMARY];
              socket.sendExitSuccess(request.id, encodePeerLink(PEER_SUMMARY));
            }),
          );
          host.setRpcHandler(WS_METHODS.peerLinksUnlink, ({ socket, request }) =>
            Effect.sync(() => {
              unlinkPayloads.push(request.payload);
              links = [];
              socket.sendExitSuccess(request.id, { removed: true });
            }),
          );
          host.setRpcHandler(WS_METHODS.scheduledTasksDelete, ({ socket, request }) =>
            Effect.sync(() => {
              unguardedWrites += 1;
              socket.sendExitSuccess(request.id, { id: ScheduledTaskId.make("task") });
            }),
          );
          host.setRpcHandler(WS_METHODS.gitRunStackedAction, ({ socket, request }) =>
            Effect.sync(() => {
              unguardedWrites += 1;
              socket.sendExitSuccess(request.id, null);
            }),
          );
        }),
        Story.Client.registerBearer(TARGET_HOST, { bearerToken: "target-token" }),
        Story.Client.registerBearer(OTHER_HOST, { bearerToken: "other-token" }),
        Story.Client.awaitConnected(TARGET_HOST),
        Story.Client.awaitConnected(OTHER_HOST),
        Story.do("exercise session lifecycle, peerLinks guarding, and unguarded RPCs", (state) =>
          Effect.gen(function* () {
            const targetHost = state.host(TARGET_HOST);
            const otherHost = state.host(OTHER_HOST);
            const atomRuntime = yield* makeAtomRuntime(state);
            const deleteTask = createCommandPermissions(
              atomRuntime,
              WS_METHODS.scheduledTasksDelete,
            );

            // 1. Gated initial /api/auth/session suspends authorize until grant arrives.
            const initialRegistry = yield* Story.atomRegistry();
            const initialStarted = Deferred.makeUnsafe<void>();
            const releaseInitial = Deferred.makeUnsafe<void>();
            targetHost.setHttpHandler("/api/auth/session", () =>
              gatedSessionResponse(targetHost, initialStarted, releaseInitial, [
                AuthOrchestrationOperateScope,
              ]),
            );
            const pendingAuth = yield* deleteTask
              .authorize(initialRegistry, ENV_ID)
              .pipe(Effect.forkChild);
            yield* Deferred.await(initialStarted);
            yield* Effect.yieldNow;
            expect(pendingAuth.pollUnsafe()).toBeUndefined();
            yield* Deferred.succeed(releaseInitial, undefined);
            yield* Fiber.join(pendingAuth);
            expect(initialRegistry.get(deleteTask.permissionAtom(ENV_ID))).toBe(true);

            // 2. HTTP 500 -> denied, authenticated:false -> denied, waiting(success) -> accepted.
            const registry = yield* Story.atomRegistry();
            const sessions = createEnvironmentSessionAtoms(atomRuntime);
            const targetSession = sessions.sessionStateAtom(ENV_ID);
            const otherSession = sessions.sessionStateAtom(OTHER_ID);
            const setTarget = (override: FakeSessionOverride | null) =>
              updateSession(registry, targetSession, targetHost, override);

            targetHost.setHttpHandler("/api/auth/session", () =>
              Effect.succeed(new Response("internal error", { status: 500 })),
            );
            yield* AtomRegistry.mount(registry, targetSession);
            expect((yield* Story.awaitAtomSettled(registry, targetSession))._tag).toBe("Failure");
            expect(registry.get(deleteTask.permissionAtom(ENV_ID))).toBe(false);
            expect((yield* deleteTask.authorize(registry, ENV_ID).pipe(Effect.flip))._tag).toBe(
              "EnvironmentAuthorizationError",
            );

            targetHost.setHttpHandler("/api/auth/session", undefined);
            const unauthenticatedResult = yield* setTarget({
              authenticated: false,
              scopes: [AuthOrchestrationOperateScope],
              permissions: [AuthOrchestrationOperateScope],
            });
            expect(unauthenticatedResult._tag).toBe("Success");
            expect(registry.get(deleteTask.permissionAtom(ENV_ID))).toBe(false);
            expect((yield* deleteTask.authorize(registry, ENV_ID).pipe(Effect.flip))._tag).toBe(
              "EnvironmentAuthorizationError",
            );

            const grantedResult = yield* setTarget(exactGrant([AuthOrchestrationOperateScope]));
            expect(grantedResult._tag).toBe("Success");
            expect(registry.get(deleteTask.permissionAtom(ENV_ID))).toBe(true);

            const refreshStarted = Deferred.makeUnsafe<void>();
            const releaseRefresh = Deferred.makeUnsafe<void>();
            targetHost.setHttpHandler("/api/auth/session", () =>
              gatedSessionResponse(targetHost, refreshStarted, releaseRefresh, [
                AuthOrchestrationOperateScope,
              ]),
            );
            const refreshRequestCount = sessionRequestCount(targetHost) + 1;
            registry.refresh(targetSession);
            yield* Deferred.await(refreshStarted);

            const refreshing = registry.get(targetSession);
            expect(refreshing._tag).toBe("Success");
            expect(refreshing.waiting).toBe(true);
            expect(registry.get(deleteTask.permissionAtom(ENV_ID))).toBe(true);
            yield* deleteTask.authorize(registry, ENV_ID);

            yield* Deferred.succeed(releaseRefresh, undefined);
            yield* awaitSessionAfter(registry, targetSession, targetHost, refreshRequestCount);
            targetHost.setHttpHandler("/api/auth/session", undefined);

            // 3. End-to-end peerLinks guarding across target (read-only) and other (write).
            const peerLinks = createPeerLinkEnvironmentAtoms(atomRuntime);
            yield* updateSession(
              registry,
              otherSession,
              otherHost,
              exactGrant([AuthAccessWriteScope]),
              true,
            );
            yield* setTarget(exactGrant([AuthAccessReadScope]));

            const list = peerLinks.list({ environmentId: ENV_ID, input: {} });
            yield* AtomRegistry.mount(registry, list);
            expect(yield* Story.awaitAtomSuccess(registry, list)).toEqual({ links: [] });

            const linkInput = {
              url: PEER_SUMMARY.urls[0]!,
              pairingCode: "test-code",
              access: PEER_SUMMARY.access,
            };
            const runLink = Effect.exit(
              peerLinks.link.run(registry, { environmentId: ENV_ID, input: linkInput }),
            );
            const runUnlink = Effect.exit(
              peerLinks.unlink.run(registry, {
                environmentId: ENV_ID,
                input: { environmentId: PEER_SUMMARY.environmentId },
              }),
            );
            const socket = targetHost.sockets[0]!;

            expect(registry.get(peerLinks.link.permissionAtom(ENV_ID))).toBe(false);
            expectAuthDeniedExit(yield* runLink, AuthAccessWriteScope);
            expect(linkPayloads).toHaveLength(0);
            expect(socket.sentRequests(WS_METHODS.peerLinksLink)).toHaveLength(0);

            yield* setTarget(exactGrant([AuthAccessReadScope, AuthAccessWriteScope]));
            expect(registry.get(peerLinks.link.permissionAtom(ENV_ID))).toBe(true);
            expect((yield* runLink)._tag).toBe("Success");
            expect(linkPayloads).toEqual([linkInput]);
            expect(yield* Story.awaitAtomSuccess(registry, list)).toEqual({
              links: [PEER_SUMMARY],
            });

            yield* setTarget(exactGrant([AuthAccessReadScope]));
            expect(registry.get(peerLinks.unlink.permissionAtom(ENV_ID))).toBe(false);
            expectAuthDeniedExit(yield* runUnlink, AuthAccessWriteScope);
            expect(unlinkPayloads).toHaveLength(0);
            expect(socket.sentRequests(WS_METHODS.peerLinksUnlink)).toHaveLength(0);
            expect(yield* Story.awaitAtomSuccess(registry, list)).toEqual({
              links: [PEER_SUMMARY],
            });

            yield* setTarget(exactGrant([AuthAccessReadScope, AuthAccessWriteScope]));
            expect(registry.get(peerLinks.unlink.permissionAtom(ENV_ID))).toBe(true);
            expect((yield* runUnlink)._tag).toBe("Success");
            expect(unlinkPayloads).toEqual([{ environmentId: PEER_SUMMARY.environmentId }]);
            expect(yield* Story.awaitAtomSuccess(registry, list)).toEqual({ links: [] });

            // 4. Direct requestGuarded / runStreamGuarded outside RpcPermissionGuard fail before socket.
            const unary = yield* state
              .registry()
              .run(
                ENV_ID,
                requestGuarded(WS_METHODS.scheduledTasksDelete, {
                  id: ScheduledTaskId.make("task"),
                }),
              )
              .pipe(Effect.flip);
            const streamed = yield* state
              .registry()
              .run(
                ENV_ID,
                runStreamGuarded(WS_METHODS.gitRunStackedAction, {
                  actionId: "test-action",
                  cwd: "/repo",
                  action: "commit",
                }).pipe(Stream.runDrain),
              )
              .pipe(Effect.flip);
            expect(unary._tag).toBe("EnvironmentAuthorizationError");
            expect(streamed._tag).toBe("EnvironmentAuthorizationError");
            expect(unguardedWrites).toBe(0);
            expect(socket.sentRequests(WS_METHODS.scheduledTasksDelete)).toHaveLength(0);
            expect(socket.sentRequests(WS_METHODS.gitRunStackedAction)).toHaveLength(0);
          }),
        ),
      );
    },
  );
});
