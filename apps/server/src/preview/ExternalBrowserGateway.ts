import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import {
  AuthBrowserHostServeScope,
  EXTERNAL_BROWSER_PROTOCOL_VERSION,
  EXTERNAL_BROWSER_SHARED_HANDOVER_THREAD_ID,
  EXTERNAL_BROWSER_WS_ROUTE,
  ExternalBrowserError,
  ExternalBrowserSyncedTab,
  ExternalBrowserSyncedThread,
  ExternalBrowserThreadBinding,
  ExternalBrowserWsClientMessage,
  ExternalBrowserWsServerMessage,
  type ExternalBrowserBindThreadInput,
  type ExternalBrowserControlInput,
  type ExternalBrowserEvent,
  type ExternalBrowserHostSummary,
  type ExternalBrowserOriginApproval,
  type ExternalBrowserResolveOriginApprovalInput,
  type ExternalBrowserSetScreencastInput,
  type ExternalBrowserStateSnapshot,
  type ExternalBrowserTabSummary,
  type ExternalBrowserWsServerMessage as ExternalBrowserWsServerMessageType,
  type PreviewAutomationConnectionId,
  type PreviewAutomationStreamEvent,
  type ThreadId,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Socket from "effect/socket/Socket";

import { authenticateMediaRequest, failEnvironmentInternal } from "../auth/http.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { requestUrl } from "../requestUrl.ts";
import { forkParked } from "../serverActivation.ts";
import * as SurfaceMediaHub from "../surface/SurfaceMediaHub.ts";
import * as SurfacePolicy from "../surface/SurfacePolicy.ts";

const MAX_INBOUND_FRAME_BYTES = 6 * 1024 * 1024;
const MAX_SOCKET_BUFFER_BYTES = 8 * 1024 * 1024;
const HELLO_TIMEOUT = "10 seconds";
const HEARTBEAT_INTERVAL = "10 seconds";
const HEARTBEAT_STALE_MS = 22_000;
// The extension stops a screencast whose lease lapses, so a dead server cannot leave it capturing.
const SCREENCAST_LEASE_MS = 30_000;
const SCREENCAST_RENEW_INTERVAL = "10 seconds";
// Lets the 4401 close frame flush before the transport goes, so the extension sees the code.
const REVOKED_CLOSE_GRACE = "150 millis";
const BINDINGS_FILE = "external-browser-bindings.json";
const SYNC_FILE = "external-browser-sync.json";
const textDecoder = new TextDecoder();

const decodeClientMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(ExternalBrowserWsClientMessage),
);
const encodeServerMessage = Schema.encodeSync(
  Schema.fromJsonString(ExternalBrowserWsServerMessage),
);

const PersistedBindings = Schema.Struct({
  version: Schema.Literal(1),
  bindings: Schema.Array(ExternalBrowserThreadBinding),
});
const decodePersistedBindings = Schema.decodeUnknownOption(
  Schema.fromJsonString(PersistedBindings),
);
const encodePersistedBindings = Schema.encodeSync(Schema.fromJsonString(PersistedBindings));

const PersistedSyncState = Schema.Struct({
  version: Schema.Literal(1),
  threads: Schema.Array(ExternalBrowserSyncedThread),
  updatedAt: Schema.String,
});
const decodePersistedSyncState = Schema.decodeUnknownOption(
  Schema.fromJsonString(PersistedSyncState),
);
const encodePersistedSyncState = Schema.encodeSync(Schema.fromJsonString(PersistedSyncState));

const toSyncedTabs = (
  tabs: ReadonlyArray<ExternalBrowserTabSummary>,
): ReadonlyArray<ExternalBrowserSyncedTab> =>
  tabs.flatMap((tab) => {
    if (!tab.url) return [];
    try {
      const parsed = new URL(tab.url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return [];
    } catch {
      return [];
    }
    return [
      {
        url: tab.url,
        title: tab.title,
        origin: tab.origin,
        active: tab.active,
        ...(tab.scrollX === undefined ? {} : { scrollX: tab.scrollX }),
        ...(tab.scrollY === undefined ? {} : { scrollY: tab.scrollY }),
      },
    ];
  });

const sameSyncedTabs = (
  left: ReadonlyArray<ExternalBrowserSyncedTab>,
  right: ReadonlyArray<ExternalBrowserSyncedTab>,
): boolean => {
  if (left.length !== right.length) return false;
  return left.every(
    (tab, idx) =>
      tab.url === right[idx]?.url &&
      tab.title === right[idx]?.title &&
      tab.active === right[idx]?.active &&
      tab.scrollX === right[idx]?.scrollX &&
      tab.scrollY === right[idx]?.scrollY,
  );
};

interface ConnectedHost {
  readonly clientId: string;
  readonly connectionId: PreviewAutomationConnectionId;
  readonly sessionId: string;
  readonly label: string;
  readonly browserName: string;
  readonly os: string;
  readonly loopbackShared: boolean;
  readonly incognito: boolean;
  readonly paused: boolean;
  readonly connectedAt: string;
  readonly supportedOperations: ReadonlyArray<
    ExternalBrowserHostSummary["supportedOperations"][number]
  >;
  readonly tabs: ReadonlyArray<ExternalBrowserTabSummary>;
  readonly pendingApprovals: ReadonlyArray<ExternalBrowserOriginApproval>;
  readonly outbound: Queue.Queue<ExternalBrowserWsServerMessageType>;
  readonly destroyTransport: () => void;
}

/** One watched tab and the client sockets holding a lease on its frames. */
interface Screencast {
  readonly clientId: string;
  readonly threadId: ThreadId;
  readonly tabId: ExternalBrowserTabSummary["tabId"];
  readonly viewers: ReadonlySet<string>;
}

interface GatewayState {
  readonly hosts: ReadonlyMap<string, ConnectedHost>;
  readonly screencasts: ReadonlyMap<string, Screencast>;
  readonly viewerQueues: ReadonlyMap<string, Queue.Queue<ExternalBrowserEvent>>;
  readonly pointerSequence: number;
  readonly syncedThreads: ReadonlyMap<ThreadId, ExternalBrowserSyncedThread>;
  readonly syncUpdatedAt: string;
}

const screencastKey = (clientId: string, threadId: ThreadId, tabId: string) =>
  JSON.stringify([clientId, threadId, tabId]);

const screencastMessage = (
  screencast: Pick<Screencast, "threadId" | "tabId">,
  enabled: boolean,
): ExternalBrowserWsServerMessageType => ({
  type: "screencast",
  threadId: screencast.threadId,
  tabId: screencast.tabId,
  enabled,
  ...(enabled ? { leaseMs: SCREENCAST_LEASE_MS } : {}),
});

const annotateSharedSessions = (
  tabs: ReadonlyArray<ExternalBrowserTabSummary>,
): ReadonlyArray<ExternalBrowserTabSummary> => {
  const threadsByOrigin = new Map<string, Set<ThreadId>>();
  for (const tab of tabs) {
    if (!tab.origin) continue;
    const set = threadsByOrigin.get(tab.origin) ?? new Set<ThreadId>();
    set.add(tab.threadId);
    threadsByOrigin.set(tab.origin, set);
  }
  return tabs.map((tab) => {
    if (!tab.origin) return tab;
    const peers = Array.from(threadsByOrigin.get(tab.origin) ?? []).filter(
      (threadId) => threadId !== tab.threadId,
    );
    return peers.length === 0 ? tab : { ...tab, sharedSessionWith: peers };
  });
};

const toHostSummary = (host: ConnectedHost): ExternalBrowserHostSummary => ({
  clientId: host.clientId,
  connectionId: host.connectionId,
  sessionId: host.sessionId,
  label: host.label,
  browserName: host.browserName,
  os: host.os,
  loopbackShared: host.loopbackShared,
  incognito: host.incognito,
  paused: host.paused,
  connectedAt: host.connectedAt,
  supportedOperations: [...host.supportedOperations],
  tabs: annotateSharedSessions(host.tabs),
  pendingApprovals: [...host.pendingApprovals],
});

const mergeResponseUrl = (result: unknown, url: string | undefined): unknown => {
  if (url === undefined || typeof result !== "object" || result === null || Array.isArray(result)) {
    return result;
  }
  if ("url" in result && typeof result.url === "string") return result;
  return { ...result, url };
};

export class ExternalBrowserGateway extends Context.Service<
  ExternalBrowserGateway,
  {
    readonly snapshot: Effect.Effect<ExternalBrowserStateSnapshot>;
    /** Snapshots for everyone; pointer marks only for tabs `viewerId` watches. */
    readonly events: (viewerId: string) => Stream.Stream<ExternalBrowserEvent>;
    readonly bindThread: (
      input: ExternalBrowserBindThreadInput,
    ) => Effect.Effect<void, ExternalBrowserError>;
    readonly resolveOriginApproval: (
      input: ExternalBrowserResolveOriginApprovalInput,
    ) => Effect.Effect<void, ExternalBrowserError>;
    readonly control: (
      input: ExternalBrowserControlInput,
    ) => Effect.Effect<void, ExternalBrowserError>;
    readonly setScreencast: (
      input: ExternalBrowserSetScreencastInput,
      viewerId: string,
    ) => Effect.Effect<void, ExternalBrowserError>;
    /** Drops every lease a client socket held; called when that socket closes. */
    readonly releaseViewer: (viewerId: string) => Effect.Effect<void>;
    /** Unbinds a deleted or archived thread and stops its tabs in every host. */
    readonly clearThread: (threadId: ThreadId) => Effect.Effect<void>;
    /** Tells hosts with tabs for this thread that its turn ended. */
    readonly notifyTurnEnded: (threadId: ThreadId) => Effect.Effect<void>;
    readonly serveSocket: (input: {
      readonly sessionId: string;
      readonly socket: Socket.Socket;
      readonly destroyTransport: () => void;
      readonly writableLength: () => number;
    }) => Effect.Effect<void>;
  }
>()("t3/preview/ExternalBrowserGateway") {}

const make = Effect.gen(function* ExternalBrowserGatewayMake() {
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const random = yield* SecureRandom.SecureRandom;
  const helloLock = yield* Semaphore.make(1);
  const environmentId = yield* environment.getEnvironmentId;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const fileServices = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const stateRef = yield* SynchronizedRef.make<GatewayState>({
    hosts: new Map(),
    screencasts: new Map(),
    viewerQueues: new Map(),
    pointerSequence: 0,
    syncedThreads: new Map(),
    syncUpdatedAt: "",
  });
  const eventsPubSub = yield* PubSub.unbounded<ExternalBrowserEvent>();

  // Bindings outlive restarts so a bound thread never silently falls back to the built-in browser.
  const bindingsPath = path.join(config.stateDir, BINDINGS_FILE);
  const syncPath = path.join(config.stateDir, SYNC_FILE);
  const bindingsLock = yield* Semaphore.make(1);
  const syncLock = yield* Semaphore.make(1);
  const persisted = yield* fileSystem.readFileString(bindingsPath).pipe(
    Effect.map(decodePersistedBindings),
    Effect.orElseSucceed(() => Option.none()),
  );
  if (Option.isSome(persisted)) {
    yield* Effect.forEach(
      persisted.value.bindings,
      (binding) => broker.bindThread(binding.threadId, binding.clientId),
      { discard: true },
    );
  }
  const persistedSync = yield* fileSystem.readFileString(syncPath).pipe(
    Effect.map(decodePersistedSyncState),
    Effect.orElseSucceed(() => Option.none()),
  );
  if (Option.isSome(persistedSync)) {
    const threads = new Map<ThreadId, ExternalBrowserSyncedThread>();
    for (const thread of persistedSync.value.threads) {
      threads.set(thread.threadId, thread);
    }
    yield* SynchronizedRef.update(stateRef, (current) => ({
      ...current,
      syncedThreads: threads,
      syncUpdatedAt: persistedSync.value.updatedAt,
    }));
    yield* Effect.forEach(
      persistedSync.value.threads,
      (thread) => broker.recordSyncedThread(thread),
      { discard: true },
    );
  }
  const writeBindings = broker.listThreadBindings.pipe(
    Effect.flatMap((bindings) =>
      writeFileStringAtomically({
        filePath: bindingsPath,
        contents: `${encodePersistedBindings({ version: 1, bindings: [...bindings] })}\n`,
      }),
    ),
    Effect.catchCause((cause) =>
      Effect.logWarning("external browser bindings were not saved", { cause }),
    ),
    Effect.provide(fileServices),
  );
  const writeSyncState = syncLock.withPermits(1)(
    SynchronizedRef.get(stateRef).pipe(
      Effect.flatMap((current) =>
        writeFileStringAtomically({
          filePath: syncPath,
          contents: `${encodePersistedSyncState({
            version: 1,
            threads: Array.from(current.syncedThreads.values()),
            updatedAt: current.syncUpdatedAt,
          })}\n`,
        }),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("external browser sync state was not saved", { cause }),
      ),
      Effect.provide(fileServices),
    ),
  );

  const buildSyncMessage = (current: GatewayState): ExternalBrowserWsServerMessageType => ({
    type: "syncState",
    threads: Array.from(current.syncedThreads.values()),
    updatedAt: current.syncUpdatedAt,
  });

  const broadcastSyncState = (excludeClientId?: string) =>
    SynchronizedRef.get(stateRef).pipe(
      Effect.flatMap((current) => {
        const message = buildSyncMessage(current);
        return offerAll(
          Array.from(current.hosts.values())
            .filter((host) => excludeClientId === undefined || host.clientId !== excludeClientId)
            .map((host) => [host, message] as const),
        );
      }),
    );

  const buildSnapshot = Effect.gen(function* () {
    const [current, threadBindings] = yield* Effect.all([
      SynchronizedRef.get(stateRef),
      broker.listThreadBindings,
    ]);
    const syncedThreads = Array.from(current.syncedThreads.values());
    return {
      hosts: Array.from(current.hosts.values(), toHostSummary),
      threadBindings,
      ...(syncedThreads.length === 0 ? {} : { syncedThreads }),
    } satisfies ExternalBrowserStateSnapshot;
  });

  let lastPublishedSnapshotJson: string | null = null;
  const publishSnapshot = buildSnapshot.pipe(
    Effect.flatMap((snapshot) => {
      const encoded = JSON.stringify(snapshot);
      if (encoded === lastPublishedSnapshotJson) return Effect.void;
      lastPublishedSnapshotJson = encoded;
      return PubSub.publish(eventsPubSub, { type: "snapshot", snapshot }).pipe(Effect.asVoid);
    }),
  );

  // Persist and publish any binding written through the broker (e.g. from preview_open).
  yield* broker.onThreadBindingChanged(() =>
    bindingsLock.withPermits(1)(writeBindings).pipe(Effect.andThen(publishSnapshot)),
  );

  const sendToHost = Effect.fn("ExternalBrowserGateway.sendToHost")(function* (
    clientId: string,
    message: ExternalBrowserWsServerMessageType,
  ) {
    const current = yield* SynchronizedRef.get(stateRef);
    const host = current.hosts.get(clientId);
    if (!host) {
      return yield* new ExternalBrowserError({
        message: `External browser host '${clientId}' is not connected.`,
      });
    }
    yield* Queue.offer(host.outbound, message).pipe(Effect.asVoid);
  });

  const bindThread: ExternalBrowserGateway["Service"]["bindThread"] = Effect.fn(
    "ExternalBrowserGateway.bindThread",
  )(function* (input) {
    let targetHost: ConnectedHost | undefined;
    let restoreTabs: ReadonlyArray<ExternalBrowserSyncedTab> | null = null;
    if (input.clientId !== null) {
      const current = yield* SynchronizedRef.get(stateRef);
      targetHost = current.hosts.get(input.clientId);
      if (!targetHost) {
        return yield* new ExternalBrowserError({
          message: `External browser host '${input.clientId}' is not connected.`,
        });
      }
      const synced = current.syncedThreads.get(input.threadId);
      const alreadyHasTabs = targetHost.tabs.some((tab) => tab.threadId === input.threadId);
      if (
        synced &&
        synced.sourceClientId !== input.clientId &&
        synced.tabs.length > 0 &&
        !alreadyHasTabs
      ) {
        restoreTabs = synced.tabs;
      }
    }
    yield* broker.bindThread(input.threadId, input.clientId);
    if (targetHost && restoreTabs) {
      yield* Queue.offer(targetHost.outbound, {
        type: "syncRestore",
        threadId: input.threadId,
        tabs: [...restoreTabs],
      }).pipe(Effect.asVoid);
    }
  });

  /** Hosts with at least one tab for this thread. */
  const hostsWithThreadTabs = (current: GatewayState, threadId: ThreadId) =>
    Array.from(current.hosts.values()).filter((host) =>
      host.tabs.some((tab) => tab.threadId === threadId),
    );

  const offerAll = (
    messages: ReadonlyArray<readonly [ConnectedHost, ExternalBrowserWsServerMessageType]>,
  ) =>
    Effect.forEach(messages, ([host, message]) => Queue.offer(host.outbound, message), {
      discard: true,
    });

  const clearThread: ExternalBrowserGateway["Service"]["clearThread"] = Effect.fn(
    "ExternalBrowserGateway.clearThread",
  )(function* (threadId) {
    const unbound = (yield* broker.getThreadBinding(threadId)) !== null;
    if (unbound) yield* broker.bindThread(threadId, null);
    const [hosts, removedSync] = yield* SynchronizedRef.modify(stateRef, (current) => {
      const screencasts = new Map(
        Array.from(current.screencasts).filter(([, cast]) => cast.threadId !== threadId),
      );
      const hadSync = current.syncedThreads.has(threadId);
      const syncedThreads = new Map(current.syncedThreads);
      syncedThreads.delete(threadId);
      return [
        [hostsWithThreadTabs(current, threadId), hadSync] as const,
        { ...current, screencasts, syncedThreads },
      ] as const;
    });
    yield* broker.clearSyncedThread(threadId);
    if (removedSync) {
      yield* writeSyncState;
      yield* broadcastSyncState();
    }
    yield* offerAll(
      hosts.map((host) => [host, { type: "control", action: "stop", threadId }] as const),
    );
    if (unbound || removedSync) yield* publishSnapshot;
  });

  const notifyTurnEnded: ExternalBrowserGateway["Service"]["notifyTurnEnded"] = Effect.fn(
    "ExternalBrowserGateway.notifyTurnEnded",
  )(function* (threadId) {
    const current = yield* SynchronizedRef.get(stateRef);
    yield* offerAll(
      hostsWithThreadTabs(current, threadId).map(
        (host) => [host, { type: "turnEnded", threadId }] as const,
      ),
    );
  });

  const mediaHub = yield* Effect.serviceOption(SurfaceMediaHub.SurfaceMediaHub);
  const surfacePolicy = yield* Effect.serviceOption(SurfacePolicy.SurfacePolicyService);
  const resolveOriginApproval: ExternalBrowserGateway["Service"]["resolveOriginApproval"] =
    Effect.fn("ExternalBrowserGateway.resolveOriginApproval")(function* (input) {
      if (input.decision !== "deny") {
        const current = yield* SynchronizedRef.get(stateRef);
        const host = current.hosts.get(input.clientId);
        const approval = host?.pendingApprovals.find(
          (item) => item.approvalId === input.approvalId,
        );
        if (approval !== undefined) {
          const denied = Option.isSome(surfacePolicy)
            ? yield* surfacePolicy.value.checkHardDenyUrl(approval.origin)
            : SurfacePolicy.checkHardDeny({ surface: "browser", target: approval.origin });
          if (denied !== null) {
            return yield* new ExternalBrowserError({ message: denied });
          }
        }
      }
      yield* sendToHost(input.clientId, {
        type: "originDecision",
        approvalId: input.approvalId,
        decision: input.decision,
      });
    });

  const control: ExternalBrowserGateway["Service"]["control"] = Effect.fn(
    "ExternalBrowserGateway.control",
  )(function* (input) {
    yield* sendToHost(input.clientId, {
      type: "control",
      action: input.action,
      ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
      ...(input.tabId === undefined ? {} : { tabId: input.tabId }),
    });
  });

  // The host captures while at least one socket holds a lease; only the first and last change it.
  const setScreencast: ExternalBrowserGateway["Service"]["setScreencast"] = Effect.fn(
    "ExternalBrowserGateway.setScreencast",
  )(function* (input, viewerId) {
    const key = screencastKey(input.clientId, input.threadId, input.tabId);
    const result = yield* SynchronizedRef.modify(
      stateRef,
      (current): readonly [ConnectedHost | "offline" | null, GatewayState] => {
        const host = current.hosts.get(input.clientId);
        if (input.enabled && host === undefined) return ["offline", current];
        const existing = current.screencasts.get(key);
        const viewers = new Set(existing?.viewers);
        if (input.enabled) viewers.add(viewerId);
        else viewers.delete(viewerId);
        const screencasts = new Map(current.screencasts);
        if (viewers.size === 0) screencasts.delete(key);
        else {
          screencasts.set(key, {
            clientId: input.clientId,
            threadId: input.threadId,
            tabId: input.tabId,
            viewers,
          });
        }
        const changed = (existing !== undefined) !== viewers.size > 0;
        return [changed && host ? host : null, { ...current, screencasts }];
      },
    );
    if (result === "offline") {
      return yield* new ExternalBrowserError({
        message: `External browser host '${input.clientId}' is not connected.`,
      });
    }
    if (result) {
      yield* Queue.offer(result.outbound, screencastMessage(input, input.enabled));
      if (!input.enabled && Option.isSome(mediaHub)) {
        yield* mediaHub.value
          .endStream(`external-browser:${input.clientId}:${input.tabId}`)
          .pipe(Effect.ignore);
      }
    }
  });

  const releaseViewer: ExternalBrowserGateway["Service"]["releaseViewer"] = Effect.fn(
    "ExternalBrowserGateway.releaseViewer",
  )(function* (viewerId) {
    const stopped = yield* SynchronizedRef.modify(stateRef, (current) => {
      const ended: Array<readonly [ConnectedHost, ExternalBrowserWsServerMessageType, string]> = [];
      const screencasts = new Map<string, Screencast>();
      for (const [key, cast] of current.screencasts) {
        if (!cast.viewers.has(viewerId)) {
          screencasts.set(key, cast);
          continue;
        }
        const viewers = new Set(cast.viewers);
        viewers.delete(viewerId);
        if (viewers.size > 0) {
          screencasts.set(key, { ...cast, viewers });
          continue;
        }
        const host = current.hosts.get(cast.clientId);
        if (host) {
          ended.push([
            host,
            screencastMessage(cast, false),
            `external-browser:${cast.clientId}:${cast.tabId}`,
          ]);
        }
      }
      return [ended, { ...current, screencasts }] as const;
    });
    yield* offerAll(stopped.map(([host, msg]) => [host, msg] as const));
    if (Option.isSome(mediaHub)) {
      for (const [, , streamId] of stopped) {
        yield* mediaHub.value.endStream(streamId).pipe(Effect.ignore);
      }
    }
  });

  /** Re-sends live leases so a reconnected host resumes and a running one keeps capturing. */
  const renewScreencasts = (clientId?: string) =>
    SynchronizedRef.get(stateRef).pipe(
      Effect.flatMap((current) =>
        offerAll(
          Array.from(current.screencasts.values()).flatMap((cast) => {
            const host = current.hosts.get(cast.clientId);
            return host && (clientId === undefined || clientId === cast.clientId)
              ? [[host, screencastMessage(cast, true)] as const]
              : [];
          }),
        ),
      ),
    );
  yield* renewScreencasts().pipe(
    Effect.repeat(Schedule.spaced(SCREENCAST_RENEW_INTERVAL)),
    Effect.forkScoped,
  );

  const emitToWatchers = (
    clientId: string,
    threadId: ThreadId,
    tabId: string,
    event: ExternalBrowserEvent,
  ) =>
    SynchronizedRef.get(stateRef).pipe(
      Effect.flatMap((current) => {
        const cast = current.screencasts.get(screencastKey(clientId, threadId, tabId));
        if (!cast || cast.viewers.size === 0) return Effect.void;
        const targets: Array<Queue.Queue<ExternalBrowserEvent>> = [];
        for (const viewerId of cast.viewers) {
          const queue = current.viewerQueues.get(viewerId);
          if (queue) targets.push(queue);
        }
        return Effect.forEach(targets, (queue) => Queue.offer(queue, event), { discard: true });
      }),
    );

  const serveSocket: ExternalBrowserGateway["Service"]["serveSocket"] = Effect.fn(
    "ExternalBrowserGateway.serveSocket",
  )(function* ({ sessionId, socket, destroyTransport, writableLength }) {
    yield* Effect.scoped(
      Effect.gen(function* () {
        const reader = yield* socket.reader;
        const writer = yield* socket.writer;
        const outbound = yield* Queue.unbounded<ExternalBrowserWsServerMessageType>();
        const registered = yield* Deferred.make<ConnectedHost, string>();
        let lastSeenMs = yield* Clock.currentTimeMillis;
        let activeHost: ConnectedHost | null = null;
        let brokerFiber: Fiber.Fiber<void, unknown> | null = null;

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            const host = activeHost;
            activeHost = null;
            if (brokerFiber) yield* Fiber.interrupt(brokerFiber);
            yield* Queue.shutdown(outbound);
            if (!host) return;
            const removed = yield* SynchronizedRef.modify(stateRef, (current) => {
              const latest = current.hosts.get(host.clientId);
              if (latest?.connectionId !== host.connectionId) {
                return [null, current] as const;
              }
              const hosts = new Map(current.hosts);
              hosts.delete(host.clientId);
              const tabIds = new Set(latest.tabs.map((tab) => tab.tabId));
              // Keep active viewer screencast leases across brief extension reconnects so
              // renewScreencasts resumes streaming immediately when the host comes back.
              for (const cast of current.screencasts.values()) {
                if (cast.clientId === host.clientId) {
                  tabIds.add(cast.tabId);
                }
              }
              return [Array.from(tabIds), { ...current, hosts }] as const;
            });
            if (removed !== null) {
              if (Option.isSome(mediaHub)) {
                yield* Effect.forEach(
                  removed,
                  (tabId) =>
                    mediaHub.value.endStream(
                      `external-browser:${host.clientId}:${tabId}`,
                      "Browser host disconnected.",
                    ),
                  { discard: true },
                );
              }
              yield* publishSnapshot;
            }
          }),
        );

        const writeJson = (message: ExternalBrowserWsServerMessageType) =>
          Effect.suspend(() => {
            const payload = encodeServerMessage(message);
            if (writableLength() + Buffer.byteLength(payload) > MAX_SOCKET_BUFFER_BYTES) {
              return Effect.sync(destroyTransport).pipe(Effect.andThen(Effect.interrupt));
            }
            return writer.write(payload);
          });

        const sendLoop = Queue.take(outbound).pipe(Effect.flatMap(writeJson), Effect.forever);

        const handleBrokerEvent = (
          event: PreviewAutomationStreamEvent,
          connectedDeferred: Deferred.Deferred<PreviewAutomationConnectionId>,
        ) => {
          if (event.type === "connected") {
            return Deferred.succeed(connectedDeferred, event.connectionId).pipe(Effect.asVoid);
          }
          return Queue.offer(outbound, {
            type: "request",
            request: event.request,
          }).pipe(Effect.asVoid);
        };

        const handleChunk = Effect.fnUntraced(function* (chunk: Uint8Array | string) {
          const byteLength =
            typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.byteLength;
          if (byteLength > MAX_INBOUND_FRAME_BYTES) {
            return yield* Effect.fail("frame_too_large");
          }
          lastSeenMs = yield* Clock.currentTimeMillis;
          const raw = typeof chunk === "string" ? chunk : textDecoder.decode(chunk);
          const decoded = decodeClientMessage(raw);
          if (Option.isNone(decoded)) {
            yield* Effect.logWarning("external browser gateway dropped invalid client frame", {
              byteLength,
            });
            return;
          }
          const message = decoded.value;

          if (message.type === "ping") {
            yield* Queue.offer(outbound, { type: "pong" }).pipe(Effect.asVoid);
            return;
          }
          if (message.type === "pong") return;

          if (activeHost === null) {
            if (message.type !== "hello") return;
            if (message.protocolVersion !== EXTERNAL_BROWSER_PROTOCOL_VERSION) {
              yield* Deferred.fail(registered, "unsupported_protocol_version");
              return yield* Effect.fail("unsupported_protocol_version");
            }
            return yield* helloLock.withPermits(1)(
              Effect.gen(function* () {
                const existingOwner = (yield* SynchronizedRef.get(stateRef)).hosts.get(
                  message.clientId,
                );
                if (existingOwner && existingOwner.sessionId !== sessionId) {
                  yield* Deferred.fail(registered, "client_id_owned_by_another_session");
                  return yield* Effect.fail("client_id_owned_by_another_session");
                }
                const connectedDeferred = yield* Deferred.make<PreviewAutomationConnectionId>();
                const loopbackShared = message.loopbackShared === true;
                const incognito = message.incognito === true;
                const stream = yield* broker.connect(
                  {
                    clientId: message.clientId,
                    environmentId,
                    supportedOperations: [...message.supportedOperations],
                  },
                  {
                    explicitOnly: true,
                    evictOnTimeout: false,
                    hostMeta: {
                      label: message.label,
                      browserName: message.browserName,
                      os: message.os,
                      loopbackShared,
                      paused: false,
                    },
                  },
                );
                brokerFiber = yield* Stream.runForEach(stream, (event) =>
                  handleBrokerEvent(event, connectedDeferred),
                ).pipe(Effect.forkScoped);

                const connectedOption = yield* Deferred.await(connectedDeferred).pipe(
                  Effect.timeoutOption("10 seconds"),
                );
                if (Option.isNone(connectedOption)) {
                  yield* Deferred.fail(registered, "broker_connect_timeout");
                  return yield* Effect.fail("broker_connect_timeout");
                }
                const connectionId = connectedOption.value;
                const host: ConnectedHost = {
                  clientId: message.clientId,
                  connectionId,
                  sessionId,
                  label: message.label,
                  browserName: message.browserName,
                  os: message.os,
                  loopbackShared,
                  incognito,
                  paused: false,
                  connectedAt: DateTime.formatIso(yield* DateTime.now),
                  supportedOperations: [...message.supportedOperations],
                  tabs: [],
                  pendingApprovals: [],
                  outbound,
                  destroyTransport,
                };
                const evicted = yield* SynchronizedRef.modify(
                  stateRef,
                  (current): readonly ["conflict" | ConnectedHost | undefined, GatewayState] => {
                    const previous = current.hosts.get(host.clientId);
                    if (previous && previous.sessionId !== sessionId) {
                      return ["conflict", current];
                    }
                    const hosts = new Map(current.hosts);
                    hosts.set(host.clientId, host);
                    return [previous, { ...current, hosts }];
                  },
                );
                if (evicted === "conflict") {
                  yield* Deferred.fail(registered, "client_id_owned_by_another_session");
                  return yield* Effect.fail("client_id_owned_by_another_session");
                }
                activeHost = host;
                if (evicted && evicted.connectionId !== host.connectionId) {
                  yield* Queue.shutdown(evicted.outbound);
                  evicted.destroyTransport();
                }
                yield* Queue.offer(outbound, {
                  type: "welcome",
                  protocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION,
                  connectionId,
                  environmentId,
                  sessionId,
                });
                const initialSync = yield* SynchronizedRef.get(stateRef);
                if (initialSync.syncedThreads.size > 0) {
                  yield* Queue.offer(outbound, buildSyncMessage(initialSync)).pipe(Effect.asVoid);
                }
                yield* Deferred.succeed(registered, host);
                yield* renewScreencasts(host.clientId);
                yield* publishSnapshot;
              }),
            );
          }

          const host = activeHost;
          switch (message.type) {
            case "hello":
              return;
            case "response": {
              if (!message.ok && message.error) {
                yield* Effect.logWarning("external browser host request failed", {
                  clientId: host.clientId,
                  browserName: host.browserName,
                  errorTag: message.error._tag,
                  errorMessage: message.error.message,
                });
              }
              const result = mergeResponseUrl(message.result, message.url);
              yield* broker
                .respond({
                  clientId: host.clientId,
                  connectionId: host.connectionId,
                  requestId: message.requestId,
                  ok: message.ok,
                  ...(result === undefined ? {} : { result }),
                  ...(message.error === undefined ? {} : { error: message.error }),
                })
                .pipe(Effect.ignore);
              return;
            }
            case "state": {
              const approvals: ReadonlyArray<ExternalBrowserOriginApproval> =
                message.pendingApprovals.map((approval) => ({
                  ...approval,
                  clientId: host.clientId,
                }));
              const nowIso = DateTime.formatIso(yield* DateTime.now);
              const tabsByThread = new Map<ThreadId, Array<ExternalBrowserTabSummary>>();
              for (const tab of message.tabs) {
                if (
                  tab.incognito === true ||
                  tab.threadId === EXTERNAL_BROWSER_SHARED_HANDOVER_THREAD_ID
                ) {
                  continue;
                }
                const list = tabsByThread.get(tab.threadId) ?? [];
                list.push(tab);
                tabsByThread.set(tab.threadId, list);
              }
              const syncResult = yield* SynchronizedRef.modify(stateRef, (current) => {
                const existing = current.hosts.get(host.clientId);
                if (!existing || existing.connectionId !== host.connectionId) {
                  return [
                    {
                      changedEntries: [] as ReadonlyArray<ExternalBrowserSyncedThread>,
                      clearedThreadIds: [] as ReadonlyArray<ThreadId>,
                      removedTabIds: [] as ReadonlyArray<string>,
                    },
                    current,
                  ] as const;
                }
                const nextTabIds = new Set(message.tabs.map((tab) => tab.tabId));
                const removedTabIds = existing.tabs
                  .filter((tab) => !nextTabIds.has(tab.tabId))
                  .map((tab) => tab.tabId);
                const hosts = new Map(current.hosts);
                const effectiveIncognito = message.incognito ?? existing.incognito;
                hosts.set(host.clientId, {
                  ...existing,
                  paused: message.paused,
                  incognito: effectiveIncognito,
                  tabs: message.tabs,
                  pendingApprovals: approvals,
                });
                const syncedThreads = new Map(current.syncedThreads);
                const changedEntries: Array<ExternalBrowserSyncedThread> = [];
                const clearedThreadIds: Array<ThreadId> = [];
                // Never persist or sync incognito tabs to disk or other browsers.
                if (effectiveIncognito) {
                  for (const [threadId, entry] of syncedThreads) {
                    if (entry.sourceClientId === host.clientId) {
                      syncedThreads.delete(threadId);
                      clearedThreadIds.push(threadId);
                    }
                  }
                } else {
                  for (const [threadId, threadTabs] of tabsByThread) {
                    const syncedTabs = toSyncedTabs(threadTabs);
                    if (syncedTabs.length === 0) continue;
                    const prev = syncedThreads.get(threadId);
                    if (
                      prev &&
                      prev.sourceClientId === host.clientId &&
                      sameSyncedTabs(prev.tabs, syncedTabs)
                    ) {
                      continue;
                    }
                    const entry: ExternalBrowserSyncedThread = {
                      threadId,
                      sourceClientId: host.clientId,
                      sourceLabel: host.label,
                      updatedAt: nowIso,
                      tabs: [...syncedTabs],
                    };
                    syncedThreads.set(threadId, entry);
                    changedEntries.push(entry);
                  }
                }
                const syncDirty = changedEntries.length > 0 || clearedThreadIds.length > 0;
                return [
                  { changedEntries, clearedThreadIds, removedTabIds },
                  {
                    ...current,
                    hosts,
                    syncedThreads,
                    ...(syncDirty ? { syncUpdatedAt: nowIso } : {}),
                  },
                ] as const;
              });
              if (Option.isSome(mediaHub) && syncResult.removedTabIds.length > 0) {
                yield* Effect.forEach(
                  syncResult.removedTabIds,
                  (tabId) =>
                    mediaHub.value.endStream(
                      `external-browser:${host.clientId}:${tabId}`,
                      "Tab closed.",
                    ),
                  { discard: true },
                );
              }
              if (syncResult.changedEntries.length > 0 || syncResult.clearedThreadIds.length > 0) {
                yield* Effect.forEach(
                  syncResult.changedEntries,
                  (entry) => broker.recordSyncedThread(entry),
                  { discard: true },
                );
                yield* Effect.forEach(
                  syncResult.clearedThreadIds,
                  (threadId) => broker.clearSyncedThread(threadId),
                  { discard: true },
                );
                yield* writeSyncState;
                yield* broadcastSyncState(host.clientId);
              }
              yield* broker.updateHostMeta(host.clientId, host.connectionId, {
                paused: message.paused,
              });
              yield* broker.focusHost({
                clientId: host.clientId,
                environmentId,
                connectionId: host.connectionId,
                focused: false,
                liveTabs: message.tabs.map((tab) => ({
                  threadId: tab.threadId,
                  tabId: tab.tabId,
                  visible: tab.visible,
                })),
              });
              yield* publishSnapshot;
              return;
            }
            case "pointer": {
              const sequence = yield* SynchronizedRef.modify(stateRef, (current) => {
                const cast = current.screencasts.get(
                  screencastKey(host.clientId, message.threadId, message.tabId),
                );
                if (!cast || cast.viewers.size === 0) return [null, current] as const;
                const next = current.pointerSequence + 1;
                return [next, { ...current, pointerSequence: next }] as const;
              });
              if (sequence === null) return;
              yield* emitToWatchers(host.clientId, message.threadId, message.tabId, {
                type: "pointer",
                event: {
                  clientId: host.clientId,
                  threadId: message.threadId,
                  tabId: message.tabId,
                  phase: message.phase,
                  x: message.x,
                  y: message.y,
                  viewportWidth: message.viewportWidth,
                  viewportHeight: message.viewportHeight,
                  ...(message.targetLabel === undefined
                    ? {}
                    : { targetLabel: message.targetLabel }),
                  sequence,
                },
              });
              return;
            }
            case "frame": {
              // External browser live frames travel exclusively over dedicated binary `/api/surface-media/stream`
              // so continuous screenshots never touch the main `/ws` RPC socket.
              if (Option.isSome(mediaHub)) {
                const streamId = `external-browser:${host.clientId}:${message.tabId}`;
                const subCount = yield* mediaHub.value.subscriberCount(streamId);
                if (subCount > 0) {
                  const bytes = Buffer.from(message.dataBase64, "base64");
                  yield* mediaHub.value.publishImageFrame(
                    streamId,
                    {
                      version: 1,
                      surface: "browser",
                      streamId,
                      codec: "jpeg",
                      width: Math.max(1, Math.round(message.width)),
                      height: Math.max(1, Math.round(message.height)),
                      logicalWidth: Math.max(1, Math.round(message.viewportWidth)),
                      logicalHeight: Math.max(1, Math.round(message.viewportHeight)),
                      mimeType: "image/jpeg",
                    },
                    bytes,
                  );
                }
              }
              return;
            }
            case "annotation": {
              yield* PubSub.publish(eventsPubSub, {
                type: "annotation",
                event: {
                  clientId: host.clientId,
                  hostLabel: host.label,
                  threadId: message.threadId,
                  tabId: message.tabId,
                  annotation: message.annotation,
                  submission: message.submission,
                },
              });
              return;
            }
            case "handover": {
              const handoverId = yield* random.uuidV4();
              yield* PubSub.publish(eventsPubSub, {
                type: "handover",
                event: {
                  handoverId,
                  clientId: host.clientId,
                  browserName: host.browserName,
                  tabId: message.tabId,
                  url: message.url,
                  ...(message.title === undefined ? {} : { title: message.title }),
                  handedOverAt: DateTime.formatIso(yield* DateTime.now),
                },
              });
              return;
            }
          }
        });

        const receiveLoop = reader.pull.pipe(
          Effect.flatMap((chunks) => Effect.forEach(chunks, handleChunk, { discard: true })),
          Effect.forever,
        );

        const helloWatchdog = Deferred.await(registered).pipe(
          Effect.timeoutOption(HELLO_TIMEOUT),
          Effect.flatMap((result) =>
            Option.isSome(result) ? Effect.never : Effect.fail("hello_timeout"),
          ),
        );

        const heartbeatLoop = Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          if (now - lastSeenMs > HEARTBEAT_STALE_MS) {
            return yield* Effect.fail("heartbeat_timeout");
          }
          yield* Queue.offer(outbound, { type: "ping" }).pipe(Effect.asVoid);
        }).pipe(Effect.repeat(Schedule.spaced(HEARTBEAT_INTERVAL)));

        yield* Effect.raceAll([
          sendLoop.pipe(Effect.ignore),
          receiveLoop.pipe(Effect.ignore),
          helloWatchdog.pipe(Effect.ignore),
          heartbeatLoop.pipe(Effect.ignore),
        ]).pipe(Effect.ensuring(Effect.sync(destroyTransport)));
      }),
    ).pipe(Effect.ignore);
  });

  const events: ExternalBrowserGateway["Service"]["events"] = (viewerId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before snapshotting so no state update is missed between subscribe and initial emission.
        const controlSub = yield* PubSub.subscribe(eventsPubSub);
        const mediaQueue = yield* Queue.sliding<ExternalBrowserEvent>(8);
        yield* SynchronizedRef.update(stateRef, (current) => {
          const viewerQueues = new Map(current.viewerQueues);
          viewerQueues.set(viewerId, mediaQueue);
          return { ...current, viewerQueues };
        });
        yield* Effect.addFinalizer(() =>
          SynchronizedRef.update(stateRef, (current) => {
            if (current.viewerQueues.get(viewerId) !== mediaQueue) return current;
            const viewerQueues = new Map(current.viewerQueues);
            viewerQueues.delete(viewerId);
            return { ...current, viewerQueues };
          }).pipe(Effect.andThen(Queue.shutdown(mediaQueue))),
        );
        const initial = yield* buildSnapshot;
        return Stream.concat(
          Stream.succeed<ExternalBrowserEvent>({ type: "snapshot", snapshot: initial }),
          Stream.merge(Stream.fromSubscription(controlSub), Stream.fromQueue(mediaQueue)),
        );
      }),
    );

  return ExternalBrowserGateway.of({
    snapshot: buildSnapshot,
    events,
    bindThread,
    resolveOriginApproval,
    control,
    setScreencast,
    releaseViewer,
    clearThread,
    notifyTurnEnded,
    serveSocket,
  });
}).pipe(Effect.withSpan("ExternalBrowserGateway.make"));

export const layer = Layer.effect(ExternalBrowserGateway, make);

const makeRouteHandler = Effect.fnUntraced(function* (gateway: ExternalBrowserGateway["Service"]) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);
  if (
    Option.isNone(url) ||
    url.value.pathname !== EXTERNAL_BROWSER_WS_ROUTE ||
    request.headers.upgrade?.toLowerCase() !== "websocket"
  ) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }
  const session = yield* authenticateMediaRequest(AuthBrowserHostServeScope);
  const sessions = yield* SessionStore.SessionStore;
  const incoming = NodeHttpServerRequest.toIncomingMessage(request);
  delete incoming.headers["sec-websocket-extensions"];
  const transport = incoming.socket;
  const socket = yield* request.upgrade;

  return yield* Effect.raceFirst(
    gateway
      .serveSocket({
        sessionId: session.sessionId,
        socket,
        destroyTransport: () => transport.destroy(),
        writableLength: () => transport.writableLength,
      })
      .pipe(Effect.as(HttpServerResponse.empty())),
    sessions.awaitInvalidation(session.sessionId).pipe(
      Effect.andThen(
        socket.writer.pipe(
          Effect.flatMap((writer) => writer.write(new Socket.CloseEvent(4401, "session revoked"))),
          Effect.ignore,
        ),
      ),
      Effect.andThen(Effect.sleep(REVOKED_CLOSE_GRACE)),
      Effect.andThen(Effect.sync(() => transport.destroy())),
      Effect.as(HttpServerResponse.empty()),
      Effect.catchTags({
        SessionCredentialVerificationError: (error) =>
          failEnvironmentInternal("internal_error", error),
      }),
    ),
  );
});

export const routeLayer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const gateway = yield* ExternalBrowserGateway;
    yield* router.add("GET", EXTERNAL_BROWSER_WS_ROUTE, makeRouteHandler(gateway));
  }),
);

/** Clears bindings of deleted or archived threads and tells hosts when a thread's turn ends. */
export const layerThreadReactor = Layer.effectDiscard(
  Effect.gen(function* () {
    const gateway = yield* ExternalBrowserGateway;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) => {
        if (event.type === "thread.deleted" || event.type === "thread.archived") {
          return gateway.clearThread(event.threadId);
        }
        if (event.type === "run.updated" && event.payload.completedAt !== null) {
          return gateway.notifyTurnEnded(event.threadId);
        }
        return Effect.void;
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("external browser thread reactor stopped", { cause }),
        ),
      ),
    );
  }),
);
