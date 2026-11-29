import {
  PluginCardError,
  type PluginDispatchReadiness,
  type PluginRun,
  type PluginRunMessage,
  type PluginRunSessionsInput,
  type PluginRunSessionsPage,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { PluginCardSourceServices } from "../core/PluginCardSource.ts";
import { PluginThreadIndex } from "../core/PluginThreadIndex.ts";
import { listLiveInitiatives } from "../dispatch/liveRegistry.ts";
import { isInitiativeSlug, isRegistryFileName, spendOf } from "../live/dispatchLiveSummary.ts";
import { locateDp, runDpJson } from "./dpCommand.ts";
import {
  decodePairDigest,
  decodePairStatus,
  parseLastCheckIn,
  type PairRecord,
} from "./pairStatus.ts";
import { buildPluginRun, roleSessions, type BuildPluginRunInput } from "./runState.ts";

const QUIET_PERIOD = "250 millis";
const DIGEST_INTERVAL_NS = 60_000_000_000n;
const CLOSED_RETENTION_MS = 24 * 60 * 60 * 1000;
const CHECK_IN_TAIL_BYTES = 4 * 1024;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;

export interface RunsQueueView {
  readonly messagesFor: (slug: string) => Effect.Effect<ReadonlyArray<PluginRunMessage>>;
  readonly changes: Stream.Stream<void>;
  readonly nudge: (slug: string) => Effect.Effect<void>;
}

export interface RunsReadinessView {
  readonly current: Effect.Effect<PluginDispatchReadiness>;
  readonly changes: Stream.Stream<void>;
}

export interface RunsSource {
  readonly snapshot: Effect.Effect<{
    readonly runs: ReadonlyArray<PluginRun>;
    readonly dispatch: PluginDispatchReadiness;
  }>;
  readonly changes: Stream.Stream<void>;
  readonly sessions: (
    input: PluginRunSessionsInput,
  ) => Effect.Effect<PluginRunSessionsPage, PluginCardError>;
  readonly hasRun: (
    slug: string,
  ) => Effect.Effect<{ readonly exists: boolean; readonly closed: boolean }>;
}

interface ObservedPair {
  readonly record: PairRecord;
  readonly digestPending: boolean;
  readonly registry: BuildPluginRunInput["registry"];
  readonly lastCheckIn: BuildPluginRunInput["lastCheckIn"];
}

interface Digest {
  readonly nextAt: bigint;
  readonly flags: BuildPluginRunInput["flags"];
  readonly incompatible: string | null;
}

interface SourceState {
  readonly connection: {
    readonly path: string | null;
    readonly version: string | null;
    readonly executable: string | null;
  } | null;
  readonly pairs: ReadonlyMap<string, ObservedPair>;
  readonly digests: ReadonlyMap<string, Digest>;
  readonly statusIncompatible: string | null;
}

type RefreshSignal = "file" | "readiness" | "digest";
type WatchFilter = (name: string, event: FileSystem.WatchEvent) => boolean;
type DirectoryIdentity = { readonly device: bigint; readonly inode: bigint | null };

const isRetained = (record: PairRecord, now: number) =>
  record.state !== "closed" ||
  (record.closedAt !== null && Date.parse(record.closedAt) >= now - CLOSED_RETENTION_MS);

const NO_PAIRS: ReadonlyMap<string, ObservedPair> = new Map();
const withIncompatibility = (
  dispatch: PluginDispatchReadiness,
  detail: string | null,
): PluginDispatchReadiness =>
  detail === null
    ? dispatch
    : {
        ...dispatch,
        dp: { ...dispatch.dp, status: "incompatible", detail },
        steering: { available: false, reason: "dp-incompatible" },
      };

export const makeRunsSource = Effect.fn("DispatchRuns.makeSource")(function* (options: {
  readonly initiativesRoot: string;
  readonly queue: RunsQueueView;
  readonly readiness: RunsReadinessView;
}): Effect.fn.Return<RunsSource, never, PluginCardSourceServices | Scope.Scope> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const index = yield* PluginThreadIndex;
  const scope = yield* Scope.Scope;
  const services = yield* Effect.context<PluginCardSourceServices>();
  const permit = yield* Semaphore.make(1);
  const state = yield* Ref.make<SourceState>({
    connection: null,
    pairs: new Map(),
    digests: new Map(),
    statusIncompatible: null,
  });
  const threads = new Map<string, ThreadId>();
  const unmapped = new Set<string>();
  let mappingGeneration = 0;
  const diskEvents = yield* Queue.sliding<void>(1);
  // The first subscriber may arrive while the live state is building its initial snapshot.
  const signals = yield* PubSub.sliding<void>({ capacity: 1, replay: 1 });
  const digestDeadline = yield* SubscriptionRef.make<bigint | null>(null);
  const root = path.resolve(options.initiativesRoot);
  const pairsDir = path.join(root, ".pairs");
  const liveDir = path.join(root, ".live");
  const watchers = new Map<
    string,
    {
      readonly identity: DirectoryIdentity;
      readonly fiber: Fiber.Fiber<void>;
      readonly filter: { accept: WatchFilter };
    }
  >();

  const directoryIdentity = (dir: string) =>
    fs.stat(dir).pipe(
      Effect.map((info) =>
        info.type === "Directory" ? { device: info.dev, inode: Option.getOrNull(info.ino) } : null,
      ),
      Effect.orElseSucceed(() => null),
    );

  const watch = Effect.fn("DispatchRuns.watchDirectory")(function* (
    dir: string,
    accept: WatchFilter,
    knownIdentity?: DirectoryIdentity,
  ) {
    const identity = knownIdentity ?? (yield* directoryIdentity(dir));
    const existing = watchers.get(dir);
    if (existing !== undefined) {
      // A directory watch follows its inode even after the directory moves away.
      if (Equal.equals(identity, existing.identity) && existing.fiber.pollUnsafe() === undefined) {
        existing.filter.accept = accept;
        return true;
      }
      watchers.delete(dir);
      yield* Fiber.interrupt(existing.fiber);
    }
    if (identity === null) return false;
    const filter = { accept };
    const ready = yield* Deferred.make<void>();
    const fiber = yield* fs
      .watch(dir, {
        onReady: () => {
          Deferred.doneUnsafe(ready, Effect.void);
        },
      })
      .pipe(
        Stream.filter((event) => filter.accept(path.basename(event.path), event)),
        Stream.runForEach(() => Queue.offer(diskEvents, undefined)),
        Effect.ignoreCause({ log: true }),
        Effect.ensuring(Deferred.succeed(ready, undefined)),
        Effect.forkIn(scope),
      );
    watchers.set(dir, { identity, fiber, filter });
    yield* Deferred.await(ready);
    return true;
  });

  const syncWatchers = Effect.fn("DispatchRuns.syncWatchers")(function* () {
    const wanted = new Set<string>();
    const keep = (dir: string, accept: WatchFilter, identity?: DirectoryIdentity) => {
      wanted.add(dir);
      return watch(dir, accept, identity);
    };
    const entryChanged =
      (child: string): WatchFilter =>
      (name, event) =>
        name === child && event._tag !== "Update";

    let ancestor = root;
    let child = root;
    let identity = yield* directoryIdentity(ancestor);
    while (identity === null) {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) break;
      child = ancestor;
      ancestor = parent;
      identity = yield* directoryIdentity(ancestor);
    }
    if (ancestor !== root) {
      yield* keep(ancestor, entryChanged(path.basename(child)), identity ?? undefined);
      // The next directory can appear before the parent watch is installed.
      if ((yield* directoryIdentity(child)) !== null) yield* Queue.offer(diskEvents, undefined);
    } else {
      const parent = path.dirname(root);
      if (parent !== root) yield* keep(parent, entryChanged(path.basename(root)));
      yield* keep(
        root,
        (name, event) => (name === ".pairs" || name === ".live") && event._tag !== "Update",
        identity ?? undefined,
      );
      if (
        yield* keep(pairsDir, (name, event) => isInitiativeSlug(name) && event._tag !== "Update")
      ) {
        const names = yield* fs.readDirectory(pairsDir).pipe(Effect.orElseSucceed(() => []));
        for (const name of names.filter(isInitiativeSlug)) {
          const dir = path.join(pairsDir, name);
          yield* keep(dir, (file) => file === "record.json" || file === "checkins.md");
        }
      }
      yield* keep(liveDir, isRegistryFileName);
    }
    for (const [dir, { fiber }] of watchers) {
      if (wanted.has(dir)) continue;
      watchers.delete(dir);
      yield* Fiber.interrupt(fiber);
    }
  });

  const readCheckIn = Effect.fn("DispatchRuns.readCheckIn")(
    function* (slug: string) {
      const file = yield* fs.open(path.join(pairsDir, slug, "checkins.md"));
      const { size } = yield* file.stat;
      // The preceding byte distinguishes a line at the cutoff from a truncated line.
      const length = Math.min(Number(size), CHECK_IN_TAIL_BYTES + 1);
      const position = size - BigInt(length);
      const bytes = yield* file.readAlloc(length, { position });
      if (Option.isNone(bytes)) return null;
      let start = 0;
      if (size > BigInt(CHECK_IN_TAIL_BYTES)) {
        const lineBreak = bytes.value.indexOf(0x0a);
        if (lineBreak === -1) return null;
        start = lineBreak + 1;
      }
      return parseLastCheckIn(new TextDecoder().decode(bytes.value.subarray(start)));
    },
    Effect.scoped,
    Effect.orElseSucceed(() => null),
  );

  const threadForSession = Effect.fn("DispatchRuns.threadForSession")(function* (
    sessionId: string,
  ) {
    const cached = threads.get(sessionId);
    if (cached !== undefined) return cached;
    if (unmapped.has(sessionId)) return null;
    const generation = mappingGeneration;
    const thread = yield* index.threadForClaudeSession(sessionId);
    if (thread !== null) threads.set(sessionId, thread);
    // A mapping change during the lookup can make this null already stale.
    else if (generation === mappingGeneration) unmapped.add(sessionId);
    return thread;
  });

  const readRecords = Effect.fn("DispatchRuns.readRecords")(function* (
    executable: string,
    previous: SourceState,
    reconnected: boolean,
  ) {
    const read = yield* runDpJson(
      executable,
      ["pair", "status", "--all", "--json"],
      decodePairStatus,
    );
    const now = yield* Clock.currentTimeMillis;
    const records =
      read.kind === "ok" ? read.value : [...previous.pairs.values()].map(({ record }) => record);
    const entries = new Map((yield* listLiveInitiatives(root)).map((entry) => [entry.slug, entry]));
    const pairs = new Map<string, ObservedPair>();
    const changedSlugs = new Set<string>();
    for (const record of records.toSorted((left, right) =>
      left.slug < right.slug ? -1 : left.slug > right.slug ? 1 : 0,
    )) {
      const { slug } = record;
      if (!isInitiativeSlug(slug)) continue;
      const prior = previous.pairs.get(slug);
      const updated = prior?.record.updatedAt !== record.updatedAt;
      const changed = updated || !Equal.equals(prior?.record, record);
      const retained = isRetained(record, now);
      if (read.kind === "ok" && changed && (retained || prior !== undefined))
        changedSlugs.add(slug);
      if (retained && changed) {
        for (const role of ["driver", "supervisor"] as const) {
          for (const { sessionId } of roleSessions(record, role))
            yield* threadForSession(sessionId);
        }
      }
      const entry = retained ? entries.get(slug) : undefined;
      let registry: ObservedPair["registry"] = null;
      if (entry !== undefined) {
        const spend = spendOf(entry);
        registry = {
          reportedCostUsd: spend.usd,
          costState: spend.state,
          touched: Option.getOrNull(Option.map(DateTime.make(entry.touched), DateTime.formatIso)),
        };
      }
      const retryIncompatible = reconnected && previous.digests.get(slug)?.incompatible != null;
      pairs.set(slug, {
        record,
        digestPending:
          record.state !== "closed" &&
          (updated || prior?.digestPending === true || retryIncompatible),
        registry,
        lastCheckIn: retained ? yield* readCheckIn(slug) : null,
      });
    }
    return {
      pairs,
      changedSlugs,
      statusIncompatible:
        read.kind === "ok"
          ? null
          : read.kind === "incompatible"
            ? read.detail
            : previous.statusIncompatible,
    };
  });

  const updateDigests = Effect.fn("DispatchRuns.updateDigests")(function* (
    executable: string,
    current: SourceState,
  ) {
    const now = yield* Clock.monotonicTimeNanos;
    const digests = new Map(
      [...current.digests].filter(
        ([slug, digest]) => current.pairs.has(slug) || digest.nextAt > now,
      ),
    );
    const pairs = new Map(current.pairs);
    let deadline: bigint | null = null;
    for (const [slug, pair] of pairs) {
      if (!pair.digestPending) continue;
      const prior = digests.get(slug);
      const due = prior?.nextAt;
      if (due !== undefined && (yield* Clock.monotonicTimeNanos) < due) {
        if (deadline === null || due < deadline) deadline = due;
        continue;
      }
      if ((yield* options.readiness.current).dp.status !== "ok") break;
      const attemptedAt = yield* Clock.monotonicTimeNanos;
      const at = DateTime.formatIso(yield* DateTime.now);
      const read = yield* runDpJson(
        executable,
        ["pair", "digest", slug, "--json"],
        decodePairDigest,
      );
      digests.set(slug, {
        nextAt: attemptedAt + DIGEST_INTERVAL_NS,
        flags: read.kind === "ok" ? { flags: read.value.flags, at } : (prior?.flags ?? null),
        incompatible:
          read.kind === "ok"
            ? null
            : read.kind === "incompatible"
              ? read.detail
              : (prior?.incompatible ?? null),
      });
      pairs.set(slug, { ...pair, digestPending: false });
    }
    yield* SubscriptionRef.set(digestDeadline, deadline);
    return { ...current, pairs, digests };
  });

  const refresh = Effect.fn("DispatchRuns.refresh")(function* (event?: RefreshSignal) {
    if (event === "file") yield* syncWatchers();
    let current = yield* Ref.get(state);
    let dispatch = yield* options.readiness.current;
    if (dispatch.dp.status !== "ok") {
      if (current.connection !== null) {
        yield* Ref.set(state, { ...current, connection: null });
        yield* SubscriptionRef.set(digestDeadline, null);
      }
      return { dispatch, pairs: NO_PAIRS, digests: current.digests };
    }

    const { path: dpPath, version } = dispatch.dp;
    const previous = current.connection;
    const reconnect =
      previous === null ||
      previous.path !== dpPath ||
      previous.version !== version ||
      (event === "readiness" && previous.executable === null);
    const executable = reconnect ? yield* locateDp : previous.executable;
    if (reconnect) current = { ...current, connection: { path: dpPath, version, executable } };
    if (executable === null) {
      if (reconnect) yield* Ref.set(state, current);
      return { dispatch, pairs: NO_PAIRS, digests: current.digests };
    }

    const reread =
      reconnect ||
      event === "file" ||
      (event === "readiness" && current.statusIncompatible !== null);
    let changedSlugs: Iterable<string> = [];
    if (reread) {
      const read = yield* readRecords(executable, current, reconnect);
      current = { ...current, pairs: read.pairs, statusIncompatible: read.statusIncompatible };
      changedSlugs = read.changedSlugs;
    }

    if (reread || event === "digest") {
      if (current.statusIncompatible === null) current = yield* updateDigests(executable, current);
      else yield* SubscriptionRef.set(digestDeadline, null);
      yield* Ref.set(state, current);
      dispatch = yield* options.readiness.current;
    }

    if (dispatch.dp.status === "ok") {
      let detail = current.statusIncompatible;
      if (detail === null) {
        for (const [slug, { incompatible }] of current.digests) {
          if (incompatible === null) continue;
          const pair = current.pairs.get(slug);
          if (pair !== undefined && pair.record.state !== "closed") {
            detail = incompatible;
            break;
          }
        }
      }
      dispatch = withIncompatibility(dispatch, detail);
    }
    if (dispatch.dp.status !== "ok") return { dispatch, pairs: NO_PAIRS, digests: current.digests };
    for (const slug of changedSlugs) yield* options.queue.nudge(slug);
    return { dispatch, pairs: current.pairs, digests: current.digests };
  });

  const snapshot = permit.withPermits(1)(
    Effect.gen(function* () {
      const { dispatch, pairs, digests } = yield* refresh();
      const now = yield* Clock.currentTimeMillis;
      const runs: Array<PluginRun> = [];
      for (const [slug, pair] of pairs) {
        const { record, registry, lastCheckIn } = pair;
        if (!isRetained(record, now)) continue;
        for (const role of ["driver", "supervisor"] as const) {
          const { sessionId } = record.roles[role];
          if (sessionId !== null) yield* threadForSession(sessionId);
        }
        runs.push(
          buildPluginRun({
            record,
            flags: digests.get(slug)?.flags ?? null,
            registry,
            lastCheckIn,
            threadForSession: (sessionId) => threads.get(sessionId) ?? null,
            messages: yield* options.queue.messagesFor(slug),
          }),
        );
      }
      return { runs, dispatch };
    }).pipe(Effect.provideContext(services)),
  );

  const sessions = Effect.fn("DispatchRuns.sessions")(
    function* (input: PluginRunSessionsInput) {
      const { pairs } = yield* refresh();
      const record = pairs.get(input.slug)?.record;
      if (record === undefined || !isRetained(record, yield* Clock.currentTimeMillis)) {
        return yield* new PluginCardError({ reason: "run-not-found" });
      }
      const limit = input.limit ?? DEFAULT_PAGE_SIZE;
      const pageSize = Number.isNaN(limit)
        ? DEFAULT_PAGE_SIZE
        : Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(limit)));
      const older = roleSessions(record, input.role).filter(
        ({ incarnation }) =>
          input.beforeIncarnation === undefined || incarnation < input.beforeIncarnation,
      );
      const sessions: PluginRunSessionsPage["sessions"] = yield* Effect.forEach(
        older.slice(0, pageSize),
        (session) =>
          threadForSession(session.sessionId).pipe(
            Effect.map((threadId) => ({ ...session, threadId })),
          ),
      );
      return {
        sessions,
        nextBeforeIncarnation:
          older.length > sessions.length ? (sessions.at(-1)?.incarnation ?? null) : null,
      };
    },
    (effect) => permit.withPermits(1)(Effect.provideContext(effect, services)),
  );

  const hasRun = Effect.fn("DispatchRuns.hasRun")(
    function* (slug: string) {
      const { pairs } = yield* refresh();
      const record = pairs.get(slug)?.record;
      const exists = record !== undefined && isRetained(record, yield* Clock.currentTimeMillis);
      return { exists, closed: exists && record.state === "closed" };
    },
    (effect) => permit.withPermits(1)(Effect.provideContext(effect, services)),
  );

  const trailingDigests = SubscriptionRef.changes(digestDeadline).pipe(
    Stream.changesWith((left, right) => left === right),
    Stream.switchMap((due) =>
      due === null
        ? Stream.empty
        : Stream.fromEffect(
            Clock.monotonicTimeNanos.pipe(
              Effect.flatMap((now) =>
                Effect.sleep(Math.max(0, Math.ceil(Number(due - now) / 1_000_000))),
              ),
            ),
          ),
    ),
  );

  yield* index.decisionMappingChanges.pipe(
    Stream.runForEach(() =>
      Effect.sync(() => {
        mappingGeneration += 1;
        unmapped.clear();
      }).pipe(Effect.andThen(PubSub.publish(signals, undefined))),
    ),
    Effect.forkIn(scope, { startImmediately: true }),
  );
  yield* syncWatchers();
  yield* Stream.mergeAll(
    [
      Stream.fromQueue(diskEvents).pipe(Stream.debounce(QUIET_PERIOD), Stream.as("file" as const)),
      options.readiness.changes.pipe(Stream.as("readiness" as const)),
      trailingDigests.pipe(Stream.as("digest" as const)),
    ],
    { concurrency: "unbounded" },
  ).pipe(
    Stream.runForEach((event) =>
      permit
        .withPermits(1)(refresh(event))
        .pipe(Effect.andThen(PubSub.publish(signals, undefined))),
    ),
    Effect.forkIn(scope),
  );

  return {
    snapshot,
    sessions,
    hasRun,
    changes: Stream.merge(Stream.fromPubSub(signals), options.queue.changes),
  };
});
