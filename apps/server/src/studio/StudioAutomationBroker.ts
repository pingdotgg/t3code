import {
  studioApp,
  type StudioAppId,
  type StudioAutomationConnectInput,
  type StudioAutomationReportInput,
  type StudioAutomationRespondInput,
  type StudioAutomationStreamEvent,
  type StudioError,
  StudioHostStatus,
  studioTabReachableFrom,
  StudioTabStatus,
} from "@t3tools/contracts/studio";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";

const decodeTabStatus = Schema.decodeUnknownOption(StudioTabStatus);

/** Why an agent's Studio request did not run; each message says what to do next. */
export class StudioAutomationError extends Schema.TaggedError<StudioAutomationError>()(
  "StudioAutomationError",
  {
    reason: Schema.Literals([
      "no-host",
      "not-open",
      "unsupported",
      "timeout",
      "busy",
      "disconnected",
      "app-error",
      "wrong-app",
    ]),
    message: Schema.String,
  },
) {}

export interface StudioAutomationInvokeInput {
  /** The calling agent's thread; the request reaches only tabs it owns or that are shared with it. */
  readonly threadId: string | null;
  readonly operation: "status" | "open" | "request";
  readonly appId?: StudioAppId;
  readonly path?: string;
  readonly method?: string;
  readonly params?: unknown;
  readonly saveTo?: string;
  /** `open`: add `path` to the caller's open document instead of replacing it. */
  readonly import?: boolean;
  /** `open` with `import`: a chat attachment of the caller's thread to add, in place of `path`. */
  readonly attachment?: { readonly id: string; readonly name: string };
  /** `open` with `import`: an installed instrument pack, fetched by the window from `path`. */
  readonly pack?: { readonly id: string; readonly name: string; readonly path: string };
  /**
   * Refuse unless one of the caller's tabs shows this app; the window checks the tab it picks too.
   */
  readonly expectAppId?: StudioAppId;
  readonly timeoutMs?: number;
}

/**
 * Routes agents' Studio requests only to a window running a tab the caller owns or is shared. The
 * host it last used wins, else a focused Studio window, else a thread tab's (then focus, recent
 * focus, newest). `open` with none goes to the last focused main window; Studio windows add none.
 */
export class StudioAutomationBroker extends Context.Service<
  StudioAutomationBroker,
  {
    readonly connect: (
      input: StudioAutomationConnectInput,
    ) => Stream.Stream<StudioAutomationStreamEvent, StudioError>;
    readonly report: (input: StudioAutomationReportInput) => Effect.Effect<void>;
    readonly respond: (input: StudioAutomationRespondInput) => Effect.Effect<void>;
    readonly invoke: (
      input: StudioAutomationInvokeInput,
    ) => Effect.Effect<unknown, StudioAutomationError>;
    /** The statuses hosts last reported, for tools that only read. */
    readonly hosts: Effect.Effect<ReadonlyArray<StudioHostStatus>>;
  }
>()("t3/studio/StudioAutomationBroker") {}

const DEFAULT_TIMEOUT_MS = 30_000;
/** `open` may download and unpack the app before it answers. */
const OPEN_TIMEOUT_MS = 120_000;
/** The host's own timer starts on delivery; give its timeout answer time to arrive. */
const HOST_RESPONSE_GRACE_MS = 1_000;
const MAX_PENDING_PER_HOST = 32;

interface Host {
  readonly clientId: string;
  readonly connectionId: string;
  readonly queue: Queue.Queue<StudioAutomationStreamEvent, Cause.Done>;
  readonly connectOrder: number;
  /** When the host last reported focus, on the broker's own sequence; 0 when never. */
  readonly focusOrder: number;
  readonly status: StudioHostStatus | null;
}

interface PendingRequest {
  readonly clientId: string;
  readonly connectionId: string;
  readonly deferred: Deferred.Deferred<unknown, StudioAutomationError>;
  readonly operation: "status" | "open" | "request";
}

/** The host a thread last sent an `open` or `request` to. */
interface LastUsed {
  readonly clientId: string;
  readonly connectionId: string;
}

interface BrokerState {
  readonly hosts: ReadonlyMap<string, Host>;
  readonly pending: ReadonlyMap<string, PendingRequest>;
  /** By calling thread id. */
  readonly lastUsed: ReadonlyMap<string, LastUsed>;
  readonly connectSequence: number;
  readonly focusSequence: number;
  readonly requestSequence: number;
}

const NO_REQUESTS: ReadonlyArray<PendingRequest> = [];

const disconnectedError = () =>
  new StudioAutomationError({
    reason: "disconnected",
    message: "The Hub window closed before Studio answered. Try again.",
  });

/** The host's tabs the thread may drive. */
const reachableTabs = (host: Host, threadId: string | null) =>
  threadId === null
    ? []
    : (host.status?.tabs ?? []).filter((tab) => studioTabReachableFrom(tab, threadId));

const isStudioWindow = (host: Host) => host.status?.window === true;

/** Routing keys in preference order; the first that differs decides. */
const routingKeys = (host: Host) => [
  isStudioWindow(host) && host.status?.focused ? 1 : 0,
  isStudioWindow(host) ? 0 : 1,
  host.status?.focused ? 1 : 0,
  host.focusOrder,
  host.connectOrder,
];

const prefers = (host: Host, best: Host) => {
  const a = routingKeys(host);
  const b = routingKeys(best);
  const index = a.findIndex((key, i) => key !== b[i]);
  return index !== -1 && a[index]! > b[index]!;
};

/**
 * Whether `host` can take the thread's `open`. A Studio window can't add a tab, so a window only
 * shared with the thread takes no new document or app: that goes to a tab the thread owns.
 */
const canOpenIn = (
  host: Host,
  input: Pick<StudioAutomationInvokeInput, "threadId" | "appId" | "path" | "import">,
) => {
  if (!isStudioWindow(host) || input.import === true) return true;
  return reachableTabs(host, input.threadId).some(
    (tab) =>
      tab.ownerThreadId === input.threadId ||
      (input.path === undefined && (input.appId === undefined || tab.appId === input.appId)),
  );
};

/** The routing rule in the service's doc comment. */
const pickHost = (
  hosts: Iterable<Host>,
  input: Pick<StudioAutomationInvokeInput, "operation" | "threadId" | "appId" | "path" | "import">,
  lastUsed: LastUsed | undefined,
): Effect.Effect<Host, StudioAutomationError> => {
  const all = [...hosts];
  if (all.length === 0) {
    return Effect.fail(
      new StudioAutomationError({
        reason: "no-host",
        message: "No Hub window is connected to this environment. Ask the user to open The Hub.",
      }),
    );
  }
  const opening = input.operation === "open";
  const holding = all.filter(
    (host) =>
      reachableTabs(host, input.threadId).length > 0 && (!opening || canOpenIn(host, input)),
  );
  const candidates =
    holding.length === 0 && opening ? all.filter((host) => !isStudioWindow(host)) : holding;
  if (candidates.length === 0) {
    return Effect.fail(
      opening
        ? new StudioAutomationError({
            reason: "no-host",
            message:
              "No main Hub window is connected to add a Studio tab for this thread. Ask the user to open The Hub, or to use a Studio window with this thread.",
          })
        : new StudioAutomationError({
            reason: "not-open",
            message: "This thread has no Studio tab open. Call studio_open_app first.",
          }),
    );
  }
  const last = candidates.find(
    (host) =>
      host.clientId === lastUsed?.clientId &&
      host.connectionId === lastUsed.connectionId &&
      reachableTabs(host, input.threadId).length > 0,
  );
  return Effect.succeed(
    last ?? candidates.reduce((best, host) => (prefers(host, best) ? host : best)),
  );
};

/** The host's status with the opened tab in it, so a command right after an open finds it. */
const withOpenedTab = (status: StudioHostStatus | null, tab: StudioTabStatus): StudioHostStatus => {
  const tabs = status?.tabs ?? [];
  return {
    ...status,
    focused: status?.focused ?? false,
    tabs: tabs.some((existing) => existing.tabId === tab.tabId)
      ? tabs.map((existing) => (existing.tabId === tab.tabId ? tab : existing))
      : [...tabs, tab],
  };
};

const withoutHost = (state: BrokerState, host: Host) => {
  const hosts = new Map(state.hosts);
  hosts.delete(host.clientId);
  const lastUsed = new Map(state.lastUsed);
  for (const [threadId, used] of state.lastUsed) {
    if (used.clientId === host.clientId && used.connectionId === host.connectionId) {
      lastUsed.delete(threadId);
    }
  }
  const pending = new Map(state.pending);
  const failed: Array<PendingRequest> = [];
  for (const [requestId, request] of state.pending) {
    if (request.clientId === host.clientId && request.connectionId === host.connectionId) {
      pending.delete(requestId);
      failed.push(request);
    }
  }
  return { state: { ...state, hosts, pending, lastUsed }, failed };
};

const failAll = (requests: ReadonlyArray<PendingRequest>) =>
  Effect.forEach(requests, (request) => Deferred.fail(request.deferred, disconnectedError()), {
    discard: true,
  });

export const make = Effect.gen(function* StudioAutomationBrokerMake() {
  const random = yield* SecureRandom.SecureRandom;
  const state = yield* SynchronizedRef.make<BrokerState>({
    hosts: new Map(),
    pending: new Map(),
    lastUsed: new Map(),
    connectSequence: 0,
    focusSequence: 0,
    requestSequence: 0,
  });

  const acquire = Effect.fn("StudioAutomationBroker.acquire")(function* (clientId: string) {
    const queue = yield* Queue.unbounded<StudioAutomationStreamEvent, Cause.Done>();
    const connectionId = yield* random.uuidV4();
    yield* Queue.offer(queue, { type: "connected", connectionId });
    const { host, replaced, failed } = yield* SynchronizedRef.modify(state, (current) => {
      const previous = current.hosts.get(clientId);
      const removed = previous
        ? withoutHost(current, previous)
        : { state: current, failed: NO_REQUESTS };
      const connectSequence = removed.state.connectSequence + 1;
      const host: Host = {
        clientId,
        connectionId,
        queue,
        connectOrder: connectSequence,
        focusOrder: 0,
        status: null,
      };
      const hosts = new Map(removed.state.hosts);
      hosts.set(clientId, host);
      return [
        { host, replaced: previous, failed: removed.failed },
        { ...removed.state, hosts, connectSequence },
      ] as const;
    });
    if (replaced) yield* Queue.shutdown(replaced.queue);
    yield* failAll(failed);
    return host;
  });

  const release = Effect.fn("StudioAutomationBroker.release")(function* (host: Host) {
    const failed = yield* SynchronizedRef.modify(state, (current) => {
      if (current.hosts.get(host.clientId)?.connectionId !== host.connectionId) {
        return [NO_REQUESTS, current] as const;
      }
      const removed = withoutHost(current, host);
      return [removed.failed, removed.state] as const;
    });
    yield* Queue.shutdown(host.queue);
    yield* failAll(failed);
  });

  const connect: StudioAutomationBroker["Service"]["connect"] = (input) =>
    Stream.unwrap(
      Effect.acquireRelease(acquire(input.clientId), release).pipe(
        Effect.map((host) => Stream.fromQueue(host.queue)),
      ),
    );

  const report: StudioAutomationBroker["Service"]["report"] = Effect.fn(
    "StudioAutomationBroker.report",
  )(function* (input) {
    yield* SynchronizedRef.update(state, (current) => {
      const host = current.hosts.get(input.clientId);
      if (!host || host.connectionId !== input.connectionId) return current;
      const focusSequence = current.focusSequence + (input.status.focused ? 1 : 0);
      const hosts = new Map(current.hosts);
      hosts.set(host.clientId, {
        ...host,
        status: input.status,
        focusOrder: input.status.focused ? focusSequence : host.focusOrder,
      });
      return { ...current, hosts, focusSequence };
    });
  });

  const respond: StudioAutomationBroker["Service"]["respond"] = Effect.fn(
    "StudioAutomationBroker.respond",
  )(function* (input) {
    const request = yield* SynchronizedRef.modify(state, (current) => {
      const entry = current.pending.get(input.requestId);
      if (
        !entry ||
        entry.clientId !== input.clientId ||
        entry.connectionId !== input.connectionId
      ) {
        return [undefined, current] as const;
      }
      const pending = new Map(current.pending);
      pending.delete(input.requestId);
      // An open answers with the opened tab, which the window's throttled report sends later;
      // record it now so a command right after the open finds the app.
      const opened =
        entry.operation === "open" && input.ok ? decodeTabStatus(input.result) : Option.none();
      const host = current.hosts.get(entry.clientId);
      if (Option.isNone(opened) || host?.connectionId !== entry.connectionId) {
        return [entry, { ...current, pending }] as const;
      }
      const hosts = new Map(current.hosts);
      hosts.set(host.clientId, { ...host, status: withOpenedTab(host.status, opened.value) });
      return [entry, { ...current, pending, hosts }] as const;
    });
    if (!request) return;
    if (input.ok) {
      yield* Deferred.succeed(request.deferred, input.result);
    } else {
      yield* Deferred.fail(
        request.deferred,
        new StudioAutomationError({
          reason: "app-error",
          message: input.error ?? "Studio couldn't do that, and didn't say why.",
        }),
      );
    }
  });

  const invoke: StudioAutomationBroker["Service"]["invoke"] = Effect.fn(
    "StudioAutomationBroker.invoke",
  )(function* (input) {
    const timeoutMs =
      input.timeoutMs ?? (input.operation === "open" ? OPEN_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
    const deferred = yield* Deferred.make<unknown, StudioAutomationError>();
    const requestId = yield* SynchronizedRef.modifyEffect(state, (current) =>
      Effect.gen(function* () {
        const host = yield* pickHost(
          current.hosts.values(),
          input,
          input.threadId === null ? undefined : current.lastUsed.get(input.threadId),
        );
        const tabs = reachableTabs(host, input.threadId);
        // The caller's own and shared tabs, never what another thread's tab shows.
        if (
          input.expectAppId !== undefined &&
          !tabs.some((tab) => tab.appId === input.expectAppId)
        ) {
          const expected = studioApp(input.expectAppId).name;
          const openAppId = tabs.find((tab) => tab.appId !== null)?.appId ?? null;
          return yield* new StudioAutomationError(
            openAppId === null
              ? {
                  reason: "not-open",
                  message: `Studio has no app open, not ${expected}. Call studio_open_app first.`,
                }
              : {
                  reason: "wrong-app",
                  message: `${studioApp(openAppId).name} is open, not ${expected}. Call studio_open_app first.`,
                },
          );
        }
        if (input.operation === "request" && !tabs.some((tab) => tab.api)) {
          const appId = tabs[0]?.appId;
          const name = appId ? studioApp(appId).name : "Studio";
          return yield* new StudioAutomationError({
            reason: "unsupported",
            message: `${name} in this Hub can't take agent commands yet (its version has no command API).`,
          });
        }
        let hostPending = 0;
        for (const request of current.pending.values()) {
          if (request.connectionId === host.connectionId) hostPending += 1;
        }
        if (hostPending >= MAX_PENDING_PER_HOST) {
          return yield* new StudioAutomationError({
            reason: "busy",
            message:
              "Studio has too many requests waiting in that window; nothing was sent. Wait a moment and retry.",
          });
        }
        const requestId = `studio-${current.requestSequence}`;
        const offered = yield* Queue.offer(host.queue, {
          type: "request",
          connectionId: host.connectionId,
          request: {
            requestId,
            operation: input.operation,
            threadId: input.threadId,
            ...(input.appId === undefined ? {} : { appId: input.appId }),
            ...(input.path === undefined ? {} : { path: input.path }),
            ...(input.method === undefined ? {} : { method: input.method }),
            ...(input.params === undefined ? {} : { params: input.params }),
            ...(input.saveTo === undefined ? {} : { saveTo: input.saveTo }),
            ...(input.expectAppId === undefined ? {} : { expectAppId: input.expectAppId }),
            ...(input.import === true ? { import: true } : {}),
            ...(input.attachment === undefined ? {} : { attachment: input.attachment }),
            ...(input.pack === undefined ? {} : { pack: input.pack }),
            timeoutMs,
          },
        });
        if (!offered) return yield* disconnectedError();
        const pending = new Map(current.pending);
        pending.set(requestId, {
          clientId: host.clientId,
          connectionId: host.connectionId,
          deferred,
          operation: input.operation,
        });
        const lastUsed = new Map(current.lastUsed);
        if (input.threadId !== null && input.operation !== "status") {
          lastUsed.set(input.threadId, {
            clientId: host.clientId,
            connectionId: host.connectionId,
          });
        }
        return [
          requestId,
          { ...current, pending, lastUsed, requestSequence: current.requestSequence + 1 },
        ] as const;
      }),
    );
    const removePending = SynchronizedRef.update(state, (current) => {
      if (!current.pending.has(requestId)) return current;
      const pending = new Map(current.pending);
      pending.delete(requestId);
      return { ...current, pending };
    });
    return yield* Deferred.await(deferred).pipe(
      Effect.timeoutOrElse({
        duration: timeoutMs + HOST_RESPONSE_GRACE_MS,
        orElse: () =>
          Effect.fail(
            new StudioAutomationError({
              reason: "timeout",
              message: `Studio didn't answer within ${Math.round(timeoutMs / 1000)} seconds.`,
            }),
          ),
      }),
      Effect.ensuring(removePending),
    );
  });

  const hosts: StudioAutomationBroker["Service"]["hosts"] = SynchronizedRef.get(state).pipe(
    Effect.map((current) =>
      [...current.hosts.values()].flatMap((host) => (host.status ? [host.status] : [])),
    ),
  );

  return StudioAutomationBroker.of({ connect, report, respond, invoke, hosts });
}).pipe(Effect.withSpan("StudioAutomationBroker.make"));

export const layer = Layer.effect(StudioAutomationBroker, make);
