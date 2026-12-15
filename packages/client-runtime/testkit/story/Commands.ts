import {
  PeerLink,
  PeerLinkSummary,
  ProjectReadFileError,
  ProjectReadFileResult,
  ScheduledTaskId,
  WS_METHODS,
  type AuthEnvironmentScope,
  type AuthSessionState,
  type EnvironmentAuthorizationError,
  type EnvironmentId,
  type PeerLinkSummary as PeerLinkSummaryType,
  type ProjectId,
  type ProjectReadFileResult as ProjectReadFileResultType,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import { expect } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import {
  requestGuarded,
  runStreamGuarded,
  type EnvironmentRpcInput,
  type EnvironmentStreamCommandRpcTag,
  type EnvironmentUnaryRpcTag,
} from "../../src/rpc/client.ts";
import { createCommandPermissions } from "../../src/state/commandPermissions.ts";
import type { EnvironmentProject } from "../../src/state/models.ts";
import { createPeerLinkEnvironmentAtoms } from "../../src/state/peerLinks.ts";
import { createProjectEnvironmentAtoms } from "../../src/state/projectCommands.ts";
import { createEnvironmentSessionAtoms } from "../../src/state/session.ts";
import type { FakeHost, FakeHostOptions, FakeSessionOverride } from "../FakeHost.ts";
import { Client, Host, doStep, expectStep } from "./Actors.ts";
import {
  ClientStoryStepError,
  awaitAtom,
  awaitAtomSettled,
  awaitAtomSuccess,
  type ClientStoryState,
  type HostRef,
  type StoryRuntimeServices,
  type StoryStep,
} from "./Runner.ts";

const encodePeerLink = Schema.encodeSync(PeerLink);
const encodePeerLinksList = Schema.encodeSync(
  Schema.Struct({ links: Schema.Array(PeerLinkSummary) }),
);
const encodeReadFileResult = Schema.encodeSync(ProjectReadFileResult);
const encodeReadFileError = Schema.encodeSync(ProjectReadFileError);

interface ProjectFileRef {
  readonly cwd: string;
  readonly relativePath: string;
}

interface SessionGate {
  readonly started: Deferred.Deferred<void>;
  readonly release: Deferred.Deferred<void>;
  expectedRequestCount: number | undefined;
}

interface PeerLinksHostState {
  links: ReadonlyArray<PeerLinkSummaryType>;
  readonly linkPayloads: Array<unknown>;
  readonly unlinkPayloads: Array<unknown>;
}

interface ProjectFilesHostState {
  readonly contents: Map<string, string>;
  readonly reads: Map<string, number>;
  failReads: boolean;
  readonly ensureScratchCalled: Deferred.Deferred<void>;
}

interface CommandsContext {
  readonly atomRuntime: Atom.AtomRuntime<StoryRuntimeServices, never>;
  readonly sessions: ReturnType<typeof createEnvironmentSessionAtoms<StoryRuntimeServices, never>>;
  readonly peerLinks: ReturnType<
    typeof createPeerLinkEnvironmentAtoms<StoryRuntimeServices, never>
  >;
  readonly projects: ReturnType<typeof createProjectEnvironmentAtoms<StoryRuntimeServices, never>>;
  readonly storedProjects: Map<string, Atom.Writable<EnvironmentProject | null>>;
  registry: AtomRegistry.AtomRegistry;
  unmounts: Array<() => void>;
  readonly mountedSessions: Set<EnvironmentId>;
  readonly mountedFiles: Map<string, () => void>;
  readonly mountedOverlays: Set<string>;
  readonly rememberedReads: Map<string, ProjectReadFileResultType>;
  readonly sessionGates: Map<EnvironmentId, SessionGate>;
  readonly pendingAuth: Map<EnvironmentId, Fiber.Fiber<void, EnvironmentAuthorizationError>>;
  readonly peerLinksHosts: Map<EnvironmentId, PeerLinksHostState>;
  readonly unguardedWrites: Map<EnvironmentId, number>;
  readonly projectFilesHosts: Map<EnvironmentId, ProjectFilesHostState>;
  pendingScratch: Fiber.Fiber<Exit.Exit<EnvironmentProject, unknown>, never> | undefined;
}

const storyContexts = new WeakMap<ClientStoryState, CommandsContext>();

const disposeCurrentRegistry = (ctx: CommandsContext) => {
  for (const unmount of ctx.unmounts) {
    unmount();
  }
  ctx.unmounts = [];
  for (const unmount of ctx.mountedFiles.values()) {
    unmount();
  }
  ctx.mountedFiles.clear();
  ctx.mountedSessions.clear();
  ctx.mountedOverlays.clear();
  ctx.rememberedReads.clear();
  ctx.registry.dispose();
};

const getOrCreateContext = Effect.fn("CommandsStory.getOrCreateContext")(function* (
  state: ClientStoryState,
) {
  const existing = storyContexts.get(state);
  if (existing !== undefined) return existing;

  const clock = yield* Clock.Clock;
  const scheduler = yield* Scheduler.Scheduler;
  const atomRuntime = Atom.runtime(
    Layer.mergeAll(
      state.runtimeLayer(),
      Layer.succeed(Clock.Clock, clock),
      Layer.succeed(Scheduler.Scheduler, scheduler),
    ),
  );
  const storedProjects = new Map<string, Atom.Writable<EnvironmentProject | null>>();
  const getProjectAtom = (ref: ScopedProjectRef) => {
    const key = `${ref.environmentId}:${ref.projectId}`;
    let atom = storedProjects.get(key);
    if (atom === undefined) {
      atom = Atom.make<EnvironmentProject | null>(null);
      storedProjects.set(key, atom);
    }
    return atom;
  };

  const ctx: CommandsContext = {
    atomRuntime,
    sessions: createEnvironmentSessionAtoms(atomRuntime),
    peerLinks: createPeerLinkEnvironmentAtoms(atomRuntime),
    projects: createProjectEnvironmentAtoms(atomRuntime, { projectAtom: getProjectAtom }),
    storedProjects,
    registry: AtomRegistry.make(),
    unmounts: [],
    mountedSessions: new Set(),
    mountedFiles: new Map(),
    mountedOverlays: new Set(),
    rememberedReads: new Map(),
    sessionGates: new Map(),
    pendingAuth: new Map(),
    peerLinksHosts: new Map(),
    unguardedWrites: new Map(),
    projectFilesHosts: new Map(),
    pendingScratch: undefined,
  };
  storyContexts.set(state, ctx);
  yield* Effect.addFinalizer(() => Effect.sync(() => disposeCurrentRegistry(ctx)));
  return ctx;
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
  awaitAtom(
    registry,
    sessionAtom,
    (result) =>
      sessionRequestCount(host) >= minRequests && !AsyncResult.isInitial(result) && !result.waiting,
  );

const updateSession = Effect.fn("CommandsStory.updateSession")(function* (
  ctx: CommandsContext,
  host: FakeHost,
  environmentId: EnvironmentId,
  override: FakeSessionOverride | null,
) {
  const sessionAtom = ctx.sessions.sessionStateAtom(environmentId);
  const nextRequestCount = sessionRequestCount(host) + 1;
  host.setHttpHandler("/api/auth/session", undefined);
  host.setSessionOverride(override);
  if (!ctx.mountedSessions.has(environmentId)) {
    ctx.mountedSessions.add(environmentId);
    ctx.unmounts.push(ctx.registry.mount(sessionAtom));
  } else {
    ctx.registry.refresh(sessionAtom);
  }
  return yield* awaitSessionAfter(ctx.registry, sessionAtom, host, nextRequestCount);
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

const fileKey = (environmentId: EnvironmentId, file: ProjectFileRef) =>
  `${environmentId}:${file.cwd}:${file.relativePath}`;

const afterScheduledTasks = (registry: AtomRegistry.AtomRegistry) =>
  Effect.callback<void>((resume) => {
    registry.schedulerAsync.makeDispatcher().scheduleTask(() => resume(Effect.void), 0);
  });

const requirePeerLinksHost = (ctx: CommandsContext, hostRef: HostRef): PeerLinksHostState => {
  const hostState = ctx.peerLinksHosts.get(hostRef.environmentId);
  if (hostState === undefined) {
    throw new Error(
      `Peer links host '${hostRef.environmentId}' not configured. Call Commands.servePeerLinks first.`,
    );
  }
  return hostState;
};

const requireProjectFilesHost = (ctx: CommandsContext, hostRef: HostRef): ProjectFilesHostState => {
  const hostState = ctx.projectFilesHosts.get(hostRef.environmentId);
  if (hostState === undefined) {
    throw new Error(
      `Project files host '${hostRef.environmentId}' not configured. Call Commands.serveProjectFiles first.`,
    );
  }
  return hostState;
};

export const Commands = {
  host(id: string, extra?: Partial<FakeHostOptions>): HostRef {
    return Host.define(id, {
      label: id,
      httpBaseUrl: `https://${id}.example.test`,
      ...extra,
    });
  },

  connect(hostRef: HostRef, options?: { readonly bearerToken?: string }): StoryStep {
    return doStep(`connect bearer host ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        yield* Client.registerBearer(hostRef, {
          bearerToken: options?.bearerToken ?? `${hostRef.environmentId}-token`,
        }).run(state);
        yield* Client.awaitConnected(hostRef).run(state);
      }),
    );
  },

  resetClient(): StoryStep {
    return doStep("reset client atom registry", (state) =>
      Effect.gen(function* () {
        const ctx = yield* getOrCreateContext(state);
        disposeCurrentRegistry(ctx);
        ctx.registry = AtomRegistry.make();
      }),
    );
  },

  grant(
    hostRef: HostRef,
    scopes: ReadonlyArray<AuthEnvironmentScope>,
    options?: { readonly expectTag?: "Success" | "Failure" },
  ): StoryStep {
    const scopeList = scopes.length === 0 ? "none" : scopes.join(", ");
    return doStep(`grant [${scopeList}] on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* getOrCreateContext(state);
        const result = yield* updateSession(
          ctx,
          state.host(hostRef),
          hostRef.environmentId,
          exactGrant(scopes),
        );
        if (options?.expectTag !== undefined) {
          expect(result._tag).toBe(options.expectTag);
        }
      }),
    );
  },

  setSession(
    hostRef: HostRef,
    override: FakeSessionOverride | null,
    options?: { readonly expectTag?: "Success" | "Failure" },
  ): StoryStep {
    return doStep(`update session on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* getOrCreateContext(state);
        const result = yield* updateSession(
          ctx,
          state.host(hostRef),
          hostRef.environmentId,
          override,
        );
        if (options?.expectTag !== undefined) {
          expect(result._tag).toBe(options.expectTag);
        }
      }),
    );
  },

  setHostGrantedScopes(hostRef: HostRef, scopes: ReadonlyArray<AuthEnvironmentScope>): StoryStep {
    return doStep(`set default granted scopes on ${hostRef.environmentId}`, (state) => {
      state.host(hostRef).setGrantedScopes(scopes);
    });
  },

  failSessionHttp(hostRef: HostRef, status: number): StoryStep {
    return doStep(
      `fail /api/auth/session with HTTP ${status} on ${hostRef.environmentId}`,
      (state) => {
        state
          .host(hostRef)
          .setHttpHandler("/api/auth/session", () =>
            Effect.succeed(new Response("internal error", { status })),
          );
      },
    );
  },

  mountSession(
    hostRef: HostRef,
    options?: { readonly expectTag?: "Success" | "Failure" },
  ): StoryStep {
    return doStep(`mount session atom on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* getOrCreateContext(state);
        const sessionAtom = ctx.sessions.sessionStateAtom(hostRef.environmentId);
        if (!ctx.mountedSessions.has(hostRef.environmentId)) {
          ctx.mountedSessions.add(hostRef.environmentId);
          ctx.unmounts.push(ctx.registry.mount(sessionAtom));
        }
        const settled = yield* awaitAtomSettled(ctx.registry, sessionAtom);
        if (options?.expectTag !== undefined) {
          expect(settled._tag).toBe(options.expectTag);
        }
      }),
    );
  },

  gateSession(hostRef: HostRef, scopes: ReadonlyArray<AuthEnvironmentScope>): StoryStep {
    return doStep(`gate /api/auth/session on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* getOrCreateContext(state);
        const host = state.host(hostRef);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        ctx.sessionGates.set(hostRef.environmentId, {
          started,
          release,
          expectedRequestCount: undefined,
        });
        host.setHttpHandler("/api/auth/session", () =>
          Effect.gen(function* () {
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
          }),
        );
      }),
    );
  },

  refreshSession(hostRef: HostRef): StoryStep {
    return doStep(`refresh session atom on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* getOrCreateContext(state);
        const host = state.host(hostRef);
        const gate = ctx.sessionGates.get(hostRef.environmentId);
        if (gate !== undefined) {
          gate.expectedRequestCount = sessionRequestCount(host) + 1;
        }
        ctx.registry.refresh(ctx.sessions.sessionStateAtom(hostRef.environmentId));
      }),
    );
  },

  awaitSessionGateStarted(hostRef: HostRef): StoryStep {
    return doStep(`await gated /api/auth/session request on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* getOrCreateContext(state);
        const gate = ctx.sessionGates.get(hostRef.environmentId);
        if (gate === undefined) {
          throw new Error(`No session gate active on '${hostRef.environmentId}'`);
        }
        yield* Deferred.await(gate.started);
        yield* Effect.yieldNow;
      }),
    );
  },

  releaseSessionGate(hostRef: HostRef, options?: { readonly awaitSettled?: boolean }): StoryStep {
    return doStep(`release gated /api/auth/session on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* getOrCreateContext(state);
        const host = state.host(hostRef);
        const gate = ctx.sessionGates.get(hostRef.environmentId);
        if (gate === undefined) {
          throw new Error(`No session gate active on '${hostRef.environmentId}'`);
        }
        yield* Deferred.succeed(gate.release, undefined);
        if (options?.awaitSettled === true && gate.expectedRequestCount !== undefined) {
          yield* awaitSessionAfter(
            ctx.registry,
            ctx.sessions.sessionStateAtom(hostRef.environmentId),
            host,
            gate.expectedRequestCount,
          );
        }
        host.setHttpHandler("/api/auth/session", undefined);
        ctx.sessionGates.delete(hostRef.environmentId);
      }),
    );
  },

  expectSessionState(
    hostRef: HostRef,
    expected: { readonly tag: "Success" | "Failure"; readonly waiting?: boolean },
  ): StoryStep {
    return expectStep(`session state on ${hostRef.environmentId} is ${expected.tag}`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* getOrCreateContext(state);
        const current = ctx.registry.get(ctx.sessions.sessionStateAtom(hostRef.environmentId));
        expect(current._tag).toBe(expected.tag);
        if (expected.waiting !== undefined) {
          expect(current.waiting).toBe(expected.waiting);
        }
      }),
    );
  },

  startAuthorize(hostRef: HostRef, method: string, input?: unknown): StoryStep {
    return doStep(`start authorize(${method}) on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* getOrCreateContext(state);
        const command = createCommandPermissions(ctx.atomRuntime, method);
        const fiber = yield* command
          .authorize(ctx.registry, hostRef.environmentId, input)
          .pipe(Effect.forkScoped);
        ctx.pendingAuth.set(hostRef.environmentId, fiber);
      }),
    );
  },

  expectAuthorizePending(hostRef: HostRef): StoryStep {
    return expectStep(`authorize on ${hostRef.environmentId} is still pending`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* getOrCreateContext(state);
        const fiber = ctx.pendingAuth.get(hostRef.environmentId);
        if (fiber === undefined) {
          throw new Error(`No pending authorize fiber on '${hostRef.environmentId}'`);
        }
        expect(fiber.pollUnsafe()).toBeUndefined();
      }),
    );
  },

  expectAuthorizeResolved(hostRef: HostRef, method: string, input?: unknown): StoryStep {
    return expectStep(`authorize(${method}) on ${hostRef.environmentId} resolves`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* getOrCreateContext(state);
        const fiber = ctx.pendingAuth.get(hostRef.environmentId);
        if (fiber === undefined) {
          throw new Error(`No pending authorize fiber on '${hostRef.environmentId}'`);
        }
        ctx.pendingAuth.delete(hostRef.environmentId);
        yield* Fiber.join(fiber);
        const command = createCommandPermissions(ctx.atomRuntime, method);
        expect(ctx.registry.get(command.permissionAtom(hostRef.environmentId, input))).toBe(true);
      }),
    );
  },

  expectAllowed(
    hostRef: HostRef,
    method: string,
    options?: { readonly input?: unknown; readonly memoized?: boolean },
  ): StoryStep {
    return expectStep(`${method} is allowed on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* getOrCreateContext(state);
        const command = createCommandPermissions(ctx.atomRuntime, method);
        const atom = command.permissionAtom(hostRef.environmentId, options?.input);
        expect(ctx.registry.get(atom)).toBe(true);
        if (options?.memoized === true) {
          expect(command.permissionAtom(hostRef.environmentId, options?.input)).toBe(atom);
        }
        yield* command.authorize(ctx.registry, hostRef.environmentId, options?.input);
      }),
    );
  },

  expectDenied(
    hostRef: HostRef,
    method: string,
    options?: {
      readonly input?: unknown;
      readonly requiredPermission?: AuthEnvironmentScope;
      readonly requiredScope?: AuthEnvironmentScope;
    },
  ): StoryStep {
    return expectStep(`${method} is denied on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* getOrCreateContext(state);
        const command = createCommandPermissions(ctx.atomRuntime, method);
        expect(
          ctx.registry.get(command.permissionAtom(hostRef.environmentId, options?.input)),
        ).toBe(false);
        const error = yield* command
          .authorize(ctx.registry, hostRef.environmentId, options?.input)
          .pipe(Effect.flip);
        expect(error._tag).toBe("EnvironmentAuthorizationError");
        if (options?.requiredPermission !== undefined) {
          expect(error.requiredPermission).toBe(options.requiredPermission);
        }
        if (options?.requiredScope !== undefined) {
          expect(error.requiredScope).toBe(options.requiredScope);
        }
      }),
    );
  },

  servePeerLinks(hostRef: HostRef, linkedPeer: PeerLinkSummaryType): StoryStep {
    return doStep(`serve peerLinks RPCs on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* getOrCreateContext(state);
        const host = state.host(hostRef);
        const hostState: PeerLinksHostState = {
          links: [],
          linkPayloads: [],
          unlinkPayloads: [],
        };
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
    );
  },

  mountPeerLinksList(
    hostRef: HostRef,
    options: { readonly expectLinks: ReadonlyArray<PeerLinkSummaryType> },
  ): StoryStep {
    return doStep(`mount peerLinks list on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* getOrCreateContext(state);
        const listAtom = ctx.peerLinks.list({ environmentId: hostRef.environmentId, input: {} });
        ctx.unmounts.push(ctx.registry.mount(listAtom));
        expect(yield* awaitAtomSuccess(ctx.registry, listAtom)).toEqual({
          links: options.expectLinks,
        });
      }),
    );
  },

  expectPeerLinkDenied(
    hostRef: HostRef,
    input: EnvironmentRpcInput<typeof WS_METHODS.peerLinksLink>,
    options: { readonly requiredPermission: AuthEnvironmentScope },
  ): StoryStep {
    return expectStep(`peerLinks.link is denied on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* getOrCreateContext(state);
        const hostState = requirePeerLinksHost(ctx, hostRef);
        const socket = state.host(hostRef).sockets[0]!;
        expect(ctx.registry.get(ctx.peerLinks.link.permissionAtom(hostRef.environmentId))).toBe(
          false,
        );
        const exit = yield* Effect.exit(
          ctx.peerLinks.link.run(ctx.registry, {
            environmentId: hostRef.environmentId,
            input,
          }),
        );
        expectAuthDeniedExit(exit, options.requiredPermission);
        expect(hostState.linkPayloads).toHaveLength(0);
        expect(socket.sentRequests(WS_METHODS.peerLinksLink)).toHaveLength(0);
      }),
    );
  },

  linkPeer(
    hostRef: HostRef,
    input: EnvironmentRpcInput<typeof WS_METHODS.peerLinksLink>,
    options: { readonly expectLinks: ReadonlyArray<PeerLinkSummaryType> },
  ): StoryStep {
    return doStep(`link peer on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* getOrCreateContext(state);
        const hostState = requirePeerLinksHost(ctx, hostRef);
        const listAtom = ctx.peerLinks.list({ environmentId: hostRef.environmentId, input: {} });
        expect(ctx.registry.get(ctx.peerLinks.link.permissionAtom(hostRef.environmentId))).toBe(
          true,
        );
        const exit = yield* Effect.exit(
          ctx.peerLinks.link.run(ctx.registry, {
            environmentId: hostRef.environmentId,
            input,
          }),
        );
        expect(exit._tag).toBe("Success");
        expect(hostState.linkPayloads).toEqual([input]);
        expect(yield* awaitAtomSuccess(ctx.registry, listAtom)).toEqual({
          links: options.expectLinks,
        });
      }),
    );
  },

  expectPeerUnlinkDenied(
    hostRef: HostRef,
    peerEnvironmentId: EnvironmentId,
    options: {
      readonly requiredPermission: AuthEnvironmentScope;
      readonly expectLinks: ReadonlyArray<PeerLinkSummaryType>;
    },
  ): StoryStep {
    return expectStep(`peerLinks.unlink is denied on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* getOrCreateContext(state);
        const hostState = requirePeerLinksHost(ctx, hostRef);
        const listAtom = ctx.peerLinks.list({ environmentId: hostRef.environmentId, input: {} });
        const socket = state.host(hostRef).sockets[0]!;
        expect(ctx.registry.get(ctx.peerLinks.unlink.permissionAtom(hostRef.environmentId))).toBe(
          false,
        );
        const exit = yield* Effect.exit(
          ctx.peerLinks.unlink.run(ctx.registry, {
            environmentId: hostRef.environmentId,
            input: { environmentId: peerEnvironmentId },
          }),
        );
        expectAuthDeniedExit(exit, options.requiredPermission);
        expect(hostState.unlinkPayloads).toHaveLength(0);
        expect(socket.sentRequests(WS_METHODS.peerLinksUnlink)).toHaveLength(0);
        expect(yield* awaitAtomSuccess(ctx.registry, listAtom)).toEqual({
          links: options.expectLinks,
        });
      }),
    );
  },

  unlinkPeer(
    hostRef: HostRef,
    peerEnvironmentId: EnvironmentId,
    options: { readonly expectLinks: ReadonlyArray<PeerLinkSummaryType> },
  ): StoryStep {
    return doStep(`unlink peer on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* getOrCreateContext(state);
        const hostState = requirePeerLinksHost(ctx, hostRef);
        const listAtom = ctx.peerLinks.list({ environmentId: hostRef.environmentId, input: {} });
        expect(ctx.registry.get(ctx.peerLinks.unlink.permissionAtom(hostRef.environmentId))).toBe(
          true,
        );
        const exit = yield* Effect.exit(
          ctx.peerLinks.unlink.run(ctx.registry, {
            environmentId: hostRef.environmentId,
            input: { environmentId: peerEnvironmentId },
          }),
        );
        expect(exit._tag).toBe("Success");
        expect(hostState.unlinkPayloads).toEqual([{ environmentId: peerEnvironmentId }]);
        expect(yield* awaitAtomSuccess(ctx.registry, listAtom)).toEqual({
          links: options.expectLinks,
        });
      }),
    );
  },

  recordUnguardedWrites(hostRef: HostRef): StoryStep {
    return doStep(`record guarded write RPCs on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* getOrCreateContext(state);
        const host = state.host(hostRef);
        ctx.unguardedWrites.set(hostRef.environmentId, 0);
        host.setRpcHandler(WS_METHODS.scheduledTasksDelete, ({ socket, request }) =>
          Effect.sync(() => {
            ctx.unguardedWrites.set(
              hostRef.environmentId,
              (ctx.unguardedWrites.get(hostRef.environmentId) ?? 0) + 1,
            );
            socket.sendExitSuccess(request.id, { id: ScheduledTaskId.make("task") });
          }),
        );
        host.setRpcHandler(WS_METHODS.gitRunStackedAction, ({ socket, request }) =>
          Effect.sync(() => {
            ctx.unguardedWrites.set(
              hostRef.environmentId,
              (ctx.unguardedWrites.get(hostRef.environmentId) ?? 0) + 1,
            );
            socket.sendExitSuccess(request.id, null);
          }),
        );
      }),
    );
  },

  expectUnguardedUnaryRejected<TTag extends EnvironmentUnaryRpcTag>(
    hostRef: HostRef,
    tag: TTag,
    input: EnvironmentRpcInput<TTag>,
  ): StoryStep {
    return expectStep(`direct requestGuarded(${tag}) fails before socket`, (state) =>
      Effect.gen(function* () {
        const error = yield* state
          .registry()
          .run(hostRef.environmentId, requestGuarded(tag, input))
          .pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "EnvironmentAuthorizationError" });
      }),
    );
  },

  expectUnguardedStreamRejected<TTag extends EnvironmentStreamCommandRpcTag>(
    hostRef: HostRef,
    tag: TTag,
    input: EnvironmentRpcInput<TTag>,
  ): StoryStep {
    return expectStep(`direct runStreamGuarded(${tag}) fails before socket`, (state) =>
      Effect.gen(function* () {
        const error = yield* state
          .registry()
          .run(hostRef.environmentId, runStreamGuarded(tag, input).pipe(Stream.runDrain))
          .pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "EnvironmentAuthorizationError" });
      }),
    );
  },

  expectNoUnguardedWrites(hostRef: HostRef, methods: ReadonlyArray<string>): StoryStep {
    return expectStep(`no unguarded write RPCs reached ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* getOrCreateContext(state);
        const socket = state.host(hostRef).sockets[0]!;
        expect(ctx.unguardedWrites.get(hostRef.environmentId) ?? 0).toBe(0);
        for (const method of methods) {
          expect(socket.sentRequests(method)).toHaveLength(0);
        }
      }),
    );
  },

  serveProjectFiles(
    hostRef: HostRef,
    options: {
      readonly files: Readonly<Record<string, string>>;
      readonly scratchProjectId: ProjectId;
      readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
    },
  ): StoryStep {
    return doStep(`serve project files and scratch on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* getOrCreateContext(state);
        const host = state.host(hostRef);
        const hostState: ProjectFilesHostState = {
          contents: new Map(Object.entries(options.files)),
          reads: new Map(),
          failReads: false,
          ensureScratchCalled: yield* Deferred.make<void>(),
        };
        ctx.projectFilesHosts.set(hostRef.environmentId, hostState);
        host.setSessionOverride(exactGrant(options.scopes));
        host.setRpcHandler(WS_METHODS.projectsReadFile, ({ socket, request }) =>
          Effect.sync(() => {
            const relativePath =
              request.payload !== null &&
              typeof request.payload === "object" &&
              "relativePath" in request.payload &&
              typeof request.payload.relativePath === "string"
                ? request.payload.relativePath
                : "foo";
            if (hostState.failReads) {
              socket.sendExitFail(
                request.id,
                encodeReadFileError(
                  new ProjectReadFileError({
                    cwd: "/repo",
                    relativePath,
                    failure: "operation_failed",
                  }),
                ),
              );
              return;
            }
            hostState.reads.set(relativePath, (hostState.reads.get(relativePath) ?? 0) + 1);
            const contents = hostState.contents.get(relativePath) ?? "";
            socket.sendExitSuccess(
              request.id,
              encodeReadFileResult({
                relativePath,
                byteLength: contents.length,
                contents,
                truncated: false,
              }),
            );
          }),
        );
        host.setRpcHandler(WS_METHODS.projectsEnsureScratch, ({ socket, request }) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(hostState.ensureScratchCalled, undefined);
            socket.sendExitSuccess(request.id, { projectId: options.scratchProjectId });
          }),
        );
      }),
    );
  },

  writeHostFile(hostRef: HostRef, relativePath: string, contents: string): StoryStep {
    return doStep(`update host file '${relativePath}' on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* getOrCreateContext(state);
        requireProjectFilesHost(ctx, hostRef).contents.set(relativePath, contents);
      }),
    );
  },

  setHostFileReadsFail(hostRef: HostRef, failReads: boolean): StoryStep {
    return doStep(
      `set project readFile failure=${String(failReads)} on ${hostRef.environmentId}`,
      (state) =>
        Effect.gen(function* () {
          const ctx = yield* getOrCreateContext(state);
          requireProjectFilesHost(ctx, hostRef).failReads = failReads;
        }),
    );
  },

  openFile(
    hostRef: HostRef,
    file: ProjectFileRef,
    options?: { readonly expectWarmContents?: string },
  ): StoryStep {
    return doStep(`open project file '${file.relativePath}' on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* getOrCreateContext(state);
        const query = ctx.projects.readFile({
          environmentId: hostRef.environmentId,
          input: file,
        });
        const key = fileKey(hostRef.environmentId, file);
        const unmount = ctx.registry.mount(query);
        ctx.mountedFiles.set(key, unmount);
        if (options?.expectWarmContents !== undefined) {
          const warm = ctx.registry.get(query);
          expect(warm._tag).toBe("Success");
          if (warm._tag === "Success") {
            expect(warm.value.contents).toBe(options.expectWarmContents);
          }
        }
      }),
    );
  },

  closeFile(hostRef: HostRef, file: ProjectFileRef): StoryStep {
    return doStep(
      `close project file '${file.relativePath}' on ${hostRef.environmentId}`,
      (state) =>
        Effect.gen(function* () {
          const ctx = yield* getOrCreateContext(state);
          const key = fileKey(hostRef.environmentId, file);
          const unmount = ctx.mountedFiles.get(key);
          if (unmount !== undefined) {
            ctx.mountedFiles.delete(key);
            unmount();
          }
          yield* afterScheduledTasks(ctx.registry);
        }),
    );
  },

  refreshFile(hostRef: HostRef, file: ProjectFileRef): StoryStep {
    return doStep(
      `refresh project file '${file.relativePath}' on ${hostRef.environmentId}`,
      (state) =>
        Effect.gen(function* () {
          const ctx = yield* getOrCreateContext(state);
          const query = ctx.projects.readFile({
            environmentId: hostRef.environmentId,
            input: file,
          });
          ctx.registry.refresh(query);
        }),
    );
  },

  expectFileContents(
    hostRef: HostRef,
    file: ProjectFileRef,
    expectedContents: string,
    options?: {
      readonly readCount?: number;
      readonly rememberAs?: string;
      readonly sameAs?: string;
    },
  ): StoryStep {
    return expectStep(
      `project file '${file.relativePath}' resolves to '${expectedContents}'`,
      (state) =>
        Effect.gen(function* () {
          const ctx = yield* getOrCreateContext(state);
          const query = ctx.projects.readFile({
            environmentId: hostRef.environmentId,
            input: file,
          });
          yield* afterScheduledTasks(ctx.registry);
          const result = yield* AtomRegistry.getResult(ctx.registry, query, {
            suspendOnWaiting: true,
          });
          expect(result.contents).toBe(expectedContents);
          if (options?.readCount !== undefined) {
            expect(requireProjectFilesHost(ctx, hostRef).reads.get(file.relativePath) ?? 0).toBe(
              options.readCount,
            );
          }
          if (options?.sameAs !== undefined) {
            const remembered = ctx.rememberedReads.get(options.sameAs);
            if (remembered === undefined) {
              return yield* new ClientStoryStepError({
                message: `No remembered file read '${options.sameAs}'`,
              });
            }
            expect(result).toBe(remembered);
          }
          if (options?.rememberAs !== undefined) {
            ctx.rememberedReads.set(options.rememberAs, result);
          }
        }),
    );
  },

  expectFileReadFailed(hostRef: HostRef, file: ProjectFileRef): StoryStep {
    return expectStep(`project file '${file.relativePath}' read fails`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* getOrCreateContext(state);
        const query = ctx.projects.readFile({
          environmentId: hostRef.environmentId,
          input: file,
        });
        const exit = yield* Effect.exit(
          AtomRegistry.getResult(ctx.registry, query, { suspendOnWaiting: true }),
        );
        expect(exit._tag).toBe("Failure");
      }),
    );
  },

  setSavedOverlay(
    hostRef: HostRef,
    file: ProjectFileRef,
    options: { readonly fromRemembered: string; readonly contents: string },
  ): StoryStep {
    return doStep(
      `set saved overlay on '${file.relativePath}' (${hostRef.environmentId})`,
      (state) =>
        Effect.gen(function* () {
          const ctx = yield* getOrCreateContext(state);
          const base = ctx.rememberedReads.get(options.fromRemembered);
          if (base === undefined) {
            throw new Error(`No remembered file read '${options.fromRemembered}'`);
          }
          const query = ctx.projects.readFile({
            environmentId: hostRef.environmentId,
            input: file,
          });
          const overlay = ctx.projects.optimisticFile({
            environmentId: hostRef.environmentId,
            ...file,
          });
          const key = fileKey(hostRef.environmentId, file);
          if (!ctx.mountedOverlays.has(key)) {
            ctx.mountedOverlays.add(key);
            ctx.unmounts.push(ctx.registry.mount(overlay));
          }
          ctx.registry.set(overlay, {
            data: { ...base, contents: options.contents },
            saved: true,
            confirmingQuery: query,
          });
        }),
    );
  },

  setDraftOverlay(
    hostRef: HostRef,
    file: ProjectFileRef,
    options: { readonly fromRemembered: string; readonly contents: string },
  ): StoryStep {
    return doStep(
      `set draft overlay on '${file.relativePath}' (${hostRef.environmentId})`,
      (state) =>
        Effect.gen(function* () {
          const ctx = yield* getOrCreateContext(state);
          const base = ctx.rememberedReads.get(options.fromRemembered);
          if (base === undefined) {
            throw new Error(`No remembered file read '${options.fromRemembered}'`);
          }
          const overlay = ctx.projects.optimisticFile({
            environmentId: hostRef.environmentId,
            ...file,
          });
          const key = fileKey(hostRef.environmentId, file);
          if (!ctx.mountedOverlays.has(key)) {
            ctx.mountedOverlays.add(key);
            ctx.unmounts.push(ctx.registry.mount(overlay));
          }
          ctx.registry.set(overlay, {
            data: { ...base, contents: options.contents },
            saved: false,
          });
        }),
    );
  },

  expectOverlay(
    hostRef: HostRef,
    file: ProjectFileRef,
    expectedContents: string | null,
  ): StoryStep {
    return expectStep(
      `overlay for '${file.relativePath}' is ${expectedContents === null ? "cleared" : `'${expectedContents}'`}`,
      (state) =>
        Effect.gen(function* () {
          const ctx = yield* getOrCreateContext(state);
          const overlay = ctx.projects.optimisticFile({
            environmentId: hostRef.environmentId,
            ...file,
          });
          if (expectedContents === null) {
            expect(ctx.registry.get(overlay)).toBeNull();
          } else {
            expect(ctx.registry.get(overlay)?.data.contents).toBe(expectedContents);
          }
        }),
    );
  },

  startOpenScratch(hostRef: HostRef): StoryStep {
    return doStep(`start openScratch on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* getOrCreateContext(state);
        ctx.pendingScratch = yield* Effect.exit(
          ctx.projects.openScratch.run(ctx.registry, {
            environmentId: hostRef.environmentId,
            input: {},
          }),
        ).pipe(Effect.forkScoped);
      }),
    );
  },

  awaitEnsureScratchCalled(hostRef: HostRef): StoryStep {
    return doStep(`await projectsEnsureScratch RPC on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* getOrCreateContext(state);
        yield* Deferred.await(requireProjectFilesHost(ctx, hostRef).ensureScratchCalled);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
      }),
    );
  },

  expectOpenScratchPending(): StoryStep {
    return expectStep("openScratch is waiting for store arrival", (state) =>
      Effect.gen(function* () {
        const ctx = yield* getOrCreateContext(state);
        if (ctx.pendingScratch === undefined) {
          throw new Error("No pending openScratch fiber. Call Commands.startOpenScratch first.");
        }
        expect(ctx.pendingScratch.pollUnsafe()).toBeUndefined();
      }),
    );
  },

  deliverProjectToStore(hostRef: HostRef, project: EnvironmentProject): StoryStep {
    return doStep(`deliver project '${project.id}' into client store`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* getOrCreateContext(state);
        const key = `${hostRef.environmentId}:${project.id}`;
        let atom = ctx.storedProjects.get(key);
        if (atom === undefined) {
          atom = Atom.make<EnvironmentProject | null>(null);
          ctx.storedProjects.set(key, atom);
        }
        ctx.registry.set(atom, project);
      }),
    );
  },

  expectOpenScratchResolved(expectedProject: EnvironmentProject): StoryStep {
    return expectStep(`openScratch resolves with project '${expectedProject.id}'`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* getOrCreateContext(state);
        if (ctx.pendingScratch === undefined) {
          throw new Error("No pending openScratch fiber. Call Commands.startOpenScratch first.");
        }
        const fiber = ctx.pendingScratch;
        ctx.pendingScratch = undefined;
        expect(yield* Fiber.join(fiber)).toMatchObject({
          _tag: "Success",
          value: expectedProject,
        });
      }),
    );
  },
};
