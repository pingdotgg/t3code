/**
 * HomeWatcher - wakes Home about watched threads where no desktop renderer does. It polls with
 * Home's own fleet operations, diffs what it reads against the last pass, and reports the changes.
 * A watched thread is read by id; lists only find threads under `watchAll` and never end a watch.
 *
 * @module HomeWatcher
 */
import {
  type EnvironmentId,
  type FleetActor,
  type FleetRequest,
  FleetResults,
  type HomeWatchSet,
  type HomeWatchEvent,
  isHomeThreadId,
  watchedByAnyHome,
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadStatus,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as FleetBroker from "./FleetBroker.ts";
import { FleetService } from "./FleetServiceTag.ts";
import * as HomeService from "./HomeService.ts";

const POLL_INTERVAL = Duration.seconds(15);
/** One slow or half-open peer must not hold up a pass, so each read has its own limit. */
const READ_TIMEOUT = Duration.seconds(10);
const READ_CONCURRENCY = 4;
const PAGE_LIMIT = 100;
const MAX_PAGES = 10;
/** A `watchAll` thread missing from this many lists in a row is forgotten. */
const MISSING_LIMIT = 4;

type PendingRequestKind = "question" | "approval";
type WakeKind = Exclude<HomeWatchEvent["kind"], "ended">;

export interface WatchedThreadState {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  /** `${latestRunId}:${kind}`, so a new run or a new kind fires again. */
  readonly attention: string | null;
  /** The last run reported as completed, so each completion fires once. */
  readonly completedRunId: RunId | null;
  /** Set once a launch watch added after start-up has been compared with an empty state. */
  readonly launchSeen: boolean;
  /** Consecutive lists that did not show a thread found by `watchAll`. */
  readonly missing: number;
}

/** What a thread looked like when read. */
export interface ThreadSighting {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly status: OrchestratorMcpThreadStatus;
  readonly latestRunId: RunId | null;
  /** What a waiting thread is waiting for; absent when it has no pending request. */
  readonly pending: PendingRequestKind | undefined;
}

/**
 * What one read of a thread proved. `gone` is the environment saying the thread does not exist,
 * and `ended` is the thread's own detail saying it is archived or settled. Anything else, such as
 * a timeout, an offline peer or a missing entry, proves nothing and the thread keeps its state.
 */
export type ThreadRead =
  | { readonly kind: "seen"; readonly sighting: ThreadSighting; readonly ended: boolean }
  | { readonly kind: "gone" }
  | { readonly kind: "unread" };

export const watchKey = (environmentId: string, threadId: string) =>
  `${environmentId}\u0000${threadId}`;

/**
 * What each status tells Home. A waiting thread asks only when it has a pending request: waiting
 * on background work is not attention.
 */
const WAKE: Partial<
  Record<OrchestratorMcpThreadStatus, (pending: PendingRequestKind | undefined) => WakeKind | null>
> = {
  completed: () => "completed",
  failed: () => "failed",
  waiting: (pending) => pending ?? null,
};

const UNSEEN = { attention: null, completedRunId: null } as const;

/**
 * Compares what this pass read with the last pass and returns what Home should hear about. A first
 * sighting only sets a baseline, except a thread Home launched after start-up. A watched thread
 * ends only when its own read says so, after any wake-up that same read earned. A thread found by
 * `watchAll` keeps its state while lists do not show it, and is forgotten after a few lists that miss it.
 */
export function diffWatchedThreads(input: {
  readonly previous: ReadonlyMap<string, WatchedThreadState>;
  /** One entry per thread read this pass, keyed by `watchKey`. */
  readonly reads: ReadonlyMap<string, ThreadRead>;
  /** The environments whose list was read this pass. */
  readonly listed: ReadonlySet<EnvironmentId>;
  readonly home: HomeWatchSet;
  /** Watches that existed when the watcher started; only they are silently baselined. */
  readonly knownWatchKeys: ReadonlySet<string>;
  readonly labelFor: (environmentId: EnvironmentId) => string | undefined;
}): { readonly next: Map<string, WatchedThreadState>; readonly events: Array<HomeWatchEvent> } {
  const watches = new Map(
    input.home.watches.map((watch) => [watchKey(watch.environmentId, watch.threadId), watch]),
  );
  const next = new Map<string, WatchedThreadState>();
  const events: Array<HomeWatchEvent> = [];
  const eventFor = (
    kind: HomeWatchEvent["kind"],
    state: Pick<WatchedThreadState, "environmentId" | "threadId" | "title">,
  ): HomeWatchEvent => {
    const label = input.labelFor(state.environmentId);
    return {
      environmentId: state.environmentId,
      threadId: state.threadId,
      title: state.title.slice(0, 300),
      ...(label === undefined ? {} : { environmentLabel: label.slice(0, 200) }),
      kind,
    };
  };

  const observe = (key: string, sighting: ThreadSighting, ended: boolean) => {
    const fresh = watches.get(key)?.reason === "launched" && !input.knownWatchKeys.has(key);
    const seen = input.previous.get(key);
    const prior = fresh && seen?.launchSeen !== true ? UNSEEN : seen;
    const kind = WAKE[sighting.status]?.(sighting.pending) ?? null;
    const run = sighting.latestRunId;
    const completedNow =
      kind === "completed" && run !== null && run !== (prior?.completedRunId ?? null);
    const attention = kind === null || kind === "completed" ? null : `${run ?? ""}:${kind}`;
    const state: WatchedThreadState = {
      environmentId: sighting.environmentId,
      threadId: sighting.threadId,
      title: sighting.title,
      attention,
      completedRunId: completedNow ? run : (prior?.completedRunId ?? null),
      launchSeen: fresh,
      missing: 0,
    };
    next.set(key, state);
    const woke =
      prior !== undefined &&
      kind !== null &&
      (kind === "completed" ? completedNow : attention !== prior.attention);
    if (woke) events.push(eventFor(kind, state));
    if (ended) events.push(eventFor("ended", state));
  };

  for (const [key, watch] of watches) {
    if (isHomeThreadId(watch.threadId)) continue;
    const read = input.reads.get(key);
    const seen = input.previous.get(key);
    if (read?.kind === "seen") observe(key, read.sighting, read.ended);
    else if (read?.kind === "gone") {
      // A watch added after start-up may arrive before its thread does.
      if (seen !== undefined || input.knownWatchKeys.has(key))
        events.push(
          eventFor(
            "ended",
            seen ?? { environmentId: watch.environmentId, threadId: watch.threadId, title: "" },
          ),
        );
    } else if (seen !== undefined) next.set(key, seen);
  }

  if (!input.home.watchAll) return { next, events };

  for (const [key, read] of input.reads) {
    if (watches.has(key) || read.kind !== "seen") continue;
    observe(key, read.sighting, false);
  }
  for (const [key, seen] of input.previous) {
    if (next.has(key) || watches.has(key)) continue;
    if (input.reads.get(key)?.kind === "unread" || !input.listed.has(seen.environmentId))
      next.set(key, seen);
    else if (seen.missing + 1 < MISSING_LIMIT)
      next.set(key, { ...seen, missing: seen.missing + 1 });
  }
  return { next, events };
}

interface WatcherState {
  readonly homeThreadId: ThreadId | null;
  readonly knownWatchKeys: ReadonlySet<string>;
  readonly previous: ReadonlyMap<string, WatchedThreadState>;
}

const IDLE: WatcherState = { homeThreadId: null, knownWatchKeys: new Set(), previous: new Map() };

const decodeThreadList = Schema.decodeUnknownEffect(FleetResults["threads.list"]);
const decodeThreadRead = Schema.decodeUnknownEffect(FleetResults["threads.read"]);
const decodeRequestList = Schema.decodeUnknownEffect(FleetResults["requests.list"]);

const isMcpFailure = Schema.is(OrchestratorMcpFailure);

const UNREAD: ThreadRead = { kind: "unread" };

const make = Effect.gen(function* () {
  const home = yield* HomeService.HomeService;
  const config = yield* ServerConfig.ServerConfig;
  // The desktop renderer watches on a desktop server.
  if (!home.available || config.mode === "desktop") return;
  const settings = yield* ServerSettings.ServerSettingsService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const fleet = yield* FleetService;
  const broker = yield* FleetBroker.FleetBroker;
  const state = yield* Ref.make(IDLE);

  const localEnvironmentId = yield* environment.getEnvironmentId;

  const call = (actor: FleetActor, environmentId: EnvironmentId, request: FleetRequest) =>
    environmentId === localEnvironmentId
      ? fleet.execute({ actor, request })
      : broker.invoke(
          environmentId,
          { actor, request },
          { runtimeMode: "full-access", interactionMode: "default" },
        );

  const pendingRequest = Effect.fn("HomeWatcher.pendingRequest")(function* (
    actor: FleetActor,
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) {
    const result = yield* call(actor, environmentId, {
      op: "requests.list",
      input: { threadId },
    }).pipe(Effect.flatMap(decodeRequestList));
    if ((result.approvalRequestIds ?? []).length > 0) return "approval" as const;
    return result.requestIds.length > 0 ? ("question" as const) : undefined;
  });

  /** A read that cannot be trusted this pass is `unread`, whatever went wrong. */
  const settleRead = <E>(
    read: Effect.Effect<ThreadRead, E>,
    context: { readonly environmentId: EnvironmentId; readonly threadId?: ThreadId },
  ) =>
    read.pipe(
      Effect.timeout(READ_TIMEOUT),
      Effect.catch((cause) =>
        context.threadId !== undefined && isMcpFailure(cause) && cause.code === "thread_not_found"
          ? Effect.succeed<ThreadRead>({ kind: "gone" })
          : Effect.logDebug("Home watcher could not read", { ...context, cause }).pipe(
              Effect.as(UNREAD),
            ),
      ),
    );

  const readWatched = Effect.fn("HomeWatcher.readWatched")(function* (
    actor: FleetActor,
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) {
    const { thread } = yield* call(actor, environmentId, {
      op: "threads.read",
      input: { threadId, limit: 1, runLimit: 1, maxCharsPerItem: 1 },
    }).pipe(Effect.flatMap(decodeThreadRead));
    if (thread.relationshipToParent === "subagent") return UNREAD;
    const pending =
      thread.status === "waiting" && thread.pendingRequestCount > 0
        ? yield* pendingRequest(actor, environmentId, threadId)
        : undefined;
    return {
      kind: "seen",
      ended: thread.archived || thread.settled,
      sighting: {
        environmentId,
        threadId,
        title: thread.title,
        status: thread.status,
        latestRunId: thread.latestRunId,
        pending,
      },
    } satisfies ThreadRead;
  });

  /** The unsettled threads one environment lists that no watch names, ready for a diff. */
  const readListed = Effect.fn("HomeWatcher.readListed")(function* (
    actor: FleetActor,
    environmentId: EnvironmentId,
    watched: ReadonlySet<string>,
  ) {
    const found = yield* Effect.gen(function* () {
      const threads = [];
      let cursor: number | undefined;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const result = yield* call(actor, environmentId, {
          op: "threads.list",
          input: { settled: false, includeSubagents: false, limit: PAGE_LIMIT, cursor },
        }).pipe(Effect.flatMap(decodeThreadList));
        threads.push(...result.threads);
        if (result.nextCursor === null) break;
        cursor = result.nextCursor;
      }
      return threads;
    }).pipe(
      Effect.timeout(READ_TIMEOUT),
      Effect.map((threads) =>
        threads.filter(
          (item) =>
            !isHomeThreadId(item.threadId) &&
            item.relationshipToParent !== "subagent" &&
            !watched.has(watchKey(environmentId, item.threadId)),
        ),
      ),
      Effect.catch((cause) =>
        Effect.logDebug("Home watcher could not list", { environmentId, cause }).pipe(
          Effect.as(null),
        ),
      ),
    );
    if (found === null) return null;
    // Only a waiting thread's requests say whether it wants the user.
    const reads = yield* Effect.forEach(
      found,
      (item) =>
        settleRead(
          Effect.gen(function* () {
            const pending =
              item.status === "waiting"
                ? yield* pendingRequest(actor, environmentId, item.threadId)
                : undefined;
            return {
              kind: "seen",
              ended: false,
              sighting: {
                environmentId,
                threadId: item.threadId,
                title: item.title,
                status: item.status,
                latestRunId: item.latestRunId,
                pending,
              },
            } satisfies ThreadRead;
          }),
          { environmentId },
        ).pipe(Effect.map((read) => [watchKey(environmentId, item.threadId), read] as const)),
      { concurrency: READ_CONCURRENCY },
    );
    return reads;
  });

  const pass = Effect.gen(function* () {
    // Every Home's watches are read once; HomeService.report wakes each Home for its own.
    const homeSettings = watchedByAnyHome((yield* settings.getSettings).homes);
    const homeThreadId = homeSettings.threadId;
    if (homeThreadId === null) return yield* Ref.set(state, IDLE);
    const last = yield* Ref.get(state);
    // A Home turned on, off or started fresh while another stays on keeps the others' state.
    const sameHome = last.homeThreadId !== null;
    const knownWatchKeys = sameHome
      ? last.knownWatchKeys
      : new Set(homeSettings.watches.map((watch) => watchKey(watch.environmentId, watch.threadId)));
    const previous = sameHome ? last.previous : new Map<string, WatchedThreadState>();
    if (!homeSettings.watchAll && homeSettings.watches.length === 0)
      return yield* Ref.set(state, { homeThreadId, knownWatchKeys, previous: new Map() });

    const actor: FleetActor = { environmentId: localEnvironmentId, threadId: homeThreadId };
    const reach = yield* broker.reach;
    const labels = new Map(
      reach.environments.map((candidate) => [candidate.environmentId, candidate.label]),
    );
    labels.set(localEnvironmentId, (yield* environment.getDescriptor).label);

    const reads = new Map<string, ThreadRead>();
    const listed = new Set<EnvironmentId>();
    const watches = homeSettings.watches.filter((watch) => !isHomeThreadId(watch.threadId));
    const watched = new Set(watches.map((watch) => watchKey(watch.environmentId, watch.threadId)));

    const watchReads = yield* Effect.forEach(
      watches,
      (watch) =>
        settleRead(readWatched(actor, watch.environmentId, watch.threadId), watch).pipe(
          Effect.map((read) => [watchKey(watch.environmentId, watch.threadId), read] as const),
        ),
      { concurrency: READ_CONCURRENCY },
    );
    for (const [key, read] of watchReads) reads.set(key, read);

    if (homeSettings.watchAll) {
      const environmentIds = new Set([
        localEnvironmentId,
        ...reach.environments.map((candidate) => candidate.environmentId),
      ]);
      const lists = yield* Effect.forEach(
        environmentIds,
        (environmentId) =>
          readListed(actor, environmentId, watched).pipe(
            Effect.map((entries) => [environmentId, entries] as const),
          ),
        { concurrency: READ_CONCURRENCY },
      );
      for (const [environmentId, entries] of lists) {
        if (entries === null) continue;
        listed.add(environmentId);
        for (const [key, read] of entries) reads.set(key, read);
      }
    }

    const { next, events } = diffWatchedThreads({
      previous,
      reads,
      listed,
      home: homeSettings,
      knownWatchKeys,
      labelFor: (environmentId) => labels.get(environmentId),
    });
    // The new state counts only once Home has heard, so a failed report is sent again.
    if (events.length > 0) yield* home.report({ events });
    yield* Ref.set(state, { homeThreadId, knownWatchKeys, previous: next });
  }).pipe(Effect.catchCause((cause) => Effect.logWarning("Home watcher pass failed", { cause })));

  yield* pass.pipe(Effect.repeat(Schedule.spaced(POLL_INTERVAL)), Effect.forkScoped);
});

/** Polls the fleet for watched threads on a headless Home server. */
export const layer = Layer.effectDiscard(make);
