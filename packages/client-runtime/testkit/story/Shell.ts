import type { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ShellBootstrap,
  OrchestrationV2ShellHttpSnapshot,
  OrchestrationV2ShellStreamItem,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem as OrchestrationV2ShellStreamItemType,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { ServerConfig, type ServerConfig as ServerConfigType } from "@t3tools/contracts/server";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { expect } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
} from "../../src/connection/catalog.ts";
import { BearerConnectionTarget } from "../../src/connection/model.ts";
import * as EnvironmentSupervisor from "../../src/connection/supervisor.ts";
import type * as Persistence from "../../src/platform/persistence.ts";
import {
  type EnvironmentShellState,
  makeEnvironmentShellState,
} from "../../src/state/environmentShells.ts";
import { v2ShellSnapshot, v2ThreadShell } from "../../src/state/orchestrationV2TestFixtures.ts";
import type { FakeHost, FakeHostOptions } from "../FakeHost.ts";
import type { InMemoryStorage } from "../FakePlatform.ts";
import { Client, Host, Relay, doStep, expectStep } from "./Actors.ts";
import {
  awaitRef,
  createHostStore,
  dropSocketsSafe,
  reconnectHost,
  recordRpcStream,
  type ClientStoryState,
  type HostRef,
  type RecordedRpcSubscription,
  type RpcStreamRecorder,
  type StoryStep,
} from "./Runner.ts";

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;
const CACHED_SEQUENCE = 7;
const HTTP_SEQUENCE = 9;

const CURRENT_ORIGIN = {
  serverVersion: "1.0.0",
  databaseMigration: null,
  omitIdleSubagents: false,
  omitOlderSettled: false,
} as const;

const RECENT_ORIGIN: Persistence.ShellCacheOrigin = { ...CURRENT_ORIGIN, snapshotAt: NOW - HOUR };
const FAMILY_FLAGS = { omitIdleSubagents: true, omitOlderSettled: true } as const;
const FAMILY_ORIGIN: Persistence.ShellCacheOrigin = { ...RECENT_ORIGIN, ...FAMILY_FLAGS };
const FAMILY_CAPABILITIES = {
  repositoryIdentity: true,
  shellThreadFamilies: true,
  shellOlderSettled: true,
} as const;
const SHELL_WIRE_FLAGS = {
  compactShell: true,
  compactIds: true,
  acceptShellDeltas: true,
  includeBootstrap: true,
} as const;

const encodeHttpShellSnapshot = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2ShellHttpSnapshot),
);
const encodeShellStreamItem = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ShellStreamItem));
const encodeServerConfig = Schema.encodeSync(ServerConfig);

type RecordedShellSub = RecordedRpcSubscription<OrchestrationV2ShellStreamItemType>;

interface RecordedHttpShellQuery {
  readonly omitIdleSubagents: boolean;
  readonly omitOlderSettled: boolean;
  readonly resumeFrom: number | undefined;
}

type HttpShellMode =
  | "snapshot"
  | "incrementing"
  | "resumable"
  | {
      readonly kind: "custom";
      readonly snapshot?: OrchestrationV2ShellSnapshot;
      readonly status?: number;
      readonly gate?: boolean;
      readonly resumableOnResumeFrom?: boolean;
      readonly projectIdentities?: string;
    };

interface ShellOpenOptions {
  readonly transport?: "bearer" | "relay" | "platform-bearer";
  readonly bearerToken?: string;
  readonly http?: HttpShellMode;
  readonly holdConfig?: boolean;
  readonly wrongEnvId?: string;
  readonly holdWsTicket?: boolean;
  readonly databaseMigration?: number;
  readonly onSub?: (sub: RecordedShellSub, index: number) => void;
}

interface TimelineEntry {
  readonly status: EnvironmentShellState["status"];
  readonly sequence: number | undefined;
}

interface Gate {
  readonly started: Deferred.Deferred<void>;
  readonly release: Deferred.Deferred<void>;
}

interface ShellStateExpectation {
  readonly await?: boolean;
  readonly recordGeneration?: boolean;
  readonly status?: EnvironmentShellState["status"];
  readonly notStatus?: EnvironmentShellState["status"];
  readonly sequence?: number;
  readonly projectTitle?: string;
  readonly threadTitle?: string;
  readonly threadStatus?: OrchestrationV2ThreadShell["status"];
  readonly threadPullRequests?: ReadonlyArray<ThreadPullRequestLink>;
  readonly generationPositive?: boolean;
  readonly generationBumped?: boolean;
  readonly generationUnchanged?: boolean;
  readonly removedAt?: ReadonlyArray<readonly [string, number]>;
  readonly hasError?: boolean;
  readonly errorMessage?: string;
  readonly noError?: boolean;
}

const makeBoxContext = () => ({
  stream: undefined as RpcStreamRecorder<OrchestrationV2ShellStreamItemType> | undefined,
  namedSubs: new Map<string, RecordedShellSub>(),
  httpQueries: [] as Array<RecordedHttpShellQuery>,
  savedSnapshots: new Map<string, OrchestrationV2ShellSnapshot>(),
  savedDiskEntries: [] as Array<readonly [number, string | undefined]>,
  currentSub: undefined as RecordedShellSub | undefined,
  shellState: undefined as SubscriptionRef.SubscriptionRef<EnvironmentShellState> | undefined,
  shellScope: undefined as Scope.Closeable | undefined,
  configGate: undefined as Deferred.Deferred<void> | undefined,
  httpGate: undefined as Gate | undefined,
  ticketGate: undefined as Gate | undefined,
  httpCompletedCount: 0,
  lastGeneration: 0,
  lastSaveCount: 0,
  statusWatch: undefined as
    | Fiber.Fiber<ReadonlyArray<EnvironmentShellState["status"]>, never>
    | undefined,
  sequenceWatch: undefined as Fiber.Fiber<ReadonlyArray<number>, never> | undefined,
  timelineWatch: undefined as Effect.Effect<ReadonlyArray<TimelineEntry>> | undefined,
});

type ShellBoxContext = ReturnType<typeof makeBoxContext>;

const boxStore = createHostStore<ShellBoxContext>("Shell box", () => Effect.sync(makeBoxContext));

const makeGate = Effect.fn("ShellStory.makeGate")(function* (): Effect.fn.Return<Gate> {
  return {
    started: yield* Deferred.make<void>(),
    release: yield* Deferred.make<void>(),
  };
});

const awaitGateStarted = (gate: Gate | undefined, label: string) => {
  if (gate === undefined) return Effect.die(new Error(`${label} is not gated`));
  return Deferred.await(gate.started);
};

const releaseGate = (gate: Gate | undefined) =>
  gate === undefined ? Effect.void : Deferred.succeed(gate.release, undefined).pipe(Effect.asVoid);

const requireShellState = (state: ClientStoryState, box: HostRef) => {
  const ctx = boxStore.require(state, box);
  if (ctx.shellState === undefined) {
    throw new Error(`Shell state for '${box.environmentId}' is not running`);
  }
  return ctx.shellState;
};

const requireStream = (state: ClientStoryState, box: HostRef) => {
  const ctx = boxStore.require(state, box);
  if (ctx.stream === undefined) {
    throw new Error(`Shell stream for '${box.environmentId}' has not been opened`);
  }
  return ctx.stream;
};

const requireSub = (state: ClientStoryState, box: HostRef, name?: string): RecordedShellSub => {
  const ctx = boxStore.require(state, box);
  const sub = name === undefined ? ctx.currentSub : ctx.namedSubs.get(name);
  if (sub === undefined) {
    throw new Error(
      name === undefined
        ? `No active shell subscription for '${box.environmentId}'. Call Shell.acceptSub(box) first.`
        : `No named shell subscription '${name}' for '${box.environmentId}'.`,
    );
  }
  return sub;
};

const parseHttpShellQuery = (url: URL): RecordedHttpShellQuery => ({
  omitIdleSubagents: url.searchParams.get("omitIdleSubagents") === "1",
  omitOlderSettled: url.searchParams.get("omitOlderSettled") === "1",
  resumeFrom: url.searchParams.has("resumeFrom")
    ? Number(url.searchParams.get("resumeFrom"))
    : undefined,
});

const httpShellJson = (snapshot: OrchestrationV2ShellSnapshot, projectIdentities?: string) =>
  Response.json(
    encodeHttpShellSnapshot({
      ...snapshot,
      ...(projectIdentities === undefined ? {} : { projectIdentities }),
    }),
  );

const setDatabaseMigration = (host: FakeHost, databaseMigration: number) => {
  host.serverConfig = {
    ...host.serverConfig,
    environment: { ...host.descriptor, databaseMigration },
  };
};

const makeEnrichment = (
  snapshot: OrchestrationV2ShellSnapshot,
  snapshotSequence = snapshot.snapshotSequence,
): OrchestrationV2ShellStreamItemType => ({
  kind: "snapshot",
  snapshot: {
    ...snapshot,
    snapshotSequence,
    projects: snapshot.projects.map((project) => ({ ...project })),
    threads: [],
    archivedThreads: [],
  },
  resolvedRepositoryIdentityRoots: snapshot.projects.map((project) => project.workspaceRoot),
});

const makePlatformRegistration = (host: FakeHost, token: string) => {
  const connectionId = `bearer:${host.environmentId}`;
  return new BearerConnectionRegistration({
    target: new BearerConnectionTarget({
      environmentId: host.environmentId,
      label: host.descriptor.label,
      connectionId,
    }),
    profile: new BearerConnectionProfile({
      connectionId,
      environmentId: host.environmentId,
      label: host.descriptor.label,
      httpBaseUrl: host.httpBaseUrl,
      wsBaseUrl: host.wsBaseUrl,
    }),
    credential: new BearerConnectionCredential({ token }),
  });
};

const closeShellScope = Effect.fn("ShellStory.closeShellScope")(function* (ctx: ShellBoxContext) {
  if (ctx.shellScope !== undefined) {
    const scope = ctx.shellScope;
    ctx.shellScope = undefined;
    yield* Scope.close(scope, Exit.void);
  }
});

const mountShellScope = Effect.fn("ShellStory.mountShellScope")(function* (
  state: ClientStoryState,
  box: HostRef,
  ctx: ShellBoxContext,
) {
  const scope = yield* Scope.make();
  ctx.shellScope = scope;
  yield* Effect.addFinalizer(() =>
    Effect.suspend(() => (ctx.shellScope === scope ? closeShellScope(ctx) : Effect.void)),
  );
  ctx.shellState = yield* state
    .registry()
    .run(box.environmentId, makeEnvironmentShellState())
    .pipe(Effect.provide(state.runtimeContext()), Scope.provide(scope));
});

const forkWatch = <A>(
  ref: SubscriptionRef.SubscriptionRef<EnvironmentShellState>,
  transform: (changes: Stream.Stream<EnvironmentShellState>) => Stream.Stream<A>,
) =>
  transform(SubscriptionRef.changes(ref)).pipe(
    Stream.runCollect,
    Effect.forkScoped({ startImmediately: true }),
  );

const assertShellState = Effect.fn("ShellStory.assertShellState")(function* (
  state: ClientStoryState,
  box: HostRef,
  options: ShellStateExpectation,
) {
  const ctx = boxStore.require(state, box);
  const ref = requireShellState(state, box);
  const current =
    options.await === true
      ? yield* awaitRef(ref, (s) => {
          if (options.status !== undefined && s.status !== options.status) return false;
          if (options.generationPositive === true && s.generation <= 0) return false;
          if (
            (options.hasError === true || options.errorMessage !== undefined) &&
            Option.isNone(s.error)
          ) {
            return false;
          }
          if (
            options.sequence !== undefined &&
            !Option.exists(s.snapshot, (snap) => snap.snapshotSequence === options.sequence)
          ) {
            return false;
          }
          if (
            options.projectTitle !== undefined &&
            !Option.exists(s.snapshot, (snap) => snap.projects[0]?.title === options.projectTitle)
          ) {
            return false;
          }
          if (
            options.removedAt !== undefined &&
            options.removedAt.length > 0 &&
            s.removedAt.size < options.removedAt.length
          ) {
            return false;
          }
          return true;
        })
      : yield* SubscriptionRef.get(ref);

  if (options.status !== undefined) expect(current.status).toBe(options.status);
  if (options.notStatus !== undefined) expect(current.status).not.toBe(options.notStatus);
  if (options.generationPositive === true) expect(current.generation).toBeGreaterThan(0);
  if (options.generationBumped === true)
    expect(current.generation).toBeGreaterThan(ctx.lastGeneration);
  if (options.generationUnchanged === true) expect(current.generation).toBe(ctx.lastGeneration);
  if (options.removedAt !== undefined) {
    expect([...current.removedAt]).toEqual(
      options.removedAt.map(([id, seq]) => [ThreadId.make(id), seq]),
    );
  }
  if (options.hasError !== undefined) expect(Option.isSome(current.error)).toBe(options.hasError);
  if (options.errorMessage !== undefined) {
    expect(Option.map(current.error, (error) => error.message)).toEqual(
      Option.some(options.errorMessage),
    );
  }
  if (options.noError === true) expect(current.error).toEqual(Option.none());

  const needsSnap =
    options.sequence !== undefined ||
    options.projectTitle !== undefined ||
    options.threadTitle !== undefined ||
    options.threadStatus !== undefined ||
    options.threadPullRequests !== undefined;
  if (needsSnap) {
    const snap = Option.getOrThrow(current.snapshot);
    if (options.sequence !== undefined) expect(snap.snapshotSequence).toBe(options.sequence);
    if (options.projectTitle !== undefined)
      expect(snap.projects[0]?.title).toBe(options.projectTitle);
    if (options.threadTitle !== undefined) expect(snap.threads[0]?.title).toBe(options.threadTitle);
    if (options.threadStatus !== undefined)
      expect(snap.threads[0]?.status).toBe(options.threadStatus);
    if (options.threadPullRequests !== undefined) {
      expect(snap.threads[0]?.pullRequests).toEqual(options.threadPullRequests);
    }
  }
  if (options.recordGeneration === true) ctx.lastGeneration = current.generation;
});

const installHttpMode = Effect.fn("ShellStory.installHttpMode")(function* (
  state: ClientStoryState,
  box: HostRef,
  ctx: ShellBoxContext,
  mode: HttpShellMode,
) {
  ctx.httpGate = typeof mode === "object" && mode.gate === true ? yield* makeGate() : undefined;
  state.host(box).setHttpHandler("/api/orchestration/shell", ({ url }) =>
    Effect.gen(function* () {
      const query = parseHttpShellQuery(url);
      ctx.httpQueries.push(query);
      const count = ctx.httpQueries.length;
      const custom = typeof mode === "object" ? mode : undefined;

      if (
        mode === "resumable" ||
        (custom?.resumableOnResumeFrom === true && query.resumeFrom !== undefined)
      ) {
        ctx.httpCompletedCount += 1;
        return Response.json({ resumable: true });
      }
      if (ctx.httpGate !== undefined) {
        yield* Deferred.succeed(ctx.httpGate.started, undefined);
        yield* Deferred.await(ctx.httpGate.release);
      }
      ctx.httpCompletedCount += 1;
      if (custom?.status !== undefined) {
        return new Response("unavailable", { status: custom.status });
      }
      const seq = mode === "incrementing" ? HTTP_SEQUENCE + count - 1 : HTTP_SEQUENCE;
      const snap = custom?.snapshot ?? { ...v2ShellSnapshot, snapshotSequence: seq };
      return httpShellJson(snap, custom?.projectIdentities ?? `identities-${count}`);
    }),
  );
});

export const Shell = {
  NOW,
  HOUR,
  CACHED_SEQUENCE,
  HTTP_SEQUENCE,
  CURRENT_ORIGIN,
  RECENT_ORIGIN,
  FAMILY_FLAGS,
  FAMILY_ORIGIN,
  SHELL_WIRE_FLAGS,

  box(id: string, extra?: Partial<FakeHostOptions>): HostRef {
    return Host.define(id, {
      label: id,
      httpBaseUrl: `https://${id}.example.test`,
      serverVersion: "1.0.0",
      ...extra,
    });
  },

  familyBox(
    id: string,
    serverConfig: FakeHostOptions["serverConfig"] = {
      shellThreadFamilies: true,
      shellOlderSettled: true,
    },
  ): HostRef {
    return Shell.box(id, { capabilities: FAMILY_CAPABILITIES, serverConfig });
  },

  /** A family box whose shell subscription answers `includeBootstrap`; push it with `pushBootstrap`. */
  bootstrapBox(id: string, serverConfig?: FakeHostOptions["serverConfig"]): HostRef {
    return Shell.box(id, {
      capabilities: { ...FAMILY_CAPABILITIES, shellBootstrap: true },
      serverConfig: { shellThreadFamilies: true, shellOlderSettled: true, ...serverConfig },
    });
  },

  seedCache(
    storage: InMemoryStorage,
    box: HostRef,
    snapshotSequence: number,
    origin?: Persistence.ShellCacheOrigin,
  ) {
    storage.shellCache.set(box.environmentId, {
      ...v2ShellSnapshot,
      snapshotSequence,
      ...(origin === undefined ? {} : { origin }),
    });
  },

  snapshot(
    snapshotSequence: number,
    overrides?: Partial<OrchestrationV2ShellSnapshot>,
  ): OrchestrationV2ShellStreamItemType {
    return {
      kind: "snapshot",
      snapshot: { ...v2ShellSnapshot, snapshotSequence, ...overrides },
    };
  },

  threadUpdated(
    sequence: number,
    thread?: Partial<OrchestrationV2ThreadShell>,
  ): OrchestrationV2ShellStreamItemType {
    return {
      kind: "thread.updated",
      sequence,
      location: "active",
      thread: { ...v2ThreadShell, ...thread },
    };
  },

  threadRemoved(
    sequence: number,
    threadId: string | ThreadId,
    options?: { readonly deleted?: true },
  ): OrchestrationV2ShellStreamItemType {
    return {
      kind: "thread.removed",
      sequence,
      location: "active",
      threadId: typeof threadId === "string" ? ThreadId.make(threadId) : threadId,
      ...options,
    };
  },

  threadPatched(
    sequence: number,
    threadId: string | ThreadId,
    patch: { readonly title?: string },
  ): OrchestrationV2ShellStreamItemType {
    return {
      kind: "thread.patched",
      sequence,
      location: "active",
      threadId: typeof threadId === "string" ? ThreadId.make(threadId) : threadId,
      patch,
    };
  },

  synced(throughSequence?: number): OrchestrationV2ShellStreamItemType {
    return throughSequence === undefined
      ? { kind: "synchronized" }
      : { kind: "synchronized", throughSequence };
  },

  snapshotRequired: {
    kind: "snapshot-required",
  } as const satisfies OrchestrationV2ShellStreamItemType,

  cursor(sequence: number): OrchestrationV2ShellStreamItemType {
    return { kind: "cursor", sequence };
  },

  setClock(epochMs = NOW): StoryStep {
    return doStep(`set clock to ${epochMs}`, () => TestClock.setTime(epochMs));
  },

  open(box: HostRef, options: ShellOpenOptions = {}): StoryStep {
    const transport = options.transport ?? "bearer";
    return doStep(`open shell sync on ${box.environmentId} (${transport})`, (state) =>
      Effect.gen(function* () {
        const host = state.host(box);
        const ctx = yield* boxStore.getOrCreate(state, box);

        if (options.databaseMigration !== undefined) {
          setDatabaseMigration(host, options.databaseMigration);
        }

        if (options.wrongEnvId !== undefined || options.holdConfig === true) {
          const configGate = yield* Deferred.make<void>();
          ctx.configGate = configGate;
          if (options.wrongEnvId !== undefined) {
            const wrongConfig: ServerConfigType = {
              ...host.serverConfig,
              environment: {
                ...host.descriptor,
                environmentId: EnvironmentId.make(options.wrongEnvId),
              },
            };
            host.setRpcHandler(WS_METHODS.subscribeServerConfig, ({ socket, request }) =>
              Deferred.await(configGate).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    socket.sendChunk(request.id, [
                      { version: 1, type: "snapshot", config: encodeServerConfig(wrongConfig) },
                    ]);
                  }),
                ),
              ),
            );
          } else {
            host.setDeferInitialConfig(configGate);
          }
        }

        if (options.holdWsTicket === true) {
          const ticketGate = yield* makeGate();
          ctx.ticketGate = ticketGate;
          host.setHttpHandler("/api/auth/websocket-ticket/rpc", () =>
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              yield* Deferred.succeed(ticketGate.started, undefined);
              yield* Deferred.await(ticketGate.release);
              return Response.json({
                ticket: `ws-ticket-${box.environmentId}`,
                expiresAt: DateTime.formatIso(DateTime.makeUnsafe(now + 60_000)),
              });
            }),
          );
        }

        if (options.http !== undefined) {
          yield* installHttpMode(state, box, ctx, options.http);
        }

        ctx.stream = yield* recordRpcStream<OrchestrationV2ShellStreamItemType>(
          host,
          ORCHESTRATION_V2_WS_METHODS.subscribeShell,
          {
            encode: encodeShellStreamItem,
            ...(options.onSub === undefined ? {} : { onSub: options.onSub }),
          },
        );

        const waitConnected =
          options.holdConfig !== true &&
          options.wrongEnvId === undefined &&
          options.holdWsTicket !== true;

        if (transport === "relay") {
          yield* Relay.linkHost(box).run(state);
          yield* Client.registerRelay(box).run(state);
          const preloadOnEnable = waitConnected && options.http !== undefined;
          // Attach shell state before enabling so early HTTP preload runs against prepared.
          if (preloadOnEnable) yield* state.registry().setEnabled(box.environmentId, false);
          yield* mountShellScope(state, box, ctx);
          if (preloadOnEnable) yield* state.registry().setEnabled(box.environmentId, true);
          if (waitConnected) {
            yield* state.awaitState(box.environmentId, (s) => s.phase === "connected");
          }
          return;
        }

        if (transport === "platform-bearer") {
          yield* state.platform.setPlatformRegistrations([
            makePlatformRegistration(host, options.bearerToken ?? "token-v1"),
          ]);
        } else {
          yield* Client.registerBearer(box, {
            bearerToken: options.bearerToken ?? `${box.environmentId}-token`,
          }).run(state);
        }

        if (waitConnected) {
          yield* state.awaitState(box.environmentId, (s) => s.phase === "connected");
        }
        yield* mountShellScope(state, box, ctx);
      }),
    );
  },

  setHttp(box: HostRef, mode: HttpShellMode): StoryStep {
    return doStep(`configure HTTP shell response on ${box.environmentId}`, (state) =>
      installHttpMode(state, box, boxStore.require(state, box), mode),
    );
  },

  close(box: HostRef): StoryStep {
    return doStep(`close shell sync scope on ${box.environmentId}`, (state) =>
      closeShellScope(boxStore.require(state, box)),
    );
  },

  startFreshScope(
    box: HostRef,
    seed?: {
      readonly sequence: number;
      readonly origin?: (now: number) => Persistence.ShellCacheOrigin | undefined;
    },
  ): StoryStep {
    return doStep(`restart shell sync scope on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = boxStore.require(state, box);
        yield* closeShellScope(ctx);
        if (seed !== undefined) {
          const now = yield* Clock.currentTimeMillis;
          Shell.seedCache(state.storage, box, seed.sequence, seed.origin?.(now));
        }
        yield* mountShellScope(state, box, ctx);
      }),
    );
  },

  acceptSub(
    box: HostRef,
    options?: {
      readonly as?: string;
      readonly match?: Record<string, unknown>;
      readonly exact?: Record<string, unknown>;
      readonly without?: ReadonlyArray<string>;
      readonly sameSocketAs?: string;
      readonly differentRequestFrom?: string;
    },
  ): StoryStep {
    return doStep(
      `host ${box.environmentId} receives subscribeShell${options?.as ? ` (${options.as})` : ""}`,
      (state) =>
        Effect.gen(function* () {
          const ctx = boxStore.require(state, box);
          const sub = yield* requireStream(state, box).take();
          ctx.currentSub = sub;
          if (options?.as !== undefined) ctx.namedSubs.set(options.as, sub);
          if (options?.match !== undefined) expect(sub.input).toMatchObject(options.match);
          if (options?.exact !== undefined) expect(sub.input).toEqual(options.exact);
          for (const forbidden of options?.without ?? []) {
            expect(sub.input).not.toHaveProperty(forbidden);
          }
          if (options?.sameSocketAs !== undefined) {
            expect(sub.socket).toBe(requireSub(state, box, options.sameSocketAs).socket);
          }
          if (options?.differentRequestFrom !== undefined) {
            expect(sub.request.id).not.toBe(
              requireSub(state, box, options.differentRequestFrom).request.id,
            );
          }
        }),
    );
  },

  push(box: HostRef, ...items: ReadonlyArray<OrchestrationV2ShellStreamItemType>): StoryStep {
    return doStep(`host ${box.environmentId} pushes ${items.length} shell item(s)`, (state) => {
      requireSub(state, box).send(...items);
    });
  },

  pushBootstrap(
    box: HostRef,
    options: Partial<OrchestrationV2ShellBootstrap> & {
      readonly permissions?: ReadonlyArray<AuthEnvironmentScope>;
    } = {},
  ): StoryStep {
    const { permissions = [], ...overrides } = options;
    return doStep(`host ${box.environmentId} pushes its bootstrap`, (state) => {
      const host = state.host(box);
      requireSub(state, box).send({
        kind: "bootstrap",
        environmentId: host.descriptor.environmentId,
        serverVersion: host.descriptor.serverVersion,
        ...FAMILY_FLAGS,
        session: {
          authenticated: true,
          auth: host.serverConfig.auth,
          scopes: [],
          permissions,
          sessionMethod: "bearer-access-token",
        },
        serverTime: DateTime.formatIso(DateTime.makeUnsafe(NOW)),
        eventLogId: "log-1",
        headSequence: HTTP_SEQUENCE,
        ...overrides,
      });
    });
  },

  pushOn(
    box: HostRef,
    subName: string,
    ...items: ReadonlyArray<OrchestrationV2ShellStreamItemType>
  ): StoryStep {
    return doStep(`host ${box.environmentId} pushes on stale sub '${subName}'`, (state) => {
      requireSub(state, box, subName).send(...items);
    });
  },

  pushEnrichment(box: HostRef, sequence?: number): StoryStep {
    return doStep(`host ${box.environmentId} pushes repo-identity enrichment`, (state) =>
      Effect.gen(function* () {
        const snap = Option.getOrThrow(
          (yield* SubscriptionRef.get(requireShellState(state, box))).snapshot,
        );
        requireSub(state, box).send(makeEnrichment(snap, sequence));
      }),
    );
  },

  die(box: HostRef, message: string): StoryStep {
    return doStep(`host ${box.environmentId} fails shell stream (${message})`, (state) => {
      requireSub(state, box).die(message);
    });
  },

  holdConfig(box: HostRef): StoryStep {
    return doStep(`hold initialConfig on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        boxStore.require(state, box).configGate = gate;
        state.host(box).setDeferInitialConfig(gate);
      }),
    );
  },

  releaseConfig(
    box: HostRef,
    options?: { readonly awaitPhase?: "connected" | "blocked" },
  ): StoryStep {
    return doStep(`release initialConfig on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = boxStore.require(state, box);
        state.host(box).setDeferInitialConfig(null);
        if (ctx.configGate !== undefined) {
          yield* Deferred.succeed(ctx.configGate, undefined);
          ctx.configGate = undefined;
        }
        if (options?.awaitPhase !== undefined) {
          yield* state.awaitState(box.environmentId, (s) => s.phase === options.awaitPhase);
        }
      }),
    );
  },

  awaitHttpStarted(box: HostRef): StoryStep {
    return doStep(`await HTTP shell request started on ${box.environmentId}`, (state) =>
      awaitGateStarted(
        boxStore.require(state, box).httpGate,
        `HTTP shell on '${box.environmentId}'`,
      ),
    );
  },

  releaseHttp(box: HostRef): StoryStep {
    return doStep(`release gated HTTP shell response on ${box.environmentId}`, (state) =>
      releaseGate(boxStore.require(state, box).httpGate),
    );
  },

  awaitTicketStarted(box: HostRef): StoryStep {
    return doStep(`await WS ticket request started on ${box.environmentId}`, (state) =>
      awaitGateStarted(
        boxStore.require(state, box).ticketGate,
        `WS ticket on '${box.environmentId}'`,
      ),
    );
  },

  releaseTicket(box: HostRef): StoryStep {
    return doStep(`release WS ticket on ${box.environmentId}`, (state) =>
      releaseGate(boxStore.require(state, box).ticketGate).pipe(
        Effect.andThen(state.awaitState(box.environmentId, (s) => s.phase === "connected")),
        Effect.asVoid,
      ),
    );
  },

  reconnect(
    box: HostRef,
    options: { readonly minGeneration: number; readonly databaseMigration?: number },
  ): StoryStep {
    return doStep(`reconnect ${box.environmentId} (gen >= ${options.minGeneration})`, (state) =>
      Effect.gen(function* () {
        if (options.databaseMigration !== undefined) {
          setDatabaseMigration(state.host(box), options.databaseMigration);
        }
        yield* reconnectHost(state, box, { minGeneration: options.minGeneration });
      }),
    );
  },

  dropSocket(box: HostRef, options?: { readonly awaitPhase?: "backoff" | "cached" }): StoryStep {
    return doStep(`drop socket on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        yield* dropSocketsSafe(state.host(box), { code: 1012 });
        if (options?.awaitPhase === "backoff") {
          yield* state.awaitState(box.environmentId, (s) => s.phase === "backoff");
        } else if (options?.awaitPhase === "cached") {
          yield* awaitRef(requireShellState(state, box), (s) => s.status === "cached");
        }
      }),
    );
  },

  rotateCredential(box: HostRef, nextToken: string): StoryStep {
    return doStep(`rotate platform bearer token on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        yield* state.platform.setPlatformRegistrations([
          makePlatformRegistration(state.host(box), nextToken),
        ]);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect((yield* state.currentPrepared(box.environmentId))?.httpAuthorization).toEqual({
          _tag: "Bearer",
          token: nextToken,
        });
      }),
    );
  },

  refreshPreparedDescriptor(box: HostRef): StoryStep {
    return doStep(`refresh prepared descriptor object on ${box.environmentId}`, (state) =>
      state.registry().run(
        box.environmentId,
        Effect.gen(function* () {
          const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
          const current = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared));
          yield* SubscriptionRef.set(
            supervisor.prepared,
            Option.some({
              ...current,
              ...(current.descriptor === undefined
                ? {}
                : { descriptor: { ...current.descriptor } }),
            }),
          );
        }),
      ),
    );
  },

  remember(box: HostRef, key: string): StoryStep {
    return doStep(`remember snapshot '${key}' on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = boxStore.require(state, box);
        const current = yield* SubscriptionRef.get(requireShellState(state, box));
        ctx.savedSnapshots.set(key, Option.getOrThrow(current.snapshot));
        ctx.lastGeneration = current.generation;
        ctx.lastSaveCount = state.storage.counters.shellSaves;
      }),
    );
  },

  recordSaves(box: HostRef): StoryStep {
    return doStep(`record disk saves for ${box.environmentId}`, (state) => {
      const ctx = boxStore.require(state, box);
      ctx.savedDiskEntries.length = 0;
      const prev = state.storage.beforeSaveShell;
      state.storage.beforeSaveShell = (envId, snapshot, origin) =>
        Effect.gen(function* () {
          if (prev !== undefined) yield* prev(envId, snapshot, origin);
          if (envId === box.environmentId) {
            ctx.savedDiskEntries.push([snapshot.snapshotSequence, snapshot.projects[0]?.title]);
          }
        });
    });
  },

  watchStatuses(box: HostRef, options: { readonly untilCachedCount: number }): StoryStep {
    return doStep(`watch shell statuses on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        let cachedCount = 0;
        boxStore.require(state, box).statusWatch = yield* forkWatch(
          requireShellState(state, box),
          (changes) =>
            changes.pipe(
              Stream.map((s) => s.status),
              Stream.takeUntil(
                (status) => status === "cached" && ++cachedCount === options.untilCachedCount,
              ),
            ),
        );
      }),
    );
  },

  watchSequences(box: HostRef, options: { readonly untilSequence: number }): StoryStep {
    return doStep(`watch snapshot sequences on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        boxStore.require(state, box).sequenceWatch = yield* forkWatch(
          requireShellState(state, box),
          (changes) =>
            changes.pipe(
              Stream.drop(1),
              Stream.takeUntil((s) =>
                Option.exists(
                  s.snapshot,
                  (snap) => snap.snapshotSequence === options.untilSequence,
                ),
              ),
              Stream.map((s) => Option.getOrThrow(s.snapshot).snapshotSequence),
            ),
        );
      }),
    );
  },

  watchTimeline(box: HostRef, options?: { readonly untilLiveSequence?: number }): StoryStep {
    return doStep(`watch status/sequence timeline on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = boxStore.require(state, box);
        const ref = requireShellState(state, box);
        const toEntry = (s: EnvironmentShellState): TimelineEntry => ({
          status: s.status,
          sequence: Option.getOrUndefined(s.snapshot)?.snapshotSequence,
        });
        const untilLiveSequence = options?.untilLiveSequence;
        if (untilLiveSequence !== undefined) {
          const fiber = yield* forkWatch(ref, (changes) =>
            changes.pipe(
              Stream.map(toEntry),
              Stream.takeUntil(
                (entry) => entry.status === "live" && entry.sequence === untilLiveSequence,
              ),
            ),
          );
          ctx.timelineWatch = Fiber.join(fiber);
          return;
        }
        const entries: Array<TimelineEntry> = [];
        const fiber = yield* SubscriptionRef.changes(ref).pipe(
          Stream.runForEach((s) => Effect.sync(() => void entries.push(toEntry(s)))),
          Effect.forkScoped({ startImmediately: true }),
        );
        ctx.timelineWatch = Fiber.interrupt(fiber).pipe(Effect.as(entries));
      }),
    );
  },

  expectLive(
    box: HostRef,
    options: Omit<
      ShellStateExpectation,
      "await" | "recordGeneration" | "status" | "notStatus" | "hasError" | "errorMessage"
    > & { readonly sequence: number },
  ): StoryStep {
    return expectStep(`${box.environmentId} live at seq ${options.sequence}`, (state) =>
      assertShellState(state, box, {
        ...options,
        status: "live",
        await: true,
        recordGeneration: true,
      }),
    );
  },

  expectSnapshot(
    box: HostRef,
    options: Omit<ShellStateExpectation, "recordGeneration">,
  ): StoryStep {
    return expectStep(`${box.environmentId} snapshot state`, (state) =>
      assertShellState(state, box, options),
    );
  },

  expectCached(
    box: HostRef,
    options?: Pick<ShellStateExpectation, "hasError" | "sequence">,
  ): StoryStep {
    return expectStep(`${box.environmentId} cached`, (state) =>
      assertShellState(state, box, { ...options, status: "cached" }),
    );
  },

  expectError(box: HostRef, options?: { readonly message?: string }): StoryStep {
    return expectStep(`${box.environmentId} surfaces error`, (state) =>
      assertShellState(state, box, {
        await: true,
        hasError: true,
        ...(options?.message === undefined ? {} : { errorMessage: options.message }),
      }),
    );
  },

  expectNoSnapshot(box: HostRef, options?: { readonly notCached?: boolean }): StoryStep {
    return expectStep(`${box.environmentId} has no snapshot`, (state) =>
      Effect.gen(function* () {
        const current = yield* SubscriptionRef.get(requireShellState(state, box));
        expect(current.snapshot).toEqual(Option.none());
        if (options?.notCached === true) {
          expect(state.storage.shellCache.has(box.environmentId)).toBe(false);
        }
      }),
    );
  },

  expectCounts(
    box: HostRef,
    options: {
      readonly http?: number;
      readonly subs?: number;
      readonly httpCompleted?: number;
      readonly minAbortedHttp?: number;
    },
  ): StoryStep {
    return expectStep(`${box.environmentId} transport counts`, (state) => {
      const ctx = boxStore.require(state, box);
      if (options.http !== undefined) expect(ctx.httpQueries).toHaveLength(options.http);
      if (options.subs !== undefined) expect(ctx.stream?.all.length ?? 0).toBe(options.subs);
      if (options.httpCompleted !== undefined) {
        expect(ctx.httpCompletedCount).toBe(options.httpCompleted);
      }
      if (options.minAbortedHttp !== undefined) {
        expect(state.host(box).endpointBehavior().abortedHttpCount).toBeGreaterThanOrEqual(
          options.minAbortedHttp,
        );
      }
    });
  },

  expectHttpQueries(box: HostRef, expected: ReadonlyArray<RecordedHttpShellQuery>): StoryStep {
    return expectStep(`${box.environmentId} HTTP queries`, (state) => {
      expect(boxStore.require(state, box).httpQueries).toEqual(expected);
    });
  },

  expectDiskCache(
    box: HostRef,
    options: {
      readonly sequence?: number;
      readonly origin?: Partial<Persistence.ShellCacheOrigin>;
      readonly projectTitle?: string;
      readonly threadPullRequests?: ReadonlyArray<ThreadPullRequestLink>;
    },
  ): StoryStep {
    return expectStep(`${box.environmentId} disk cache`, (state) => {
      const cached = state.storage.shellCache.get(box.environmentId);
      if (options.sequence !== undefined || options.origin !== undefined) {
        expect(cached).toMatchObject({
          ...(options.sequence === undefined ? {} : { snapshotSequence: options.sequence }),
          ...(options.origin === undefined ? {} : { origin: options.origin }),
        });
      }
      if (options.projectTitle !== undefined) {
        expect(cached?.projects[0]?.title).toBe(options.projectTitle);
      }
      if (options.threadPullRequests !== undefined) {
        expect(cached?.threads[0]?.pullRequests).toEqual(options.threadPullRequests);
      }
    });
  },

  expectState(
    box: HostRef,
    label: string,
    check: (
      current: EnvironmentShellState,
      helpers: {
        readonly remembered: (key: string) => OrchestrationV2ShellSnapshot;
        readonly lastSaveCount: number;
        readonly storage: InMemoryStorage;
      },
    ) => void,
  ): StoryStep {
    return expectStep(`${box.environmentId}: ${label}`, (state) =>
      Effect.gen(function* () {
        const ctx = boxStore.require(state, box);
        const current = yield* SubscriptionRef.get(requireShellState(state, box));
        check(current, {
          remembered: (key) => {
            const found = ctx.savedSnapshots.get(key);
            if (found === undefined) throw new Error(`No remembered snapshot '${key}'`);
            return found;
          },
          lastSaveCount: ctx.lastSaveCount,
          storage: state.storage,
        });
      }),
    );
  },

  expectSaves(
    box: HostRef,
    expected: ReadonlyArray<readonly [number, string | undefined]>,
  ): StoryStep {
    return expectStep(`${box.environmentId} disk saves`, (state) => {
      expect(boxStore.require(state, box).savedDiskEntries).toEqual(expected);
    });
  },

  expectWatchedStatuses(
    box: HostRef,
    expected: ReadonlyArray<EnvironmentShellState["status"]>,
  ): StoryStep {
    return expectStep(`${box.environmentId} status transitions`, (state) =>
      Fiber.join(boxStore.require(state, box).statusWatch!).pipe(
        Effect.map((observed) => expect(Array.from(observed)).toEqual(expected)),
      ),
    );
  },

  expectWatchedSequences(box: HostRef, expected: ReadonlyArray<number>): StoryStep {
    return expectStep(`${box.environmentId} batched sequence updates`, (state) =>
      Fiber.join(boxStore.require(state, box).sequenceWatch!).pipe(
        Effect.map((observed) => expect(Array.from(observed)).toEqual(expected)),
      ),
    );
  },

  expectTimeline(
    box: HostRef,
    label: string,
    check: (entries: ReadonlyArray<TimelineEntry>) => void,
  ): StoryStep {
    return expectStep(`${box.environmentId}: ${label}`, (state) =>
      boxStore.require(state, box).timelineWatch!.pipe(Effect.map(check)),
    );
  },
};
