import type {
  AuthEnvironmentScope,
  AuthSessionState,
  EnvironmentAuthorizationError,
} from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import {
  PeerLink,
  PeerLinkSummary,
  type PeerLinkSummary as PeerLinkSummaryType,
} from "@t3tools/contracts/peerLink";
import {
  ProjectReadFileError,
  ProjectReadFileResult,
  type ProjectReadFileResult as ProjectReadFileResultType,
} from "@t3tools/contracts/project";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { expect } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  requestGuarded,
  runStreamGuarded,
  type EnvironmentRpcInput,
  type EnvironmentStreamCommandRpcTag,
  type EnvironmentUnaryRpcTag,
} from "../../src/rpc/client.ts";
import * as EnvironmentSessions from "../../src/state/environmentSessions.ts";
import { createCommandPermissions } from "../../src/state/commandPermissions.ts";
import type { EnvironmentProject } from "../../src/state/models.ts";
import { createPeerLinkEnvironmentAtoms } from "../../src/state/peerLinks.ts";
import { createProjectEnvironmentAtoms } from "../../src/state/projectCommands.ts";
import { createEnvironmentSessionAtoms } from "../../src/state/session.ts";
import type { FakeHost, FakeHostOptions, FakeSessionOverride } from "../FakeHost.ts";
import { Client, Host, doStep, expectStep } from "./Actors.ts";
import {
  awaitAtom,
  awaitAtomSuccess,
  createStoryStore,
  makeAtomRuntime,
  type ClientStoryState,
  type HostRef,
  type StoryStep,
} from "./Runner.ts";

const encodePeerLink = Schema.encodeSync(PeerLink);
const encodePeerLinksList = Schema.encodeSync(
  Schema.Struct({ links: Schema.Array(PeerLinkSummary) }),
);
const encodeReadFileResult = Schema.encodeSync(ProjectReadFileResult);
const encodeReadFileError = Schema.encodeSync(ProjectReadFileError);

type ProjectFileRef = { readonly cwd: string; readonly relativePath: string };
type SessionUpdate = FakeSessionOverride | null | { readonly httpStatus: number };
type SessionOptions = {
  readonly defaultScopes?: ReadonlyArray<AuthEnvironmentScope>;
  readonly expectTag?: "Success" | "Failure";
};
type SessionGate = {
  readonly started: Deferred.Deferred<void>;
  readonly release: Deferred.Deferred<void>;
  expectedRequestCount: number | undefined;
};
type PeerLinksHost = {
  links: ReadonlyArray<PeerLinkSummaryType>;
  readonly linkPayloads: Array<unknown>;
  readonly unlinkPayloads: Array<unknown>;
};
type ProjectFilesHost = {
  readonly contents: Map<string, string>;
  readonly reads: Map<string, number>;
  failReads: boolean;
  readonly ensureScratchCalled: Deferred.Deferred<void>;
};

const makeRuntimeBundle = Effect.fn("CommandsStory.makeRuntimeBundle")(function* (
  state: ClientStoryState,
  projectAtom: (ref: ScopedProjectRef) => Atom.Atom<EnvironmentProject | null>,
) {
  const atomRuntime = yield* makeAtomRuntime(state);
  return {
    atomRuntime,
    sessions: createEnvironmentSessionAtoms(atomRuntime),
    peerLinks: createPeerLinkEnvironmentAtoms(atomRuntime),
    projects: createProjectEnvironmentAtoms(atomRuntime, { projectAtom }),
  };
});

type RuntimeBundle = Effect.Success<ReturnType<typeof makeRuntimeBundle>>;

const commandsStore = createStoryStore(() => ({
  runtime: undefined as RuntimeBundle | undefined,
  storedProjects: new Map<string, Atom.Writable<EnvironmentProject | null>>(),
  mountedKeys: new Set<string>(),
  mountedFiles: new Map<string, () => void>(),
  rememberedReads: new Map<string, ProjectReadFileResultType>(),
  sessionGates: new Map<EnvironmentId, SessionGate>(),
  pendingAuth: new Map<EnvironmentId, Fiber.Fiber<void, EnvironmentAuthorizationError>>(),
  peerLinksHosts: new Map<EnvironmentId, PeerLinksHost>(),
  projectFilesHosts: new Map<EnvironmentId, ProjectFilesHost>(),
  pendingScratch: undefined as
    | Fiber.Fiber<Exit.Exit<EnvironmentProject, unknown>, never>
    | undefined,
}));

type CommandsState = ReturnType<typeof commandsStore.get>;
type CommandsContext = CommandsState & { readonly runtime: RuntimeBundle };
type StepFn<E = never> = (
  state: ClientStoryState,
  ctx: CommandsContext,
) => Effect.Effect<void, E, Scope.Scope> | void;

const getProjectAtom = (ctx: CommandsState, ref: ScopedProjectRef) => {
  const key = `${ref.environmentId}:${ref.projectId}`;
  let atom = ctx.storedProjects.get(key);
  if (atom === undefined) {
    atom = Atom.make<EnvironmentProject | null>(null);
    ctx.storedProjects.set(key, atom);
  }
  return atom;
};

const withContext =
  <E>(fn: StepFn<E>) =>
  (state: ClientStoryState) =>
    Effect.gen(function* () {
      const ctx = commandsStore.get(state);
      ctx.runtime ??= yield* makeRuntimeBundle(state, (ref) => getProjectAtom(ctx, ref));
      const result = fn(state, ctx as CommandsContext);
      if (Effect.isEffect(result)) yield* result;
    });

const step = <E = never>(label: string, fn: StepFn<E>): StoryStep => doStep(label, withContext(fn));
const check = <E = never>(label: string, fn: StepFn<E>): StoryStep =>
  expectStep(label, withContext(fn));

const mountOnce = (
  state: ClientStoryState,
  ctx: CommandsState,
  key: string,
  atom: Atom.Atom<unknown>,
) => {
  if (ctx.mountedKeys.has(key)) return false;
  ctx.mountedKeys.add(key);
  state.atomRegistry.mount(atom);
  return true;
};
const requireEntry = <K, V>(map: Map<K, V>, key: K, message: string): V => {
  const value = map.get(key);
  if (value === undefined) throw new Error(message);
  return value;
};
const sessionRequestCount = (host: FakeHost) =>
  host.httpRequests.filter((r) => r.pathname === "/api/auth/session").length;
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
  awaitAtom(
    registry,
    sessionAtom,
    (r) => sessionRequestCount(host) >= minRequests && !AsyncResult.isInitial(r) && !r.waiting,
  );
const fileKey = (environmentId: EnvironmentId, file: ProjectFileRef) =>
  `${environmentId}:${file.cwd}:${file.relativePath}`;
const readFileAtom = (ctx: CommandsContext, hostRef: HostRef, file: ProjectFileRef) =>
  ctx.runtime.projects.readFile({ environmentId: hostRef.environmentId, input: file });
const overlayAtom = (ctx: CommandsContext, hostRef: HostRef, file: ProjectFileRef) =>
  ctx.runtime.projects.optimisticFile({ environmentId: hostRef.environmentId, ...file });
const afterScheduledTasks = (registry: AtomRegistry.AtomRegistry) =>
  Effect.callback<void>((resume) => {
    registry.schedulerAsync.makeDispatcher().scheduleTask(() => resume(Effect.void), 0);
  });

const expectPeerLinksList = Effect.fn("CommandsStory.expectPeerLinksList")(function* (
  state: ClientStoryState,
  ctx: CommandsContext,
  hostRef: HostRef,
  expectedLinks: ReadonlyArray<PeerLinkSummaryType>,
) {
  const listAtom = ctx.runtime.peerLinks.list({ environmentId: hostRef.environmentId, input: {} });
  mountOnce(state, ctx, `peerLinks:${hostRef.environmentId}`, listAtom);
  expect(yield* awaitAtomSuccess(state.atomRegistry, listAtom)).toEqual({ links: expectedLinks });
});

const assertPermission = Effect.fn("CommandsStory.assertPermission")(function* (
  state: ClientStoryState,
  ctx: CommandsContext,
  hostRef: HostRef,
  method: string,
  allowed: boolean,
  options?: {
    readonly input?: unknown;
    readonly memoized?: boolean;
    readonly requiredPermission?: AuthEnvironmentScope;
    readonly requiredScope?: AuthEnvironmentScope;
  },
) {
  const command = createCommandPermissions(ctx.runtime.atomRuntime, method);
  const atom = command.permissionAtom(hostRef.environmentId, options?.input);
  expect(state.atomRegistry.get(atom)).toBe(allowed);
  if (allowed) {
    if (options?.memoized === true) {
      expect(command.permissionAtom(hostRef.environmentId, options?.input)).toBe(atom);
    }
    yield* command.authorize(state.atomRegistry, hostRef.environmentId, options?.input);
    return;
  }
  const error = yield* command
    .authorize(state.atomRegistry, hostRef.environmentId, options?.input)
    .pipe(Effect.flip);
  expect(error._tag).toBe("EnvironmentAuthorizationError");
  if (options?.requiredPermission !== undefined) {
    expect(error.requiredPermission).toBe(options.requiredPermission);
  }
  if (options?.requiredScope !== undefined) expect(error.requiredScope).toBe(options.requiredScope);
});

export const Commands = {
  host: (id: string, extra?: Partial<FakeHostOptions>): HostRef =>
    Host.define(id, { label: id, httpBaseUrl: `https://${id}.example.test`, ...extra }),

  connect: (hostRef: HostRef, options?: { readonly bearerToken?: string }): StoryStep =>
    doStep(`connect bearer host ${hostRef.environmentId}`, (state) =>
      Client.registerBearer(hostRef, {
        bearerToken: options?.bearerToken ?? `${hostRef.environmentId}-token`,
      })
        .run(state)
        .pipe(Effect.andThen(Client.awaitConnected(hostRef).run(state))),
    ),

  grant: (
    hostRef: HostRef,
    scopes: ReadonlyArray<AuthEnvironmentScope>,
    options?: Pick<SessionOptions, "expectTag">,
  ): StoryStep => Commands.setSession(hostRef, exactGrant(scopes), options),

  setSession: (hostRef: HostRef, update: SessionUpdate, options?: SessionOptions): StoryStep =>
    step(`update session on ${hostRef.environmentId}`, (state, ctx) =>
      Effect.gen(function* () {
        const host = state.host(hostRef);
        const sessionAtom = ctx.runtime.sessions.sessionStateAtom(hostRef.environmentId);
        const nextCount = sessionRequestCount(host) + 1;
        if (options?.defaultScopes !== undefined) host.setGrantedScopes(options.defaultScopes);
        if (update !== null && "httpStatus" in update) {
          host.setHttpHandler("/api/auth/session", () =>
            Effect.succeed(new Response("internal error", { status: update.httpStatus })),
          );
        } else {
          host.setHttpHandler("/api/auth/session", undefined);
          host.setSessionOverride(update);
        }
        if (!mountOnce(state, ctx, `session:${hostRef.environmentId}`, sessionAtom)) {
          state.atomRegistry.refresh(sessionAtom);
        }
        const result = yield* awaitSessionAfter(state.atomRegistry, sessionAtom, host, nextCount);
        if (options?.expectTag !== undefined) expect(result._tag).toBe(options.expectTag);
      }),
    ),

  /** What `/api/auth/session` grants from now on, without reading it. */
  prepareSession: (hostRef: HostRef, scopes: ReadonlyArray<AuthEnvironmentScope>): StoryStep =>
    doStep(`set HTTP session grants on ${hostRef.environmentId}`, (state) => {
      state.host(hostRef).setSessionOverride(exactGrant(scopes));
    }),

  /** The check every command makes, through the `EnvironmentSessions` service. */
  authorizeInService: (hostRef: HostRef, method: string, phase: "start" | "allowed"): StoryStep =>
    step(`${phase} EnvironmentSessions.authorize(${method})`, (state, ctx) =>
      Effect.gen(function* () {
        if (phase === "start") {
          const sessions = Context.get(
            state.runtimeContext(),
            EnvironmentSessions.EnvironmentSessions,
          );
          // Until the service has seen the connection, the check would start on a later socket.
          const seen = <A>(changes: Stream.Stream<Option.Option<A>>) =>
            changes.pipe(Stream.filter(Option.isSome), Stream.runHead);
          yield* seen(sessions.transportSession(hostRef.environmentId));
          yield* seen(sessions.preparedConnection(hostRef.environmentId));
          const fiber = yield* sessions
            .authorize(hostRef.environmentId, method)
            .pipe(Effect.forkScoped({ startImmediately: true }));
          ctx.pendingAuth.set(hostRef.environmentId, fiber);
          return;
        }
        yield* Fiber.join(
          requireEntry(ctx.pendingAuth, hostRef.environmentId, "No pending authorize"),
        );
        ctx.pendingAuth.delete(hostRef.environmentId);
      }),
    ),

  expectSessionRequests: (hostRef: HostRef, count: number): StoryStep =>
    expectStep(`${count} /api/auth/session requests on ${hostRef.environmentId}`, (state) => {
      expect(sessionRequestCount(state.host(hostRef))).toBe(count);
    }),

  /** Starts reading the session without waiting for it. */
  startSession: (hostRef: HostRef): StoryStep =>
    step(`start reading the session on ${hostRef.environmentId}`, (state, ctx) => {
      mountOnce(
        state,
        ctx,
        `session:${hostRef.environmentId}`,
        ctx.runtime.sessions.sessionStateAtom(hostRef.environmentId),
      );
    }),

  /** Waits for the session to grant exactly `permissions`, having asked over HTTP `requests` times. */
  expectSession: (
    hostRef: HostRef,
    expected: {
      readonly permissions: ReadonlyArray<AuthEnvironmentScope>;
      readonly requests: number;
      readonly refresh?: boolean;
    },
  ): StoryStep =>
    check(`session on ${hostRef.environmentId} (${expected.requests} requests)`, (state, ctx) =>
      Effect.gen(function* () {
        const sessionAtom = ctx.runtime.sessions.sessionStateAtom(hostRef.environmentId);
        mountOnce(state, ctx, `session:${hostRef.environmentId}`, sessionAtom);
        if (expected.refresh === true) state.atomRegistry.refresh(sessionAtom);
        yield* awaitAtom(
          state.atomRegistry,
          sessionAtom,
          (next) =>
            AsyncResult.isSuccess(next) &&
            !next.waiting &&
            next.value.permissions?.join() === expected.permissions.join(),
        );
        expect(sessionRequestCount(state.host(hostRef))).toBe(expected.requests);
      }),
    ),

  gateSession: (
    hostRef: HostRef,
    scopes: ReadonlyArray<AuthEnvironmentScope>,
    options?: { readonly refresh?: boolean },
  ): StoryStep =>
    step(`gate /api/auth/session on ${hostRef.environmentId}`, (state, ctx) =>
      Effect.gen(function* () {
        const host = state.host(hostRef);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const gate: SessionGate = { started, release, expectedRequestCount: undefined };
        ctx.sessionGates.set(hostRef.environmentId, gate);
        const body = {
          authenticated: true,
          auth: host.serverConfig.auth,
          sessionMethod: "bearer-access-token",
          role: "owner",
          scopes,
          permissions: scopes,
        };
        host.setHttpHandler("/api/auth/session", () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(Response.json(body)),
          ),
        );
        if (options?.refresh !== true) return;
        gate.expectedRequestCount = sessionRequestCount(host) + 1;
        const sessionAtom = ctx.runtime.sessions.sessionStateAtom(hostRef.environmentId);
        state.atomRegistry.refresh(sessionAtom);
        yield* Deferred.await(started);
        yield* Effect.yieldNow;
        expect(state.atomRegistry.get(sessionAtom)).toMatchObject({
          _tag: "Success",
          waiting: true,
        });
      }),
    ),

  releaseSessionGate: (
    hostRef: HostRef,
    options?: { readonly awaitSettled?: boolean },
  ): StoryStep =>
    step(`release session gate on ${hostRef.environmentId}`, (state, ctx) =>
      Effect.gen(function* () {
        const host = state.host(hostRef);
        const gate = requireEntry(
          ctx.sessionGates,
          hostRef.environmentId,
          "No active session gate",
        );
        yield* Deferred.succeed(gate.release, undefined);
        if (options?.awaitSettled === true && gate.expectedRequestCount !== undefined) {
          yield* awaitSessionAfter(
            state.atomRegistry,
            ctx.runtime.sessions.sessionStateAtom(hostRef.environmentId),
            host,
            gate.expectedRequestCount,
          );
        }
        host.setHttpHandler("/api/auth/session", undefined);
        ctx.sessionGates.delete(hostRef.environmentId);
      }),
    ),

  authorize: (hostRef: HostRef, method: string, phase: "start" | "await"): StoryStep =>
    step(`${phase} authorize(${method}) on ${hostRef.environmentId}`, (state, ctx) =>
      Effect.gen(function* () {
        const command = createCommandPermissions(ctx.runtime.atomRuntime, method);
        if (phase === "start") {
          const fiber = yield* command
            .authorize(state.atomRegistry, hostRef.environmentId)
            .pipe(Effect.forkScoped);
          ctx.pendingAuth.set(hostRef.environmentId, fiber);
          const gate = requireEntry(ctx.sessionGates, hostRef.environmentId, "No session gate");
          yield* Deferred.await(gate.started);
          yield* Effect.yieldNow;
          expect(fiber.pollUnsafe()).toBeUndefined();
          return;
        }
        const fiber = requireEntry(ctx.pendingAuth, hostRef.environmentId, "No pending authorize");
        ctx.pendingAuth.delete(hostRef.environmentId);
        yield* Fiber.join(fiber);
        expect(state.atomRegistry.get(command.permissionAtom(hostRef.environmentId))).toBe(true);
      }),
    ),

  expectAllowed: (
    hostRef: HostRef,
    method: string,
    options?: { readonly input?: unknown; readonly memoized?: boolean },
  ): StoryStep =>
    check(`${method} allowed on ${hostRef.environmentId}`, (state, ctx) =>
      assertPermission(state, ctx, hostRef, method, true, options),
    ),

  expectDenied: (
    hostRef: HostRef,
    method: string,
    options?: {
      readonly input?: unknown;
      readonly requiredPermission?: AuthEnvironmentScope;
      readonly requiredScope?: AuthEnvironmentScope;
    },
  ): StoryStep =>
    check(`${method} denied on ${hostRef.environmentId}`, (state, ctx) =>
      assertPermission(state, ctx, hostRef, method, false, options),
    ),

  servePeerLinks: (hostRef: HostRef, linkedPeer: PeerLinkSummaryType): StoryStep =>
    step(`serve peerLinks RPCs on ${hostRef.environmentId}`, (state, ctx) => {
      const host = state.host(hostRef);
      const hostState: PeerLinksHost = { links: [], linkPayloads: [], unlinkPayloads: [] };
      ctx.peerLinksHosts.set(hostRef.environmentId, hostState);
      host.setRpcHandler(WS_METHODS.peerLinksList, ({ socket, request }) =>
        Effect.sync(() =>
          socket.sendExitSuccess(request.id, encodePeerLinksList({ links: hostState.links })),
        ),
      );
      host.setRpcHandler(WS_METHODS.peerLinksLink, ({ socket, request }) =>
        Effect.sync(() => {
          hostState.linkPayloads.push(request.payload);
          hostState.links = [linkedPeer];
          socket.sendExitSuccess(request.id, encodePeerLink(linkedPeer));
        }),
      );
      host.setRpcHandler(WS_METHODS.peerLinksUnlink, ({ socket, request }) =>
        Effect.sync(() => {
          hostState.unlinkPayloads.push(request.payload);
          hostState.links = [];
          socket.sendExitSuccess(request.id, { removed: true });
        }),
      );
    }),

  expectPeerLinks: (
    hostRef: HostRef,
    expectedLinks: ReadonlyArray<PeerLinkSummaryType>,
  ): StoryStep =>
    check(`peerLinks list on ${hostRef.environmentId}`, (state, ctx) =>
      expectPeerLinksList(state, ctx, hostRef, expectedLinks),
    ),

  peerLink: (
    hostRef: HostRef,
    request:
      | {
          readonly action: "link";
          readonly input: EnvironmentRpcInput<typeof WS_METHODS.peerLinksLink>;
        }
      | { readonly action: "unlink"; readonly environmentId: EnvironmentId },
    options?: {
      readonly denied?: AuthEnvironmentScope;
      readonly expectLinks?: ReadonlyArray<PeerLinkSummaryType>;
    },
  ): StoryStep =>
    step(`peerLinks.${request.action} on ${hostRef.environmentId}`, (state, ctx) =>
      Effect.gen(function* () {
        const hostState = requireEntry(ctx.peerLinksHosts, hostRef.environmentId, "No peerLinks");
        const environmentId = hostRef.environmentId;
        const { link, unlink } = ctx.runtime.peerLinks;
        const isLink = request.action === "link";
        const method = isLink ? WS_METHODS.peerLinksLink : WS_METHODS.peerLinksUnlink;
        const payloads = isLink ? hostState.linkPayloads : hostState.unlinkPayloads;
        const payload = isLink ? request.input : { environmentId: request.environmentId };
        const atom = isLink
          ? link.permissionAtom(environmentId)
          : unlink.permissionAtom(environmentId);
        expect(state.atomRegistry.get(atom)).toBe(options?.denied === undefined);
        const exit = yield* isLink
          ? Effect.exit(link.run(state.atomRegistry, { environmentId, input: request.input }))
          : Effect.exit(
              unlink.run(state.atomRegistry, {
                environmentId,
                input: { environmentId: request.environmentId },
              }),
            );
        if (options?.denied !== undefined) {
          expect(exit._tag).toBe("Failure");
          if (exit._tag === "Failure") {
            expect(Cause.squash(exit.cause)).toMatchObject({
              _tag: "EnvironmentAuthorizationError",
              requiredPermission: options.denied,
            });
          }
          expect(payloads).toHaveLength(0);
          expect(state.host(hostRef).sockets[0]!.sentRequests(method)).toHaveLength(0);
        } else {
          expect(exit._tag).toBe("Success");
          expect(payloads).toEqual([payload]);
        }
        if (options?.expectLinks !== undefined) {
          yield* expectPeerLinksList(state, ctx, hostRef, options.expectLinks);
        }
      }),
    ),

  expectUnguardedRejected<TTag extends EnvironmentUnaryRpcTag | EnvironmentStreamCommandRpcTag>(
    hostRef: HostRef,
    kind: TTag extends EnvironmentUnaryRpcTag ? "unary" : "stream",
    tag: TTag,
    input: EnvironmentRpcInput<TTag>,
  ): StoryStep {
    return expectStep(`direct ${kind} guarded RPC (${tag}) fails before socket`, (state) =>
      Effect.gen(function* () {
        const host = state.host(hostRef);
        let serverHits = 0;
        host.setRpcHandler(tag, ({ socket, request }) =>
          Effect.sync(() => {
            serverHits += 1;
            socket.sendExitSuccess(request.id, null);
          }),
        );
        const reg = state.registry();
        const envId = hostRef.environmentId;
        const error =
          kind === "unary"
            ? yield* reg
                .run(envId, requestGuarded(tag as EnvironmentUnaryRpcTag, input as never))
                .pipe(Effect.flip)
            : yield* reg
                .run(
                  envId,
                  runStreamGuarded(tag as EnvironmentStreamCommandRpcTag, input as never).pipe(
                    Stream.runDrain,
                  ),
                )
                .pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "EnvironmentAuthorizationError" });
        expect(serverHits).toBe(0);
        expect(host.sockets[0]!.sentRequests(tag)).toHaveLength(0);
      }),
    );
  },

  serveProjectFiles: (
    hostRef: HostRef,
    options: {
      readonly files?: Readonly<Record<string, string>>;
      readonly scratchProjectId: ProjectId;
      readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
    },
  ): StoryStep =>
    step(`serve project files on ${hostRef.environmentId}`, (state, ctx) =>
      Effect.gen(function* () {
        const host = state.host(hostRef);
        const hostState: ProjectFilesHost = {
          contents: new Map(Object.entries(options.files ?? {})),
          reads: new Map(),
          failReads: false,
          ensureScratchCalled: yield* Deferred.make<void>(),
        };
        ctx.projectFilesHosts.set(hostRef.environmentId, hostState);
        host.setSessionOverride(exactGrant(options.scopes));
        host.setRpcHandler(WS_METHODS.projectsReadFile, ({ socket, request }) =>
          Effect.sync(() => {
            const p = request.payload as { readonly relativePath?: unknown } | null;
            const relativePath = typeof p?.relativePath === "string" ? p.relativePath : "foo";
            if (hostState.failReads) {
              const err = new ProjectReadFileError({
                cwd: "/repo",
                relativePath,
                failure: "operation_failed",
              });
              socket.sendExitFail(request.id, encodeReadFileError(err));
              return;
            }
            hostState.reads.set(relativePath, (hostState.reads.get(relativePath) ?? 0) + 1);
            const contents = hostState.contents.get(relativePath) ?? "";
            const res = { relativePath, byteLength: contents.length, contents, truncated: false };
            socket.sendExitSuccess(request.id, encodeReadFileResult(res));
          }),
        );
        host.setRpcHandler(WS_METHODS.projectsEnsureScratch, ({ socket, request }) =>
          Deferred.succeed(hostState.ensureScratchCalled, undefined).pipe(
            Effect.andThen(
              Effect.sync(() =>
                socket.sendExitSuccess(request.id, { projectId: options.scratchProjectId }),
              ),
            ),
          ),
        );
      }),
    ),

  setHostFiles: (
    hostRef: HostRef,
    update: { readonly files?: Readonly<Record<string, string>>; readonly failReads?: boolean },
  ): StoryStep =>
    step(`update host files on ${hostRef.environmentId}`, (_state, ctx) => {
      const hostState = requireEntry(ctx.projectFilesHosts, hostRef.environmentId, "No files host");
      for (const [path, contents] of Object.entries(update.files ?? {})) {
        hostState.contents.set(path, contents);
      }
      if (update.failReads !== undefined) hostState.failReads = update.failReads;
    }),

  file: (
    hostRef: HostRef,
    file: ProjectFileRef,
    action:
      | "open"
      | "close"
      | "refresh"
      | { readonly open: { readonly expectWarmContents: string } },
  ): StoryStep =>
    step(`${typeof action === "string" ? action : "open"} '${file.relativePath}'`, (state, ctx) => {
      const query = readFileAtom(ctx, hostRef, file);
      if (action === "refresh") {
        state.atomRegistry.refresh(query);
        return;
      }
      const key = fileKey(hostRef.environmentId, file);
      if (action === "close") {
        ctx.mountedFiles.get(key)?.();
        ctx.mountedFiles.delete(key);
        return afterScheduledTasks(state.atomRegistry);
      }
      ctx.mountedFiles.set(key, state.atomRegistry.mount(query));
      if (typeof action !== "string") {
        const warm = state.atomRegistry.get(query);
        expect(warm._tag).toBe("Success");
        if (warm._tag === "Success")
          expect(warm.value.contents).toBe(action.open.expectWarmContents);
      }
    }),

  expectFile: (
    hostRef: HostRef,
    file: ProjectFileRef,
    expected:
      | { readonly failed: true }
      | {
          readonly contents: string;
          readonly readCount?: number;
          readonly rememberAs?: string;
          readonly sameAs?: string;
        },
  ): StoryStep =>
    check(`project file '${file.relativePath}'`, (state, ctx) =>
      Effect.gen(function* () {
        const query = readFileAtom(ctx, hostRef, file);
        yield* afterScheduledTasks(state.atomRegistry);
        const exit = yield* Effect.exit(
          AtomRegistry.getResult(state.atomRegistry, query, { suspendOnWaiting: true }),
        );
        if ("failed" in expected) {
          expect(exit._tag).toBe("Failure");
          return;
        }
        if (!Exit.isSuccess(exit)) throw new Error("Expected file read success, got Failure");
        const result = exit.value;
        expect(result.contents).toBe(expected.contents);
        if (expected.readCount !== undefined) {
          const hostState = requireEntry(ctx.projectFilesHosts, hostRef.environmentId, "No host");
          expect(hostState.reads.get(file.relativePath) ?? 0).toBe(expected.readCount);
        }
        if (expected.sameAs !== undefined) {
          expect(result).toBe(
            requireEntry(ctx.rememberedReads, expected.sameAs, `No read '${expected.sameAs}'`),
          );
        }
        if (expected.rememberAs !== undefined) ctx.rememberedReads.set(expected.rememberAs, result);
      }),
    ),

  setFileOverlay: (
    hostRef: HostRef,
    file: ProjectFileRef,
    options: {
      readonly fromRemembered: string;
      readonly contents: string;
      readonly saved: boolean;
    },
  ): StoryStep =>
    step(`set ${options.saved ? "saved" : "draft"} overlay`, (state, ctx) => {
      const base = requireEntry(ctx.rememberedReads, options.fromRemembered, "No remembered read");
      const overlay = overlayAtom(ctx, hostRef, file);
      mountOnce(state, ctx, `overlay:${fileKey(hostRef.environmentId, file)}`, overlay);
      const data = { ...base, contents: options.contents };
      state.atomRegistry.set(
        overlay,
        options.saved
          ? { data, saved: true, confirmingQuery: readFileAtom(ctx, hostRef, file) }
          : { data, saved: false, replaces: [], changedOnDisk: false },
      );
    }),

  expectOverlay: (
    hostRef: HostRef,
    file: ProjectFileRef,
    expectedContents: string | null,
  ): StoryStep =>
    check(`overlay for '${file.relativePath}'`, (state, ctx) => {
      const value = state.atomRegistry.get(overlayAtom(ctx, hostRef, file));
      if (expectedContents === null) expect(value).toBeNull();
      else expect(value?.data.contents).toBe(expectedContents);
    }),

  openScratch: (
    hostRef: HostRef,
    phase: "start" | { readonly deliver: EnvironmentProject },
  ): StoryStep =>
    step(phase === "start" ? `start openScratch` : `deliver scratch`, (state, ctx) =>
      Effect.gen(function* () {
        if (phase === "start") {
          const hostState = requireEntry(ctx.projectFilesHosts, hostRef.environmentId, "No host");
          const fiber = yield* Effect.exit(
            ctx.runtime.projects.openScratch.run(state.atomRegistry, {
              environmentId: hostRef.environmentId,
              input: {},
            }),
          ).pipe(Effect.forkScoped);
          ctx.pendingScratch = fiber;
          yield* Deferred.await(hostState.ensureScratchCalled);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          expect(fiber.pollUnsafe()).toBeUndefined();
          return;
        }
        const project = phase.deliver;
        state.atomRegistry.set(
          getProjectAtom(ctx, { environmentId: hostRef.environmentId, projectId: project.id }),
          project,
        );
        const fiber = ctx.pendingScratch;
        if (fiber === undefined) throw new Error("No pending openScratch fiber");
        ctx.pendingScratch = undefined;
        expect(yield* Fiber.join(fiber)).toMatchObject({ _tag: "Success", value: project });
      }),
    ),
};
