import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthEnvironmentMaintainScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  AuthTerminalOperateScope,
  EnvironmentId,
  PeerLink,
  PeerLinkSummary,
  ProjectId,
  ProjectReadFileError,
  ProjectReadFileResult,
  ScheduledTaskId,
  ThreadId,
  WS_METHODS,
  type AuthEnvironmentScope,
  type AuthSessionState,
  type PeerLinkSummary as PeerLinkSummaryType,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { requestGuarded, runStreamGuarded } from "../src/rpc/client.ts";
import { createCommandPermissions } from "../src/state/commandPermissions.ts";
import type { EnvironmentProject } from "../src/state/models.ts";
import { createPeerLinkEnvironmentAtoms } from "../src/state/peerLinks.ts";
import { createProjectEnvironmentAtoms } from "../src/state/projectCommands.ts";
import { createEnvironmentSessionAtoms } from "../src/state/session.ts";
import type { FakeHost, FakeSessionOverride } from "../testkit/FakeHost.ts";
import * as Story from "../testkit/story/Story.ts";

const encodePeerLink = Schema.encodeSync(PeerLink);
const encodePeerLinksList = Schema.encodeSync(
  Schema.Struct({ links: Schema.Array(PeerLinkSummary) }),
);
const encodeReadFileResult = Schema.encodeSync(ProjectReadFileResult);
const encodeReadFileError = Schema.encodeSync(ProjectReadFileError);

const ENV_ID = EnvironmentId.make("target");
const OTHER_ID = EnvironmentId.make("other");
const SCRATCH_PROJECT_ID = ProjectId.make("scratch");

const SCRATCH_PROJECT: EnvironmentProject = {
  id: SCRATCH_PROJECT_ID,
  environmentId: ENV_ID,
  title: "Scratch",
  workspaceRoot: "/scratch",
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-10-01T12:00:00.000Z",
  updatedAt: "2026-10-01T12:00:00.000Z",
  isScratch: true,
};

const makeTargetHost = () =>
  Story.Host.define(ENV_ID, {
    label: "Target Host",
    httpBaseUrl: "https://target.example.test",
  });

const makeOtherHost = () =>
  Story.Host.define(OTHER_ID, {
    label: "Other Host",
    httpBaseUrl: "https://other.example.test",
  });

const makeAtomRuntime = Effect.fn("PermissionsStory.makeAtomRuntime")(function* (
  state: Story.ClientStoryState,
) {
  const clock = yield* Clock.Clock;
  const scheduler = yield* Scheduler.Scheduler;
  const layer = Layer.mergeAll(
    state.runtimeLayer(),
    Layer.succeed(Clock.Clock, clock),
    Layer.succeed(Scheduler.Scheduler, scheduler),
  );
  return Atom.runtime(layer);
});

const makeScopedRegistry = (options?: Parameters<typeof AtomRegistry.make>[0]) =>
  Effect.acquireRelease(
    Effect.sync(() => AtomRegistry.make(options)),
    (registry) => Effect.sync(() => registry.dispose()),
  );

const countSessionRequests = (host: FakeHost): number =>
  host.httpRequests.filter((request) => request.pathname === "/api/auth/session").length;

const exactGrant = (scopes: ReadonlyArray<AuthEnvironmentScope>): FakeSessionOverride => ({
  authenticated: true,
  scopes,
  permissions: scopes,
});

const operateGrant = (allowed: boolean): FakeSessionOverride =>
  exactGrant(allowed ? [AuthOrchestrationOperateScope] : []);

const awaitSessionSettledAfter = (
  registry: AtomRegistry.AtomRegistry,
  sessionAtom: Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>,
  host: FakeHost,
  minRequests: number,
) =>
  AtomRegistry.toStream(registry, sessionAtom).pipe(
    Stream.filter(
      (result) =>
        countSessionRequests(host) >= minRequests && result._tag !== "Initial" && !result.waiting,
    ),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

const setAndRefreshSession = Effect.fn("PermissionsStory.setAndRefreshSession")(function* (input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly sessionAtom: Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>;
  readonly host: FakeHost;
  readonly override: FakeSessionOverride | null;
}) {
  const nextRequestCount = countSessionRequests(input.host) + 1;
  input.host.setSessionOverride(input.override);
  input.registry.refresh(input.sessionAtom);
  return yield* awaitSessionSettledAfter(
    input.registry,
    input.sessionAtom,
    input.host,
    nextRequestCount,
  );
});

const mountAndLoadSession = Effect.fn("PermissionsStory.mountAndLoadSession")(function* (input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly sessionAtom: Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>;
  readonly host: FakeHost;
  readonly override: FakeSessionOverride | null;
}) {
  const nextRequestCount = countSessionRequests(input.host) + 1;
  input.host.setSessionOverride(input.override);
  yield* AtomRegistry.mount(input.registry, input.sessionAtom);
  return yield* awaitSessionSettledAfter(
    input.registry,
    input.sessionAtom,
    input.host,
    nextRequestCount,
  );
});

describe("Spec: Command Permissions and Scope Enforcement", () => {
  it.effect("requires the destination read grant to refresh providers", () => {
    const envHost = makeTargetHost();
    const otherHost = makeOtherHost();
    const story = Story.make({
      name: "permissions-refresh-providers",
      hosts: [envHost, otherHost],
    });

    return story(
      Story.Client.registerBearer(envHost, { bearerToken: "target-token" }),
      Story.Client.registerBearer(otherHost, { bearerToken: "other-token" }),
      Story.Client.awaitConnected(envHost),
      Story.Client.awaitConnected(otherHost),
      Story.do("enforce orchestration:read across target and other environments", (state) =>
        Effect.gen(function* () {
          const atomRuntime = yield* makeAtomRuntime(state);
          const registry = yield* makeScopedRegistry();
          const sessions = createEnvironmentSessionAtoms(atomRuntime);
          const refresh = createCommandPermissions(atomRuntime, WS_METHODS.serverRefreshProviders);
          const targetSession = sessions.sessionStateAtom(ENV_ID);
          const otherSession = sessions.sessionStateAtom(OTHER_ID);

          yield* mountAndLoadSession({
            registry,
            sessionAtom: targetSession,
            host: state.host(envHost),
            override: operateGrant(true),
          });
          expect(registry.get(refresh.permissionAtom(ENV_ID))).toBe(false);
          expect((yield* refresh.authorize(registry, ENV_ID).pipe(Effect.flip))._tag).toBe(
            "EnvironmentAuthorizationError",
          );

          yield* setAndRefreshSession({
            registry,
            sessionAtom: targetSession,
            host: state.host(envHost),
            override: exactGrant([AuthOrchestrationReadScope]),
          });
          expect(registry.get(refresh.permissionAtom(ENV_ID))).toBe(true);
          yield* refresh.authorize(registry, ENV_ID);

          yield* mountAndLoadSession({
            registry,
            sessionAtom: otherSession,
            host: state.host(otherHost),
            override: operateGrant(false),
          });
          expect(registry.get(refresh.permissionAtom(OTHER_ID))).toBe(false);
          expect((yield* refresh.authorize(registry, OTHER_ID).pipe(Effect.flip))._tag).toBe(
            "EnvironmentAuthorizationError",
          );

          yield* setAndRefreshSession({
            registry,
            sessionAtom: targetSession,
            host: state.host(envHost),
            override: operateGrant(false),
          });
          expect(registry.get(refresh.permissionAtom(ENV_ID))).toBe(false);
          expect((yield* refresh.authorize(registry, ENV_ID).pipe(Effect.flip))._tag).toBe(
            "EnvironmentAuthorizationError",
          );
        }),
      ),
    );
  });

  it.effect.each([
    { method: WS_METHODS.serverReclaimDatabaseSpace, scope: AuthEnvironmentMaintainScope },
    { method: WS_METHODS.providerMcpSignInStart, scope: AuthProvidersManageScope },
  ])("requires the destination $scope grant for $method", ({ method, scope }) => {
    const envHost = makeTargetHost();
    const otherHost = makeOtherHost();
    const story = Story.make({
      name: `permissions-${method}`,
      hosts: [envHost, otherHost],
    });

    return story(
      Story.Client.registerBearer(envHost, { bearerToken: "target-token" }),
      Story.Client.registerBearer(otherHost, { bearerToken: "other-token" }),
      Story.Client.awaitConnected(envHost),
      Story.Client.awaitConnected(otherHost),
      Story.do(`verify ${scope} enforcement for ${method}`, (state) =>
        Effect.gen(function* () {
          const atomRuntime = yield* makeAtomRuntime(state);
          const registry = yield* makeScopedRegistry();
          const sessions = createEnvironmentSessionAtoms(atomRuntime);
          const command = createCommandPermissions(atomRuntime, method);
          const targetSession = sessions.sessionStateAtom(ENV_ID);
          const otherSession = sessions.sessionStateAtom(OTHER_ID);

          yield* mountAndLoadSession({
            registry,
            sessionAtom: targetSession,
            host: state.host(envHost),
            override: operateGrant(true),
          });
          expect(registry.get(command.permissionAtom(ENV_ID))).toBe(false);
          expect((yield* command.authorize(registry, ENV_ID).pipe(Effect.flip))._tag).toBe(
            "EnvironmentAuthorizationError",
          );

          yield* setAndRefreshSession({
            registry,
            sessionAtom: targetSession,
            host: state.host(envHost),
            override: exactGrant([scope]),
          });
          expect(registry.get(command.permissionAtom(ENV_ID))).toBe(true);
          yield* command.authorize(registry, ENV_ID);

          yield* mountAndLoadSession({
            registry,
            sessionAtom: otherSession,
            host: state.host(otherHost),
            override: operateGrant(false),
          });
          expect(registry.get(command.permissionAtom(OTHER_ID))).toBe(false);
        }),
      ),
    );
  });

  it.effect.each([
    {
      method: WS_METHODS.serverCheckSecretSource,
      scopes: [AuthSettingsWriteScope, AuthProvidersManageScope] as const,
    },
  ])("requires every destination grant in $scopes for $method", ({ method, scopes }) => {
    const envHost = makeTargetHost();
    const story = Story.make({
      name: `permissions-multi-scope-${method}`,
      hosts: [envHost],
    });

    return story(
      Story.Client.registerBearer(envHost, { bearerToken: "target-token" }),
      Story.Client.awaitConnected(envHost),
      Story.do(`verify all scopes in ${scopes.join(", ")} are required`, (state) =>
        Effect.gen(function* () {
          const atomRuntime = yield* makeAtomRuntime(state);
          const registry = yield* makeScopedRegistry();
          const sessions = createEnvironmentSessionAtoms(atomRuntime);
          const check = createCommandPermissions(atomRuntime, method);
          const targetSession = sessions.sessionStateAtom(ENV_ID);

          yield* mountAndLoadSession({
            registry,
            sessionAtom: targetSession,
            host: state.host(envHost),
            override: operateGrant(true),
          });
          expect(registry.get(check.permissionAtom(ENV_ID))).toBe(false);

          for (const missing of scopes) {
            const partial = scopes.filter((scope) => scope !== missing);
            yield* setAndRefreshSession({
              registry,
              sessionAtom: targetSession,
              host: state.host(envHost),
              override: exactGrant(partial),
            });
            expect(registry.get(check.permissionAtom(ENV_ID))).toBe(false);
            expect((yield* check.authorize(registry, ENV_ID).pipe(Effect.flip))._tag).toBe(
              "EnvironmentAuthorizationError",
            );
          }

          yield* setAndRefreshSession({
            registry,
            sessionAtom: targetSession,
            host: state.host(envHost),
            override: exactGrant(scopes),
          });
          expect(registry.get(check.permissionAtom(ENV_ID))).toBe(true);
          yield* check.authorize(registry, ENV_ID);
        }),
      ),
    );
  });

  it.effect.each([WS_METHODS.scheduledTasksDelete])(
    "uses the target grant for both availability and execution of %s",
    (method) => {
      const envHost = makeTargetHost();
      const otherHost = makeOtherHost();
      const story = Story.make({
        name: `permissions-target-isolation-${method}`,
        hosts: [envHost, otherHost],
      });

      return story(
        Story.Client.registerBearer(envHost, { bearerToken: "target-token" }),
        Story.Client.registerBearer(otherHost, { bearerToken: "other-token" }),
        Story.Client.awaitConnected(envHost),
        Story.Client.awaitConnected(otherHost),
        Story.do("verify referential memoization and per-environment isolation", (state) =>
          Effect.gen(function* () {
            const atomRuntime = yield* makeAtomRuntime(state);
            const registry = yield* makeScopedRegistry();
            const sessions = createEnvironmentSessionAtoms(atomRuntime);
            const permissions = createCommandPermissions(atomRuntime, method);
            const targetSession = sessions.sessionStateAtom(ENV_ID);
            const otherSession = sessions.sessionStateAtom(OTHER_ID);

            yield* mountAndLoadSession({
              registry,
              sessionAtom: targetSession,
              host: state.host(envHost),
              override: operateGrant(true),
            });
            expect(registry.get(permissions.permissionAtom(ENV_ID))).toBe(true);
            expect(permissions.permissionAtom(ENV_ID)).toBe(permissions.permissionAtom(ENV_ID));
            yield* permissions.authorize(registry, ENV_ID);

            yield* mountAndLoadSession({
              registry,
              sessionAtom: otherSession,
              host: state.host(otherHost),
              override: operateGrant(false),
            });
            expect(registry.get(permissions.permissionAtom(OTHER_ID))).toBe(false);
            const denied = yield* permissions.authorize(registry, OTHER_ID).pipe(Effect.flip);
            expect(denied._tag).toBe("EnvironmentAuthorizationError");
          }),
        ),
      );
    },
  );

  it.effect("saving workflow definitions takes more than operating threads", () => {
    const envHost = makeTargetHost();
    const story = Story.make({
      name: "permissions-workflows-save",
      hosts: [envHost],
    });

    return story(
      Story.Client.registerBearer(envHost, { bearerToken: "target-token" }),
      Story.Client.awaitConnected(envHost),
      Story.do("require terminal:operate rather than orchestration:operate", (state) =>
        Effect.gen(function* () {
          const atomRuntime = yield* makeAtomRuntime(state);
          const registry = yield* makeScopedRegistry();
          const sessions = createEnvironmentSessionAtoms(atomRuntime);
          const saving = createCommandPermissions(atomRuntime, WS_METHODS.workflowsSaveDefinition);
          const targetSession = sessions.sessionStateAtom(ENV_ID);

          yield* mountAndLoadSession({
            registry,
            sessionAtom: targetSession,
            host: state.host(envHost),
            override: operateGrant(true),
          });
          expect(registry.get(saving.permissionAtom(ENV_ID))).toBe(false);
          expect((yield* saving.authorize(registry, ENV_ID).pipe(Effect.flip))._tag).toBe(
            "EnvironmentAuthorizationError",
          );

          yield* setAndRefreshSession({
            registry,
            sessionAtom: targetSession,
            host: state.host(envHost),
            override: exactGrant([AuthTerminalOperateScope]),
          });
          expect(registry.get(saving.permissionAtom(ENV_ID))).toBe(true);
          yield* saving.authorize(registry, ENV_ID);
        }),
      ),
    );
  });

  it.effect("requires access management to answer a link request", () => {
    const envHost = makeTargetHost();
    const story = Story.make({
      name: "permissions-peer-links-answer",
      hosts: [envHost],
    });

    return story(
      Story.Client.registerBearer(envHost, { bearerToken: "target-token" }),
      Story.Client.awaitConnected(envHost),
      Story.do("require access:write for peerLinksAnswerRequest", (state) =>
        Effect.gen(function* () {
          const atomRuntime = yield* makeAtomRuntime(state);
          const registry = yield* makeScopedRegistry();
          const sessions = createEnvironmentSessionAtoms(atomRuntime);
          const answer = createCommandPermissions(atomRuntime, WS_METHODS.peerLinksAnswerRequest);
          const targetSession = sessions.sessionStateAtom(ENV_ID);

          yield* mountAndLoadSession({
            registry,
            sessionAtom: targetSession,
            host: state.host(envHost),
            override: operateGrant(true),
          });
          expect(registry.get(answer.permissionAtom(ENV_ID))).toBe(false);
          expect(
            (yield* answer.authorize(registry, ENV_ID).pipe(Effect.flip)).requiredPermission,
          ).toBe(AuthAccessWriteScope);

          yield* setAndRefreshSession({
            registry,
            sessionAtom: targetSession,
            host: state.host(envHost),
            override: exactGrant([AuthAccessWriteScope]),
          });
          expect(registry.get(answer.permissionAtom(ENV_ID))).toBe(true);
          yield* answer.authorize(registry, ENV_ID);
        }),
      ),
    );
  });

  it.effect(
    "requires source control alone for git, and both grants when attaching a worktree to a thread",
    () => {
      const envHost = makeTargetHost();
      const story = Story.make({
        name: "permissions-git-dynamic-scopes",
        hosts: [envHost],
      });

      return story(
        Story.Client.registerBearer(envHost, { bearerToken: "target-token" }),
        Story.Client.awaitConnected(envHost),
        Story.do("verify vcsInit and gitPreparePullRequestThread scope requirements", (state) =>
          Effect.gen(function* () {
            const atomRuntime = yield* makeAtomRuntime(state);
            const registry = yield* makeScopedRegistry();
            const sessions = createEnvironmentSessionAtoms(atomRuntime);
            const targetSession = sessions.sessionStateAtom(ENV_ID);

            yield* mountAndLoadSession({
              registry,
              sessionAtom: targetSession,
              host: state.host(envHost),
              override: operateGrant(true),
            });

            const git = createCommandPermissions(atomRuntime, WS_METHODS.vcsInit);
            expect(
              (yield* git.authorize(registry, ENV_ID).pipe(Effect.flip)).requiredPermission,
            ).toBe(AuthSourceControlWriteScope);

            yield* setAndRefreshSession({
              registry,
              sessionAtom: targetSession,
              host: state.host(envHost),
              override: exactGrant([AuthSourceControlWriteScope]),
            });
            yield* git.authorize(registry, ENV_ID);

            const prepare = createCommandPermissions(
              atomRuntime,
              WS_METHODS.gitPreparePullRequestThread,
            );
            const input = {
              cwd: "/repo",
              reference: "123",
              mode: "worktree",
              threadId: ThreadId.make("thread"),
            };
            expect(registry.get(prepare.permissionAtom(ENV_ID, input))).toBe(false);
            expect(
              (yield* prepare.authorize(registry, ENV_ID, input).pipe(Effect.flip)).requiredScope,
            ).toBe(AuthOrchestrationOperateScope);
            yield* prepare.authorize(registry, ENV_ID, { ...input, threadId: undefined });

            yield* setAndRefreshSession({
              registry,
              sessionAtom: targetSession,
              host: state.host(envHost),
              override: exactGrant([AuthSourceControlWriteScope, AuthOrchestrationOperateScope]),
            });
            expect(registry.get(prepare.permissionAtom(ENV_ID, input))).toBe(true);
            yield* prepare.authorize(registry, ENV_ID, input);
          }),
        ),
      );
    },
  );

  it.effect.each(["commit", "push", "commit_push", "create_pr", "commit_push_pr"] as const)(
    "%s needs thread read permission only when generating a PR from a thread",
    (action) => {
      const envHost = makeTargetHost();
      const story = Story.make({
        name: `permissions-stacked-action-${action}`,
        hosts: [envHost],
      });

      return story(
        Story.Client.registerBearer(envHost, { bearerToken: "target-token" }),
        Story.Client.awaitConnected(envHost),
        Story.do(`verify gitRunStackedAction(${action}) dynamic scopes`, (state) =>
          Effect.gen(function* () {
            const atomRuntime = yield* makeAtomRuntime(state);
            const registry = yield* makeScopedRegistry();
            const sessions = createEnvironmentSessionAtoms(atomRuntime);
            const command = createCommandPermissions(atomRuntime, WS_METHODS.gitRunStackedAction);
            const targetSession = sessions.sessionStateAtom(ENV_ID);

            const input = { actionId: "action", cwd: "/repo", action };
            const withThread = { ...input, threadId: ThreadId.make("thread") };

            yield* mountAndLoadSession({
              registry,
              sessionAtom: targetSession,
              host: state.host(envHost),
              override: exactGrant([AuthSourceControlWriteScope]),
            });
            expect(registry.get(command.permissionAtom(ENV_ID, input))).toBe(true);
            yield* command.authorize(registry, ENV_ID, input);

            const readsThread = action === "create_pr" || action === "commit_push_pr";
            expect(registry.get(command.permissionAtom(ENV_ID, withThread))).toBe(!readsThread);
            if (readsThread) {
              expect(
                yield* command.authorize(registry, ENV_ID, withThread).pipe(Effect.flip),
              ).toMatchObject({ requiredPermission: AuthOrchestrationReadScope });
            } else {
              yield* command.authorize(registry, ENV_ID, withThread);
            }

            yield* setAndRefreshSession({
              registry,
              sessionAtom: targetSession,
              host: state.host(envHost),
              override: exactGrant([AuthSourceControlWriteScope, AuthOrchestrationReadScope]),
            });
            expect(registry.get(command.permissionAtom(ENV_ID, withThread))).toBe(true);
            yield* command.authorize(registry, ENV_ID, withThread);
          }),
        ),
      );
    },
  );

  it.effect("waits for an initial grant while /api/auth/session is loading", () => {
    const envHost = makeTargetHost();
    const story = Story.make({
      name: "permissions-wait-initial-grant",
      hosts: [envHost],
    });

    return story(
      Story.Client.registerBearer(envHost, { bearerToken: "target-token" }),
      Story.Client.awaitConnected(envHost),
      Story.do(
        "gate initial /api/auth/session and verify authorize suspends until grant arrives",
        (state) =>
          Effect.gen(function* () {
            const host = state.host(envHost);
            const fetchStarted = Deferred.makeUnsafe<void>();
            const releaseFetch = Deferred.makeUnsafe<void>();
            host.setHttpHandler("/api/auth/session", () =>
              Effect.gen(function* () {
                yield* Deferred.succeed(fetchStarted, undefined);
                yield* Deferred.await(releaseFetch);
                return Response.json({
                  authenticated: true,
                  auth: host.serverConfig.auth,
                  sessionMethod: "bearer-access-token",
                  role: "owner",
                  scopes: [AuthOrchestrationOperateScope],
                  permissions: [AuthOrchestrationOperateScope],
                });
              }),
            );

            const atomRuntime = yield* makeAtomRuntime(state);
            const registry = yield* makeScopedRegistry();
            const permissions = createCommandPermissions(
              atomRuntime,
              WS_METHODS.scheduledTasksDelete,
            );

            const fiber = yield* permissions.authorize(registry, ENV_ID).pipe(Effect.forkChild);
            yield* Deferred.await(fetchStarted);
            yield* Effect.yieldNow;
            expect(fiber.pollUnsafe()).toBeUndefined();

            yield* Deferred.succeed(releaseFetch, undefined);
            yield* Fiber.join(fiber);
            expect(registry.get(permissions.permissionAtom(ENV_ID))).toBe(true);
          }),
      ),
    );
  });

  it.effect(
    "denies failed and unauthenticated sessions, but accepts a cached refreshing grant",
    () => {
      const envHost = makeTargetHost();
      const story = Story.make({
        name: "permissions-session-lifecycle",
        hosts: [envHost],
      });

      return story(
        Story.Client.registerBearer(envHost, { bearerToken: "target-token" }),
        Story.Client.awaitConnected(envHost),
        Story.do(
          "exercise HTTP 500 failure, authenticated:false, and gated background refresh",
          (state) =>
            Effect.gen(function* () {
              const host = state.host(envHost);
              const atomRuntime = yield* makeAtomRuntime(state);
              const registry = yield* makeScopedRegistry();
              const sessions = createEnvironmentSessionAtoms(atomRuntime);
              const permissions = createCommandPermissions(
                atomRuntime,
                WS_METHODS.scheduledTasksDelete,
              );
              const targetSession = sessions.sessionStateAtom(ENV_ID);

              // 1. HTTP 500 from /api/auth/session -> AsyncResult.failure -> denied
              host.setHttpHandler("/api/auth/session", () =>
                Effect.succeed(new Response("internal error", { status: 500 })),
              );
              yield* AtomRegistry.mount(registry, targetSession);
              const failedResult = yield* awaitSessionSettledAfter(
                registry,
                targetSession,
                host,
                1,
              );
              expect(failedResult._tag).toBe("Failure");
              expect(registry.get(permissions.permissionAtom(ENV_ID))).toBe(false);
              expect((yield* permissions.authorize(registry, ENV_ID).pipe(Effect.flip))._tag).toBe(
                "EnvironmentAuthorizationError",
              );

              // 2. authenticated: false -> denied
              host.setHttpHandler("/api/auth/session", undefined);
              const unauthenticatedResult = yield* setAndRefreshSession({
                registry,
                sessionAtom: targetSession,
                host,
                override: {
                  authenticated: false,
                  scopes: [AuthOrchestrationOperateScope],
                  permissions: [AuthOrchestrationOperateScope],
                },
              });
              expect(unauthenticatedResult._tag).toBe("Success");
              expect(registry.get(permissions.permissionAtom(ENV_ID))).toBe(false);
              expect((yield* permissions.authorize(registry, ENV_ID).pipe(Effect.flip))._tag).toBe(
                "EnvironmentAuthorizationError",
              );

              // 3. Cached refreshing grant -> AsyncResult.waiting(AsyncResult.success(...)) -> accepted
              const grantedResult = yield* setAndRefreshSession({
                registry,
                sessionAtom: targetSession,
                host,
                override: operateGrant(true),
              });
              expect(grantedResult._tag).toBe("Success");
              expect(registry.get(permissions.permissionAtom(ENV_ID))).toBe(true);

              const refreshStarted = Deferred.makeUnsafe<void>();
              const releaseRefresh = Deferred.makeUnsafe<void>();
              host.setHttpHandler("/api/auth/session", () =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(refreshStarted, undefined);
                  yield* Deferred.await(releaseRefresh);
                  return Response.json({
                    authenticated: true,
                    auth: host.serverConfig.auth,
                    sessionMethod: "bearer-access-token",
                    role: "owner",
                    scopes: [AuthOrchestrationOperateScope],
                    permissions: [AuthOrchestrationOperateScope],
                  });
                }),
              );

              const refreshRequestCount = countSessionRequests(host) + 1;
              registry.refresh(targetSession);
              yield* Deferred.await(refreshStarted);

              const refreshing = registry.get(targetSession);
              expect(refreshing._tag).toBe("Success");
              expect(refreshing.waiting).toBe(true);
              expect(registry.get(permissions.permissionAtom(ENV_ID))).toBe(true);
              yield* permissions.authorize(registry, ENV_ID);

              yield* Deferred.succeed(releaseRefresh, undefined);
              yield* awaitSessionSettledAfter(registry, targetSession, host, refreshRequestCount);
            }),
        ),
      );
    },
  );

  it.effect("honors exact empty permissions and preserves legacy parent grants", () => {
    const envHost = makeTargetHost();
    const story = Story.make({
      name: "permissions-exact-vs-legacy-scopes",
      hosts: [envHost],
    });

    return story(
      Story.Client.registerBearer(envHost, { bearerToken: "target-token" }),
      Story.Client.awaitConnected(envHost),
      Story.do("compare explicit permissions:[] against legacy scope-only sessions", (state) =>
        Effect.gen(function* () {
          const host = state.host(envHost);
          const atomRuntime = yield* makeAtomRuntime(state);
          const registry = yield* makeScopedRegistry();
          const sessions = createEnvironmentSessionAtoms(atomRuntime);
          const git = createCommandPermissions(atomRuntime, WS_METHODS.vcsInit);
          const targetSession = sessions.sessionStateAtom(ENV_ID);

          yield* mountAndLoadSession({
            registry,
            sessionAtom: targetSession,
            host,
            override: {
              authenticated: true,
              scopes: [AuthOrchestrationOperateScope],
              permissions: [],
            },
          });
          expect(registry.get(git.permissionAtom(ENV_ID))).toBe(false);
          const denied = yield* git.authorize(registry, ENV_ID).pipe(Effect.flip);
          expect(denied).toMatchObject({
            requiredPermission: AuthSourceControlWriteScope,
            requiredScope: AuthOrchestrationOperateScope,
          });

          yield* setAndRefreshSession({
            registry,
            sessionAtom: targetSession,
            host,
            override: {
              authenticated: true,
              scopes: [AuthOrchestrationOperateScope],
            },
          });
          expect(registry.get(git.permissionAtom(ENV_ID))).toBe(true);
          yield* git.authorize(registry, ENV_ID);

          host.setGrantedScopes([AuthOrchestrationOperateScope]);
          yield* setAndRefreshSession({
            registry,
            sessionAtom: targetSession,
            host,
            override: null,
          });
          expect(registry.get(git.permissionAtom(ENV_ID))).toBe(true);
          yield* git.authorize(registry, ENV_ID);
        }),
      ),
    );
  });

  it.effect(
    "refreshes linked environments after permitted writes and blocks a read-only session",
    () => {
      const envHost = makeTargetHost();
      const otherHost = makeOtherHost();
      const story = Story.make({
        name: "permissions-peer-links-e2e",
        hosts: [envHost, otherHost],
      });

      const peer: PeerLinkSummaryType = {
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

      let links: ReadonlyArray<PeerLinkSummaryType> = [];
      const linkPayloads: Array<unknown> = [];
      const unlinkPayloads: Array<unknown> = [];

      return story(
        Story.Host.configure(envHost, "handle peerLinks list/link/unlink RPCs", (host) => {
          host.setRpcHandler(WS_METHODS.peerLinksList, ({ socket, request }) =>
            Effect.sync(() => {
              socket.sendExitSuccess(request.id, encodePeerLinksList({ links }));
            }),
          );
          host.setRpcHandler(WS_METHODS.peerLinksLink, ({ socket, request }) =>
            Effect.sync(() => {
              linkPayloads.push(request.payload);
              links = [peer];
              socket.sendExitSuccess(request.id, encodePeerLink(peer));
            }),
          );
          host.setRpcHandler(WS_METHODS.peerLinksUnlink, ({ socket, request }) =>
            Effect.sync(() => {
              unlinkPayloads.push(request.payload);
              links = [];
              socket.sendExitSuccess(request.id, { removed: true });
            }),
          );
        }),
        Story.Client.registerBearer(envHost, { bearerToken: "target-token" }),
        Story.Client.registerBearer(otherHost, { bearerToken: "other-token" }),
        Story.Client.awaitConnected(envHost),
        Story.Client.awaitConnected(otherHost),
        Story.do(
          "block read-only peer link writes client-side and auto-refresh list once granted",
          (state) =>
            Effect.gen(function* () {
              const targetFakeHost = state.host(envHost);
              const otherFakeHost = state.host(otherHost);
              const atomRuntime = yield* makeAtomRuntime(state);
              const registry = yield* makeScopedRegistry();
              const sessions = createEnvironmentSessionAtoms(atomRuntime);
              const peerLinks = createPeerLinkEnvironmentAtoms(atomRuntime);

              const targetSession = sessions.sessionStateAtom(ENV_ID);
              const otherSession = sessions.sessionStateAtom(OTHER_ID);

              // Other environment has access:write; target starts read-only (access:read).
              yield* mountAndLoadSession({
                registry,
                sessionAtom: otherSession,
                host: otherFakeHost,
                override: exactGrant([AuthAccessWriteScope]),
              });
              yield* mountAndLoadSession({
                registry,
                sessionAtom: targetSession,
                host: targetFakeHost,
                override: exactGrant([AuthAccessReadScope]),
              });

              const list = peerLinks.list({ environmentId: ENV_ID, input: {} });
              yield* AtomRegistry.mount(registry, list);
              const readLinks = AtomRegistry.getResult(registry, list, { suspendOnWaiting: true });
              expect(yield* readLinks).toEqual({ links: [] });

              const linkInput = {
                url: peer.urls[0]!,
                pairingCode: "test-code",
                access: peer.access,
              };
              const runLink = Effect.exit(
                peerLinks.link.run(registry, { environmentId: ENV_ID, input: linkInput }),
              );
              const runUnlink = Effect.exit(
                peerLinks.unlink.run(registry, {
                  environmentId: ENV_ID,
                  input: { environmentId: peer.environmentId },
                }),
              );

              // Read-only session denies link before touching the WebSocket.
              expect(registry.get(peerLinks.link.permissionAtom(ENV_ID))).toBe(false);
              const deniedLink = yield* runLink;
              expect(deniedLink._tag).toBe("Failure");
              if (deniedLink._tag === "Failure") {
                expect(Cause.squash(deniedLink.cause)).toMatchObject({
                  _tag: "EnvironmentAuthorizationError",
                  requiredPermission: AuthAccessWriteScope,
                });
              }
              expect(linkPayloads).toHaveLength(0);
              expect(
                targetFakeHost.sockets[0]!.sentRequests(WS_METHODS.peerLinksLink),
              ).toHaveLength(0);

              // Granting access:write runs the RPC and refreshes peerLinks.list.
              yield* setAndRefreshSession({
                registry,
                sessionAtom: targetSession,
                host: targetFakeHost,
                override: exactGrant([AuthAccessReadScope, AuthAccessWriteScope]),
              });
              expect(registry.get(peerLinks.link.permissionAtom(ENV_ID))).toBe(true);
              expect((yield* runLink)._tag).toBe("Success");
              expect(linkPayloads).toEqual([linkInput]);
              expect(yield* readLinks).toEqual({ links: [peer] });

              // Revoking back to read-only blocks unlink client-side and leaves list intact.
              yield* setAndRefreshSession({
                registry,
                sessionAtom: targetSession,
                host: targetFakeHost,
                override: exactGrant([AuthAccessReadScope]),
              });
              expect(registry.get(peerLinks.unlink.permissionAtom(ENV_ID))).toBe(false);
              const deniedUnlink = yield* runUnlink;
              expect(deniedUnlink._tag).toBe("Failure");
              if (deniedUnlink._tag === "Failure") {
                expect(Cause.squash(deniedUnlink.cause)).toMatchObject({
                  _tag: "EnvironmentAuthorizationError",
                  requiredPermission: AuthAccessWriteScope,
                });
              }
              expect(unlinkPayloads).toHaveLength(0);
              expect(
                targetFakeHost.sockets[0]!.sentRequests(WS_METHODS.peerLinksUnlink),
              ).toHaveLength(0);
              expect(yield* readLinks).toEqual({ links: [peer] });

              // Re-granting access:write runs unlink and refreshes list back to empty.
              yield* setAndRefreshSession({
                registry,
                sessionAtom: targetSession,
                host: targetFakeHost,
                override: exactGrant([AuthAccessReadScope, AuthAccessWriteScope]),
              });
              expect(registry.get(peerLinks.unlink.permissionAtom(ENV_ID))).toBe(true);
              expect((yield* runUnlink)._tag).toBe("Success");
              expect(unlinkPayloads).toEqual([{ environmentId: peer.environmentId }]);
              expect(yield* readLinks).toEqual({ links: [] });
            }),
        ),
      );
    },
  );

  it.effect("rejects protected unary and streamed RPCs outside a guarded command", () => {
    const envHost = makeTargetHost();
    const story = Story.make({
      name: "permissions-unguarded-rpc-denied",
      hosts: [envHost],
    });

    let writes = 0;

    return story(
      Story.Host.configure(envHost, "count any guarded RPC frames reaching the host", (host) => {
        host.setRpcHandler(WS_METHODS.scheduledTasksDelete, ({ socket, request }) =>
          Effect.sync(() => {
            writes += 1;
            socket.sendExitSuccess(request.id, { id: ScheduledTaskId.make("task") });
          }),
        );
        host.setRpcHandler(WS_METHODS.gitRunStackedAction, ({ socket, request }) =>
          Effect.sync(() => {
            writes += 1;
            socket.sendExitSuccess(request.id, null);
          }),
        );
      }),
      Story.Client.registerBearer(envHost, { bearerToken: "target-token" }),
      Story.Client.awaitConnected(envHost),
      Story.do("call requestGuarded and runStreamGuarded without RpcPermissionGuard", (state) =>
        Effect.gen(function* () {
          const unary = yield* state
            .registry()
            .run(
              ENV_ID,
              requestGuarded(WS_METHODS.scheduledTasksDelete, {
                id: ScheduledTaskId.make("task"),
              }),
            )
            .pipe(Effect.flip);
          expect(unary._tag).toBe("EnvironmentAuthorizationError");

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
          expect(streamed._tag).toBe("EnvironmentAuthorizationError");

          expect(writes).toBe(0);
          const socket = state.host(envHost).sockets[0]!;
          expect(socket.sentRequests(WS_METHODS.scheduledTasksDelete)).toHaveLength(0);
          expect(socket.sentRequests(WS_METHODS.gitRunStackedAction)).toHaveLength(0);
        }),
      ),
    );
  });
});

describe("Spec: Project Commands and Optimistic File Overlays", () => {
  it.effect("reads the file afresh when it is reopened after another client changed it", () => {
    const envHost = makeTargetHost();
    const story = Story.make({
      name: "project-read-file-swr-reopen",
      hosts: [envHost],
    });

    let contents = "old";
    let readCount = 0;

    return story(
      Story.Host.configure(envHost, "serve projects.readFile over WS RPC", (host) => {
        host.setSessionOverride(exactGrant([AuthFilesystemWriteScope]));
        host.setRpcHandler(WS_METHODS.projectsReadFile, ({ socket, request }) =>
          Effect.sync(() => {
            readCount += 1;
            socket.sendExitSuccess(
              request.id,
              encodeReadFileResult({
                relativePath: "foo",
                byteLength: contents.length,
                contents,
                truncated: false,
              }),
            );
          }),
        );
      }),
      Story.Client.registerBearer(envHost, { bearerToken: "target-token" }),
      Story.Client.awaitConnected(envHost),
      Story.do("reopen file after external edit and verify warm cache + fresh re-read", (state) =>
        Effect.gen(function* () {
          const atomRuntime = yield* makeAtomRuntime(state);
          const registry = yield* makeScopedRegistry();
          const storedProject = Atom.make<EnvironmentProject | null>(null);
          const commands = createProjectEnvironmentAtoms(atomRuntime, {
            projectAtom: (ref: ScopedProjectRef) =>
              ref.environmentId === ENV_ID && ref.projectId === SCRATCH_PROJECT_ID
                ? storedProject
                : Atom.make(null),
          });
          const query = commands.readFile({
            environmentId: ENV_ID,
            input: { cwd: "/repo", relativePath: "foo" },
          });
          const afterScheduledTasks = Effect.callback<void>((resume) => {
            registry.schedulerAsync.makeDispatcher().scheduleTask(() => resume(Effect.void), 0);
          });
          const readContents = afterScheduledTasks.pipe(
            Effect.andThen(AtomRegistry.getResult(registry, query, { suspendOnWaiting: true })),
            Effect.map((result) => result.contents),
          );

          const closeFile = registry.mount(query);
          expect(yield* readContents).toBe("old");
          expect(readCount).toBe(1);
          closeFile();
          yield* afterScheduledTasks;

          // Saved on another device; this client did not write it.
          contents = "saved elsewhere";
          const closeReopened = registry.mount(query);
          // Idle TTL keeps the previous contents warm immediately while revalidation runs.
          const warm = registry.get(query);
          expect(warm._tag).toBe("Success");
          if (warm._tag === "Success") {
            expect(warm.value.contents).toBe("old");
          }

          expect(yield* readContents).toBe("saved elsewhere");
          expect(readCount).toBe(2);
          closeReopened();
        }),
      ),
    );
  });

  it.effect("retires a saved overlay after an equal read succeeds, preserving newer drafts", () => {
    const envHost = makeTargetHost();
    const story = Story.make({
      name: "project-optimistic-overlay-lifecycle",
      hosts: [envHost],
    });

    let failReads = false;

    return story(
      Story.Host.configure(envHost, "serve projects.readFile with toggleable failure", (host) => {
        host.setSessionOverride(exactGrant([AuthFilesystemWriteScope]));
        host.setRpcHandler(WS_METHODS.projectsReadFile, ({ socket, request }) =>
          Effect.sync(() => {
            if (failReads) {
              socket.sendExitFail(
                request.id,
                encodeReadFileError(
                  new ProjectReadFileError({
                    cwd: "/repo",
                    relativePath: "foo",
                    failure: "operation_failed",
                  }),
                ),
              );
              return;
            }
            socket.sendExitSuccess(
              request.id,
              encodeReadFileResult({
                relativePath: "foo",
                byteLength: 5,
                contents: "old",
                truncated: false,
              }),
            );
          }),
        );
      }),
      Story.Client.registerBearer(envHost, { bearerToken: "target-token" }),
      Story.Client.awaitConnected(envHost),
      Story.do(
        "preserve saved overlay across failed read, retire on equal read, keep unsaved draft",
        (state) =>
          Effect.gen(function* () {
            const atomRuntime = yield* makeAtomRuntime(state);
            const registry = yield* makeScopedRegistry();
            const storedProject = Atom.make<EnvironmentProject | null>(null);
            const commands = createProjectEnvironmentAtoms(atomRuntime, {
              projectAtom: (ref: ScopedProjectRef) =>
                ref.environmentId === ENV_ID && ref.projectId === SCRATCH_PROJECT_ID
                  ? storedProject
                  : Atom.make(null),
            });
            const target = { environmentId: ENV_ID, cwd: "/repo", relativePath: "foo" };
            const query = commands.readFile({
              environmentId: ENV_ID,
              input: { cwd: target.cwd, relativePath: target.relativePath },
            });
            yield* AtomRegistry.mount(registry, query);
            const read = () => AtomRegistry.getResult(registry, query, { suspendOnWaiting: true });

            const original = yield* read();
            expect(original.contents).toBe("old");

            const overlay = commands.optimisticFile(target);
            yield* AtomRegistry.mount(registry, overlay);
            const saved = { ...original, contents: "saved" };
            registry.set(overlay, { data: saved, saved: true, confirmingQuery: query });

            // Failed confirmation read preserves the saved overlay.
            failReads = true;
            registry.refresh(query);
            const failedExit = yield* Effect.exit(read());
            expect(failedExit._tag).toBe("Failure");
            expect(registry.get(overlay)?.data.contents).toBe("saved");

            // Subsequent equal successful read shares identity with `original` and retires saved overlay.
            failReads = false;
            registry.refresh(query);
            const refreshed = yield* read();
            expect(refreshed).toBe(original);
            expect(registry.get(overlay)).toBeNull();

            // Unsaved newer draft is preserved when a background read succeeds.
            registry.set(overlay, { data: { ...saved, contents: "newer draft" }, saved: false });
            registry.refresh(query);
            yield* read();
            expect(registry.get(overlay)?.data.contents).toBe("newer draft");
          }),
      ),
    );
  });

  it.effect("resolves openScratch once the created project reaches the client store", () => {
    const envHost = makeTargetHost();
    const story = Story.make({
      name: "project-open-scratch-waits-for-store",
      hosts: [envHost],
    });

    const ensureScratchCalled = Deferred.makeUnsafe<void>();

    return story(
      Story.Host.configure(envHost, "serve projects.ensureScratch over WS RPC", (host) => {
        host.setSessionOverride(exactGrant([AuthFilesystemWriteScope]));
        host.setRpcHandler(WS_METHODS.projectsEnsureScratch, ({ socket, request }) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(ensureScratchCalled, undefined);
            socket.sendExitSuccess(request.id, { projectId: SCRATCH_PROJECT_ID });
          }),
        );
      }),
      Story.Client.registerBearer(envHost, { bearerToken: "target-token" }),
      Story.Client.awaitConnected(envHost),
      Story.do("wait for scratch project arrival in client store before resolving", (state) =>
        Effect.gen(function* () {
          const atomRuntime = yield* makeAtomRuntime(state);
          const registry = yield* makeScopedRegistry();
          const storedProject = Atom.make<EnvironmentProject | null>(null);
          const commands = createProjectEnvironmentAtoms(atomRuntime, {
            projectAtom: (ref: ScopedProjectRef) =>
              ref.environmentId === ENV_ID && ref.projectId === SCRATCH_PROJECT_ID
                ? storedProject
                : Atom.make(null),
          });

          const opening = yield* Effect.forkChild(
            Effect.exit(commands.openScratch.run(registry, { environmentId: ENV_ID, input: {} })),
          );
          yield* Deferred.await(ensureScratchCalled);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          expect(opening.pollUnsafe()).toBeUndefined();

          registry.set(storedProject, SCRATCH_PROJECT);
          const result = yield* Fiber.join(opening);
          expect(result).toMatchObject({ _tag: "Success", value: SCRATCH_PROJECT });
        }),
      ),
    );
  });
});
