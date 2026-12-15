import {
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ShellHttpSnapshot,
  OrchestrationV2ShellStreamItem,
  ServerConfig,
  ThreadId,
  WS_METHODS,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem as OrchestrationV2ShellStreamItemType,
  type OrchestrationV2ThreadShell,
  type ServerConfig as ServerConfigType,
} from "@t3tools/contracts";
import { expect } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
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
import { type EnvironmentShellState, makeEnvironmentShellState } from "../../src/state/shell.ts";
import { v2ShellSnapshot, v2ThreadShell } from "../../src/state/orchestrationV2TestFixtures.ts";
import { FakeWebSocket, type FakeHostOptions, type FakeRpcRequestFrame } from "../FakeHost.ts";
import type { InMemoryStorage } from "../FakePlatform.ts";
import { Client, Host, Relay, doStep, expectStep } from "./Actors.ts";
import { awaitRef, type ClientStoryState, type HostRef, type StoryStep } from "./Runner.ts";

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

const RECENT_ORIGIN: Persistence.ShellCacheOrigin = {
  ...CURRENT_ORIGIN,
  snapshotAt: NOW - HOUR,
};

const FAMILY_FLAGS = {
  omitIdleSubagents: true,
  omitOlderSettled: true,
} as const;

const FAMILY_ORIGIN: Persistence.ShellCacheOrigin = {
  ...RECENT_ORIGIN,
  ...FAMILY_FLAGS,
};

const FAMILY_CAPABILITIES = {
  repositoryIdentity: true,
  shellThreadFamilies: true,
  shellOlderSettled: true,
} as const;

const SHELL_WIRE_FLAGS = {
  compactShell: true,
  compactIds: true,
  acceptShellDeltas: true,
} as const;

const encodeHttpShellSnapshot = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2ShellHttpSnapshot),
);
const encodeShellStreamItem = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ShellStreamItem));
const encodeServerConfig = Schema.encodeSync(ServerConfig);

interface RecordedShellSub {
  readonly socket: FakeWebSocket;
  readonly request: FakeRpcRequestFrame;
  readonly input: Record<string, unknown>;
  readonly interrupted: Deferred.Deferred<void>;
  readonly send: (...items: ReadonlyArray<OrchestrationV2ShellStreamItemType>) => void;
  readonly die: (message: string) => void;
  readonly endClean: () => void;
}

interface RecordedHttpShellQuery {
  readonly omitIdleSubagents: boolean;
  readonly omitOlderSettled: boolean;
  readonly resumeFrom: number | undefined;
}

type HttpShellMode =
  | "none"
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
  readonly waitConnected?: boolean;
  readonly onSub?: (sub: RecordedShellSub, index: number) => void;
}

interface TimelineEntry {
  readonly status: EnvironmentShellState["status"];
  readonly sequence: number | undefined;
}

interface ShellBoxContext {
  readonly subs: Queue.Queue<RecordedShellSub>;
  readonly allSubs: Array<RecordedShellSub>;
  readonly namedSubs: Map<string, RecordedShellSub>;
  readonly httpQueries: Array<RecordedHttpShellQuery>;
  readonly savedSnapshots: Map<string, OrchestrationV2ShellSnapshot>;
  readonly savedDiskEntries: Array<readonly [number, string | undefined]>;
  currentSub: RecordedShellSub | undefined;
  shellState: SubscriptionRef.SubscriptionRef<EnvironmentShellState> | undefined;
  shellScope: Scope.Closeable | undefined;
  configGate: Deferred.Deferred<void> | undefined;
  httpStarted: Deferred.Deferred<void> | undefined;
  httpGate: Deferred.Deferred<void> | undefined;
  httpCompletedCount: number;
  ticketStarted: Deferred.Deferred<void> | undefined;
  ticketGate: Deferred.Deferred<void> | undefined;
  lastGeneration: number;
  lastSaveCount: number;
  statusWatchFiber: Fiber.Fiber<ReadonlyArray<EnvironmentShellState["status"]>, never> | undefined;
  sequenceWatchFiber: Fiber.Fiber<ReadonlyArray<number>, never> | undefined;
  timelineWatchFiber: Fiber.Fiber<ReadonlyArray<TimelineEntry>, never> | undefined;
  timelineOpenFiber: Fiber.Fiber<void, never> | undefined;
  timelineOpenEntries: Array<TimelineEntry>;
}

const storyShellContexts = new WeakMap<ClientStoryState, Map<EnvironmentId, ShellBoxContext>>();

const getBoxMap = (state: ClientStoryState): Map<EnvironmentId, ShellBoxContext> => {
  let map = storyShellContexts.get(state);
  if (map === undefined) {
    map = new Map();
    storyShellContexts.set(state, map);
  }
  return map;
};

const getOrCreateBox = Effect.fn("ShellStory.getOrCreateBox")(function* (
  state: ClientStoryState,
  box: HostRef,
) {
  const map = getBoxMap(state);
  let ctx = map.get(box.environmentId);
  if (ctx === undefined) {
    ctx = {
      subs: yield* Queue.unbounded<RecordedShellSub>(),
      allSubs: [],
      namedSubs: new Map(),
      httpQueries: [],
      savedSnapshots: new Map(),
      savedDiskEntries: [],
      currentSub: undefined,
      shellState: undefined,
      shellScope: undefined,
      configGate: undefined,
      httpStarted: undefined,
      httpGate: undefined,
      httpCompletedCount: 0,
      ticketStarted: undefined,
      ticketGate: undefined,
      lastGeneration: 0,
      lastSaveCount: 0,
      statusWatchFiber: undefined,
      sequenceWatchFiber: undefined,
      timelineWatchFiber: undefined,
      timelineOpenFiber: undefined,
      timelineOpenEntries: [],
    };
    map.set(box.environmentId, ctx);
  }
  return ctx;
});

const requireBox = (state: ClientStoryState, box: HostRef): ShellBoxContext => {
  const ctx = getBoxMap(state).get(box.environmentId);
  if (ctx === undefined) {
    throw new Error(`Shell box '${box.environmentId}' has not been opened in this story yet`);
  }
  return ctx;
};

const requireShellState = (state: ClientStoryState, box: HostRef) => {
  const ctx = requireBox(state, box);
  if (ctx.shellState === undefined) {
    throw new Error(`Shell state for '${box.environmentId}' is not running`);
  }
  return ctx.shellState;
};

const requireSub = (state: ClientStoryState, box: HostRef, name?: string): RecordedShellSub => {
  const ctx = requireBox(state, box);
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

const makePlatformRegistration = (
  hostRef: HostRef,
  token: string,
  httpBaseUrl: string,
  wsBaseUrl: string,
) => {
  const connectionId = `bearer:${hostRef.environmentId}`;
  return new BearerConnectionRegistration({
    target: new BearerConnectionTarget({
      environmentId: hostRef.environmentId,
      label: hostRef.options.label ?? hostRef.environmentId,
      connectionId,
    }),
    profile: new BearerConnectionProfile({
      connectionId,
      environmentId: hostRef.environmentId,
      label: hostRef.options.label ?? hostRef.environmentId,
      httpBaseUrl,
      wsBaseUrl,
    }),
    credential: new BearerConnectionCredential({ token }),
  });
};

const installHttpMode = Effect.fn("ShellStory.installHttpMode")(function* (
  state: ClientStoryState,
  box: HostRef,
  ctx: ShellBoxContext,
  mode: HttpShellMode,
) {
  const host = state.host(box);
  if (mode === "none") {
    host.setHttpHandler("/api/orchestration/shell", undefined);
    return;
  }
  if (typeof mode === "object" && mode.gate === true) {
    ctx.httpStarted = yield* Deferred.make<void>();
    ctx.httpGate = yield* Deferred.make<void>();
  } else {
    ctx.httpStarted = undefined;
    ctx.httpGate = undefined;
  }
  host.setHttpHandler("/api/orchestration/shell", ({ url }) =>
    Effect.gen(function* () {
      const query = parseHttpShellQuery(url);
      ctx.httpQueries.push(query);
      const count = ctx.httpQueries.length;

      if (mode === "resumable") {
        ctx.httpCompletedCount += 1;
        return Response.json({ resumable: true });
      }
      if (mode === "snapshot") {
        ctx.httpCompletedCount += 1;
        return httpShellJson(
          { ...v2ShellSnapshot, snapshotSequence: HTTP_SEQUENCE },
          `identities-${count}`,
        );
      }
      if (mode === "incrementing") {
        ctx.httpCompletedCount += 1;
        return httpShellJson(
          { ...v2ShellSnapshot, snapshotSequence: HTTP_SEQUENCE + count - 1 },
          `identities-${count}`,
        );
      }

      if (mode.resumableOnResumeFrom === true && query.resumeFrom !== undefined) {
        ctx.httpCompletedCount += 1;
        return Response.json({ resumable: true });
      }
      if (ctx.httpStarted !== undefined) {
        yield* Deferred.succeed(ctx.httpStarted, undefined);
      }
      if (ctx.httpGate !== undefined) {
        yield* Deferred.await(ctx.httpGate);
      }
      ctx.httpCompletedCount += 1;
      if (mode.status !== undefined) {
        return new Response("unavailable", { status: mode.status });
      }
      const snap = mode.snapshot ?? { ...v2ShellSnapshot, snapshotSequence: HTTP_SEQUENCE };
      return httpShellJson(snap, mode.projectIdentities ?? `identities-${count}`);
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

  enrichment(
    snapshot: OrchestrationV2ShellSnapshot,
    snapshotSequence = snapshot.snapshotSequence,
  ): OrchestrationV2ShellStreamItemType {
    return {
      kind: "snapshot",
      snapshot: {
        ...snapshot,
        snapshotSequence,
        projects: snapshot.projects.map((project) => ({ ...project })),
        threads: [],
        archivedThreads: [],
      },
      resolvedRepositoryIdentityRoots: snapshot.projects.map((project) => project.workspaceRoot),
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

  threadRemoved(sequence: number, threadId: string | ThreadId): OrchestrationV2ShellStreamItemType {
    return {
      kind: "thread.removed",
      sequence,
      location: "active",
      threadId: typeof threadId === "string" ? ThreadId.make(threadId) : threadId,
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
        const ctx = yield* getOrCreateBox(state, box);

        if (options.databaseMigration !== undefined) {
          host.serverConfig = {
            ...host.serverConfig,
            environment: { ...host.descriptor, databaseMigration: options.databaseMigration },
          };
        }

        if (options.wrongEnvId !== undefined) {
          const configGate = yield* Deferred.make<void>();
          ctx.configGate = configGate;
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
        } else if (options.holdConfig === true) {
          const configGate = yield* Deferred.make<void>();
          ctx.configGate = configGate;
          host.setDeferInitialConfig(configGate);
        }

        if (options.holdWsTicket === true) {
          const ticketStarted = yield* Deferred.make<void>();
          const ticketGate = yield* Deferred.make<void>();
          ctx.ticketStarted = ticketStarted;
          ctx.ticketGate = ticketGate;
          host.setHttpHandler("/api/auth/websocket-ticket/rpc", () =>
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              yield* Deferred.succeed(ticketStarted, undefined);
              yield* Deferred.await(ticketGate);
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

        host.setRpcHandler(
          ORCHESTRATION_V2_WS_METHODS.subscribeShell,
          ({ socket, request, interrupted }) =>
            Effect.gen(function* () {
              const sub: RecordedShellSub = {
                socket,
                request,
                input: (request.payload ?? {}) as Record<string, unknown>,
                interrupted,
                send: (...items) => {
                  socket.sendChunk(
                    request.id,
                    items.map((item) => encodeShellStreamItem(item)),
                  );
                },
                die: (message) => socket.sendExitDie(request.id, new Error(message)),
                endClean: () => socket.sendExitSuccess(request.id, null),
              };
              const index = ctx.allSubs.length;
              ctx.allSubs.push(sub);
              yield* Queue.offer(ctx.subs, sub);
              options.onSub?.(sub, index);
              yield* Deferred.await(interrupted);
            }),
        );

        const waitConnected =
          options.waitConnected ??
          (options.holdConfig !== true &&
            options.wrongEnvId === undefined &&
            options.holdWsTicket !== true);

        const startScopedShell = Effect.gen(function* () {
          const scope = yield* Scope.make();
          ctx.shellScope = scope;
          yield* Effect.addFinalizer(() =>
            Effect.suspend(() =>
              ctx.shellScope === scope
                ? Scope.close(scope, Exit.void).pipe(
                    Effect.andThen(
                      Effect.sync(() => {
                        ctx.shellScope = undefined;
                      }),
                    ),
                  )
                : Effect.void,
            ),
          );
          ctx.shellState = yield* state
            .registry()
            .run(box.environmentId, makeEnvironmentShellState())
            .pipe(Effect.provide(state.runtimeContext()), Scope.provide(scope));
        });

        if (transport === "relay") {
          yield* Relay.linkHost(box).run(state);
          yield* Client.registerRelay(box).run(state);
          if (waitConnected && options.http !== undefined && options.http !== "none") {
            // Attach shell state before enabling so early HTTP preload runs against prepared.
            yield* state.registry().setEnabled(box.environmentId, false);
            yield* startScopedShell;
            yield* state.registry().setEnabled(box.environmentId, true);
            yield* state.awaitState(box.environmentId, (s) => s.phase === "connected");
          } else {
            yield* startScopedShell;
            if (waitConnected) {
              yield* state.awaitState(box.environmentId, (s) => s.phase === "connected");
            }
          }
          return;
        }

        if (transport === "platform-bearer") {
          yield* state.platform.setPlatformRegistrations([
            makePlatformRegistration(
              box,
              options.bearerToken ?? "token-v1",
              host.httpBaseUrl,
              host.wsBaseUrl,
            ),
          ]);
          if (waitConnected) {
            yield* state.awaitState(box.environmentId, (s) => s.phase === "connected");
          }
          yield* startScopedShell;
          return;
        }

        yield* Client.registerBearer(box, {
          bearerToken: options.bearerToken ?? `${box.environmentId}-token`,
        }).run(state);
        if (waitConnected) {
          yield* state.awaitState(box.environmentId, (s) => s.phase === "connected");
        }
        yield* startScopedShell;
      }),
    );
  },

  setHttp(box: HostRef, mode: HttpShellMode): StoryStep {
    return doStep(`configure HTTP shell response on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        yield* installHttpMode(state, box, ctx, mode);
      }),
    );
  },

  close(box: HostRef): StoryStep {
    return doStep(`close shell sync scope on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        if (ctx.shellScope !== undefined) {
          const scope = ctx.shellScope;
          ctx.shellScope = undefined;
          yield* Scope.close(scope, Exit.void);
        }
      }),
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
        const ctx = requireBox(state, box);
        if (ctx.shellScope !== undefined) {
          const oldScope = ctx.shellScope;
          ctx.shellScope = undefined;
          yield* Scope.close(oldScope, Exit.void);
        }
        if (seed !== undefined) {
          const now = yield* Clock.currentTimeMillis;
          Shell.seedCache(state.storage, box, seed.sequence, seed.origin?.(now));
        }
        const scope = yield* Scope.make();
        ctx.shellScope = scope;
        yield* Effect.addFinalizer(() =>
          Effect.suspend(() =>
            ctx.shellScope === scope ? Scope.close(scope, Exit.void) : Effect.void,
          ),
        );
        ctx.shellState = yield* state
          .registry()
          .run(box.environmentId, makeEnvironmentShellState())
          .pipe(Effect.provide(state.runtimeContext()), Scope.provide(scope));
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
          const ctx = requireBox(state, box);
          const sub = yield* Queue.take(ctx.subs);
          ctx.currentSub = sub;
          if (options?.as !== undefined) {
            ctx.namedSubs.set(options.as, sub);
          }
          if (options?.match !== undefined) {
            expect(sub.input).toMatchObject(options.match);
          }
          if (options?.exact !== undefined) {
            expect(sub.input).toEqual(options.exact);
          }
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
        requireSub(state, box).send(Shell.enrichment(snap, sequence));
      }),
    );
  },

  die(box: HostRef, message: string): StoryStep {
    return doStep(`host ${box.environmentId} fails shell stream (${message})`, (state) => {
      requireSub(state, box).die(message);
    });
  },

  endClean(box: HostRef): StoryStep {
    return doStep(`host ${box.environmentId} ends shell stream cleanly`, (state) => {
      requireSub(state, box).endClean();
    });
  },

  holdConfig(box: HostRef): StoryStep {
    return doStep(`hold initialConfig on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        const gate = yield* Deferred.make<void>();
        ctx.configGate = gate;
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
        const ctx = requireBox(state, box);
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
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        if (ctx.httpStarted === undefined) {
          throw new Error(`HTTP shell on '${box.environmentId}' is not gated`);
        }
        yield* Deferred.await(ctx.httpStarted);
      }),
    );
  },

  releaseHttp(box: HostRef): StoryStep {
    return doStep(`release gated HTTP shell response on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        if (ctx.httpGate !== undefined) {
          yield* Deferred.succeed(ctx.httpGate, undefined);
        }
      }),
    );
  },

  awaitTicketStarted(box: HostRef): StoryStep {
    return doStep(`await WS ticket request started on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        if (ctx.ticketStarted === undefined) {
          throw new Error(`WS ticket on '${box.environmentId}' is not gated`);
        }
        yield* Deferred.await(ctx.ticketStarted);
      }),
    );
  },

  releaseTicket(box: HostRef): StoryStep {
    return doStep(`release WS ticket on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        if (ctx.ticketGate !== undefined) {
          yield* Deferred.succeed(ctx.ticketGate, undefined);
        }
        yield* state.awaitState(box.environmentId, (s) => s.phase === "connected");
      }),
    );
  },

  reconnect(
    box: HostRef,
    options: { readonly minGeneration: number; readonly databaseMigration?: number },
  ): StoryStep {
    return doStep(`reconnect ${box.environmentId} (gen >= ${options.minGeneration})`, (state) =>
      Effect.gen(function* () {
        const host = state.host(box);
        if (options.databaseMigration !== undefined) {
          host.serverConfig = {
            ...host.serverConfig,
            environment: { ...host.descriptor, databaseMigration: options.databaseMigration },
          };
        }
        host.dropSockets({ code: 1012 });
        yield* state.awaitState(box.environmentId, (s) => s.phase === "backoff");
        yield* state.registry().retryNow(box.environmentId);
        yield* state.awaitState(
          box.environmentId,
          (s) => s.phase === "connected" && s.generation >= options.minGeneration,
        );
      }),
    );
  },

  dropSocket(box: HostRef, options?: { readonly awaitPhase?: "backoff" | "cached" }): StoryStep {
    return doStep(`drop socket on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const host = state.host(box);
        const latest = host.sockets.at(-1);
        if (latest !== undefined) {
          while (latest.readyState === FakeWebSocket.CONNECTING) {
            yield* Effect.yieldNow;
          }
        }
        host.dropSockets({ code: 1012 });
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
        const host = state.host(box);
        yield* state.platform.setPlatformRegistrations([
          makePlatformRegistration(box, nextToken, host.httpBaseUrl, host.wsBaseUrl),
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
        const ctx = requireBox(state, box);
        const current = yield* SubscriptionRef.get(requireShellState(state, box));
        ctx.savedSnapshots.set(key, Option.getOrThrow(current.snapshot));
        ctx.lastGeneration = current.generation;
        ctx.lastSaveCount = state.storage.counters.shellSaves;
      }),
    );
  },

  recordSaves(box: HostRef): StoryStep {
    return doStep(`record disk saves for ${box.environmentId}`, (state) => {
      const ctx = requireBox(state, box);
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
        const ctx = requireBox(state, box);
        let cachedCount = 0;
        ctx.statusWatchFiber = yield* SubscriptionRef.changes(requireShellState(state, box)).pipe(
          Stream.map((s) => s.status),
          Stream.takeUntil(
            (status) => status === "cached" && ++cachedCount === options.untilCachedCount,
          ),
          Stream.runCollect,
          Effect.forkScoped({ startImmediately: true }),
        );
      }),
    );
  },

  watchSequences(box: HostRef, options: { readonly untilSequence: number }): StoryStep {
    return doStep(`watch snapshot sequences on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        ctx.sequenceWatchFiber = yield* SubscriptionRef.changes(requireShellState(state, box)).pipe(
          Stream.drop(1),
          Stream.takeUntil((s) =>
            Option.exists(s.snapshot, (snap) => snap.snapshotSequence === options.untilSequence),
          ),
          Stream.map((s) => Option.getOrThrow(s.snapshot).snapshotSequence),
          Stream.runCollect,
          Effect.forkScoped({ startImmediately: true }),
        );
      }),
    );
  },

  watchTimeline(box: HostRef, options?: { readonly untilLiveSequence?: number }): StoryStep {
    return doStep(`watch status/sequence timeline on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        const untilLiveSequence = options?.untilLiveSequence;
        if (untilLiveSequence !== undefined) {
          ctx.timelineOpenFiber = undefined;
          ctx.timelineWatchFiber = yield* SubscriptionRef.changes(
            requireShellState(state, box),
          ).pipe(
            Stream.map((s) => ({
              status: s.status,
              sequence: Option.getOrUndefined(s.snapshot)?.snapshotSequence,
            })),
            Stream.takeUntil(
              (entry) => entry.status === "live" && entry.sequence === untilLiveSequence,
            ),
            Stream.runCollect,
            Effect.forkScoped({ startImmediately: true }),
          );
          return;
        }
        ctx.timelineWatchFiber = undefined;
        ctx.timelineOpenEntries = [];
        ctx.timelineOpenFiber = yield* SubscriptionRef.changes(requireShellState(state, box)).pipe(
          Stream.runForEach((s) =>
            Effect.sync(() => {
              ctx.timelineOpenEntries.push({
                status: s.status,
                sequence: Option.getOrUndefined(s.snapshot)?.snapshotSequence,
              });
            }),
          ),
          Effect.forkScoped({ startImmediately: true }),
        );
      }),
    );
  },

  expectLive(
    box: HostRef,
    options: {
      readonly sequence: number;
      readonly threadTitle?: string;
      readonly threadStatus?: OrchestrationV2ThreadShell["status"];
      readonly generationBumped?: boolean;
      readonly generationUnchanged?: boolean;
      readonly removedAt?: ReadonlyArray<readonly [string, number]>;
      readonly noError?: boolean;
    },
  ): StoryStep {
    return expectStep(`${box.environmentId} live at seq ${options.sequence}`, (state) =>
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        const live = yield* awaitRef(
          requireShellState(state, box),
          (s) =>
            s.status === "live" &&
            Option.exists(s.snapshot, (snap) => snap.snapshotSequence === options.sequence),
        );
        if (options.generationBumped === true) {
          expect(live.generation).toBeGreaterThan(ctx.lastGeneration);
        }
        if (options.generationUnchanged === true) {
          expect(live.generation).toBe(ctx.lastGeneration);
        }
        if (options.removedAt !== undefined) {
          expect([...live.removedAt]).toEqual(
            options.removedAt.map(([id, seq]) => [ThreadId.make(id), seq]),
          );
        }
        if (options.noError === true) {
          expect(live.error).toEqual(Option.none());
        }
        const snap = Option.getOrThrow(live.snapshot);
        if (options.threadTitle !== undefined) {
          expect(snap.threads[0]?.title).toBe(options.threadTitle);
        }
        if (options.threadStatus !== undefined) {
          expect(snap.threads[0]?.status).toBe(options.threadStatus);
        }
        ctx.lastGeneration = live.generation;
      }),
    );
  },

  expectState(
    box: HostRef,
    label: string,
    check: (
      current: EnvironmentShellState,
      helpers: {
        readonly remembered: (key: string) => OrchestrationV2ShellSnapshot;
        readonly lastGeneration: number;
        readonly lastSaveCount: number;
        readonly httpQueries: ReadonlyArray<RecordedHttpShellQuery>;
        readonly httpCompletedCount: number;
        readonly abortedHttpCount: number;
        readonly subCount: number;
        readonly storage: InMemoryStorage;
      },
    ) => void,
    options?: { readonly awaitPredicate?: (s: EnvironmentShellState) => boolean },
  ): StoryStep {
    return expectStep(`${box.environmentId}: ${label}`, (state) =>
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        const ref = requireShellState(state, box);
        const current =
          options?.awaitPredicate === undefined
            ? yield* SubscriptionRef.get(ref)
            : yield* awaitRef(ref, options.awaitPredicate);
        check(current, {
          remembered: (key) => {
            const found = ctx.savedSnapshots.get(key);
            if (found === undefined) throw new Error(`No remembered snapshot '${key}'`);
            return found;
          },
          lastGeneration: ctx.lastGeneration,
          lastSaveCount: ctx.lastSaveCount,
          httpQueries: ctx.httpQueries,
          httpCompletedCount: ctx.httpCompletedCount,
          abortedHttpCount: state.host(box).endpointBehavior().abortedHttpCount,
          subCount: ctx.allSubs.length,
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
      expect(requireBox(state, box).savedDiskEntries).toEqual(expected);
    });
  },

  expectWatchedStatuses(
    box: HostRef,
    expected: ReadonlyArray<EnvironmentShellState["status"]>,
  ): StoryStep {
    return expectStep(`${box.environmentId} status transitions`, (state) =>
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        const observed = Array.from(yield* Fiber.join(ctx.statusWatchFiber!));
        expect(observed).toEqual(expected);
      }),
    );
  },

  expectWatchedSequences(box: HostRef, expected: ReadonlyArray<number>): StoryStep {
    return expectStep(`${box.environmentId} batched sequence updates`, (state) =>
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        const observed = Array.from(yield* Fiber.join(ctx.sequenceWatchFiber!));
        expect(observed).toEqual(expected);
      }),
    );
  },

  expectTimeline(
    box: HostRef,
    label: string,
    check: (entries: ReadonlyArray<TimelineEntry>) => void,
  ): StoryStep {
    return expectStep(`${box.environmentId}: ${label}`, (state) =>
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        if (ctx.timelineOpenFiber !== undefined) {
          const fiber = ctx.timelineOpenFiber;
          ctx.timelineOpenFiber = undefined;
          yield* Fiber.interrupt(fiber);
          check(ctx.timelineOpenEntries);
          return;
        }
        const entries = Array.from(yield* Fiber.join(ctx.timelineWatchFiber!));
        check(entries);
      }),
    );
  },
};
