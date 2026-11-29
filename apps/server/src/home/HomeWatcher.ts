/**
 * HomeWatcher - wakes Home about watched threads where no desktop renderer does. It polls thread
 * lists with Home's own fleet operations, diffs them against the last pass, and reports the changes.
 *
 * @module HomeWatcher
 */
import {
  type EnvironmentId,
  type FleetActor,
  type FleetRequest,
  FleetResults,
  type HomeSettings,
  type HomeWatchEvent,
  isHomeThreadId,
  type OrchestratorMcpThreadListItem,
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
const READ_CONCURRENCY = 4;
const PAGE_LIMIT = 100;
/** More pages than this is a fleet this poll cannot see whole, so it never ends a thread. */
const MAX_PAGES = 10;

type AttentionKind = "failed" | "question" | "approval";
type PendingRequestKind = "question" | "approval";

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
}

/** What one environment's thread list showed. An incomplete list cannot prove a thread gone. */
export interface EnvironmentRead {
  readonly threads: ReadonlyArray<OrchestratorMcpThreadListItem>;
  readonly complete: boolean;
}

export const watchKey = (environmentId: string, threadId: string) =>
  `${environmentId}\u0000${threadId}`;

/**
 * The statuses that ask for the user, and what each asks. A waiting thread asks only when it has a
 * pending request: waiting on background work is not attention.
 */
const ATTENTION: Partial<
  Record<
    OrchestratorMcpThreadStatus,
    (pending: PendingRequestKind | undefined) => AttentionKind | null
  >
> = {
  failed: () => "failed",
  waiting: (pending) => pending ?? null,
};

const UNSEEN = { attention: null, completedRunId: null } as const;

/** The threads in `reads` that Home is told about. Home's own threads and subagents never are. */
function watchedThreads(home: HomeSettings, reads: ReadonlyMap<EnvironmentId, EnvironmentRead>) {
  const watches = new Set(
    home.watches.map((watch) => watchKey(watch.environmentId, watch.threadId)),
  );
  return [...reads].flatMap(([environmentId, read]) =>
    read.threads.flatMap((item) => {
      const key = watchKey(environmentId, item.threadId);
      const skip =
        isHomeThreadId(item.threadId) ||
        item.relationshipToParent === "subagent" ||
        (!home.watchAll && !watches.has(key));
      return skip ? [] : [{ key, environmentId, item }];
    }),
  );
}

/**
 * Compares the threads Home watches with the last pass and returns what Home should hear about.
 * A first sighting only sets a baseline, except a thread Home launched after start-up. An
 * environment that was not read keeps its last state, and so does one read only in part.
 */
export function diffWatchedThreads(input: {
  readonly previous: ReadonlyMap<string, WatchedThreadState>;
  readonly reads: ReadonlyMap<EnvironmentId, EnvironmentRead>;
  /** What each waiting thread is waiting for; absent when it has no pending request. */
  readonly pending: ReadonlyMap<string, PendingRequestKind>;
  readonly home: HomeSettings;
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

  for (const { key, environmentId, item } of watchedThreads(input.home, input.reads)) {
    const fresh = watches.get(key)?.reason === "launched" && !input.knownWatchKeys.has(key);
    const seen = input.previous.get(key);
    const prior = fresh && seen?.launchSeen !== true ? UNSEEN : seen;
    const kind = ATTENTION[item.status]?.(input.pending.get(key)) ?? null;
    const attention = kind === null ? null : `${item.latestRunId ?? ""}:${kind}`;
    const completedNow =
      item.status === "completed" &&
      item.latestRunId !== null &&
      item.latestRunId !== (prior?.completedRunId ?? null);
    const state: WatchedThreadState = {
      environmentId,
      threadId: item.threadId,
      title: item.title,
      attention,
      completedRunId: completedNow ? item.latestRunId : (prior?.completedRunId ?? null),
      launchSeen: fresh,
    };
    next.set(key, state);
    if (prior === undefined) continue;
    if (kind !== null && attention !== prior.attention) events.push(eventFor(kind, state));
    else if (completedNow) events.push(eventFor("completed", state));
  }

  const present = new Set(
    [...input.reads].flatMap(([environmentId, read]) =>
      read.threads.map((item) => watchKey(environmentId, item.threadId)),
    ),
  );
  for (const key of new Set([...watches.keys(), ...input.previous.keys()])) {
    if (present.has(key)) continue;
    const watch = watches.get(key);
    // A thread nobody watches any more is forgotten.
    if (watch === undefined && !input.home.watchAll) continue;
    const seen = input.previous.get(key);
    const environmentId = watch?.environmentId ?? seen?.environmentId;
    if (environmentId === undefined) continue;
    const read = input.reads.get(environmentId);
    // An unread or partly read environment proves nothing about this thread.
    if (read === undefined || !read.complete) {
      if (seen !== undefined) next.set(key, seen);
      continue;
    }
    // Under watchAll alone, a vanished thread has no watch to end.
    if (watch === undefined) continue;
    // A watch added after start-up may arrive before its thread does.
    if (seen === undefined && !input.knownWatchKeys.has(key)) continue;
    events.push(eventFor("ended", seen ?? { environmentId, threadId: watch.threadId, title: "" }));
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
const decodeRequestList = Schema.decodeUnknownEffect(FleetResults["requests.list"]);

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

  const readEnvironment = Effect.fn("HomeWatcher.readEnvironment")(function* (
    actor: FleetActor,
    environmentId: EnvironmentId,
  ) {
    const threads: Array<OrchestratorMcpThreadListItem> = [];
    let cursor: number | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const result = yield* call(actor, environmentId, {
        op: "threads.list",
        input: { settled: false, includeSubagents: false, limit: PAGE_LIMIT, cursor },
      }).pipe(Effect.flatMap(decodeThreadList));
      threads.push(...result.threads);
      if (result.nextCursor === null) return { threads, complete: true };
      cursor = result.nextCursor;
    }
    return { threads, complete: false };
  });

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

  const pass = Effect.gen(function* () {
    const { home: homeSettings } = yield* settings.getSettings;
    const homeThreadId = homeSettings.threadId;
    if (homeThreadId === null) return yield* Ref.set(state, IDLE);
    const last = yield* Ref.get(state);
    const sameHome = last.homeThreadId === homeThreadId;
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

    const environmentIds = new Set([
      localEnvironmentId,
      ...homeSettings.watches.map((watch) => watch.environmentId),
      ...(homeSettings.watchAll
        ? reach.environments.map((candidate) => candidate.environmentId)
        : []),
    ]);
    const listed = yield* Effect.forEach(
      environmentIds,
      (environmentId) =>
        readEnvironment(actor, environmentId).pipe(
          Effect.map((read) => [environmentId, read] as const),
          Effect.catch((cause) =>
            Effect.logDebug("Home watcher could not read an environment", {
              environmentId,
              cause,
            }).pipe(Effect.as(null)),
          ),
        ),
      { concurrency: READ_CONCURRENCY },
    );
    const reads = new Map(listed.filter((entry) => entry !== null));

    // Only a waiting thread's requests say whether it wants the user.
    const waiting = watchedThreads(homeSettings, reads).filter(
      ({ item }) => item.status === "waiting",
    );
    const checked = yield* Effect.forEach(
      waiting,
      ({ key, environmentId, item }) =>
        pendingRequest(actor, environmentId, item.threadId).pipe(
          Effect.map((kind) => ({ key, environmentId, kind, failed: false })),
          Effect.catch((cause) =>
            Effect.logDebug("Home watcher could not read a thread's requests", {
              environmentId,
              threadId: item.threadId,
              cause,
            }).pipe(Effect.as({ key, environmentId, kind: undefined, failed: true })),
          ),
        ),
      { concurrency: READ_CONCURRENCY },
    );
    // A thread whose requests could not be read leaves its whole environment unread this pass.
    for (const entry of checked) if (entry.failed) reads.delete(entry.environmentId);
    const pending = new Map<string, PendingRequestKind>();
    for (const entry of checked) if (entry.kind !== undefined) pending.set(entry.key, entry.kind);

    const { next, events } = diffWatchedThreads({
      previous,
      reads,
      pending,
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
