import type {
  PluginClosedInitiative,
  PluginInitiativeAgents,
  PluginLiveChild,
  PluginLiveInitiative,
  PluginLiveState,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { PluginCardSourceServices, PluginLiveSource } from "../core/PluginCardSource.ts";
import { PluginThreadIndex } from "../core/PluginThreadIndex.ts";
import { listDecisionRecords } from "../dispatch/decisionRecord.ts";
import { resolveInitiativeCheckout } from "../dispatch/initiativeCheckout.ts";
import { type DispatchInitiativeState, readInitiativeState } from "../dispatch/initiativeState.ts";
import { type LedgerActivity, readLedgerActivity } from "../dispatch/ledgerActivity.ts";
import {
  type DispatchLiveInitiative,
  dispatchInitiativesRoot,
  listLiveInitiatives,
} from "../dispatch/liveRegistry.ts";
import { type PairSummary, readPairSummary } from "../dispatch/partRecords.ts";
import { type RunFeedCursor, readRunFeed, runFeedPath } from "../dispatch/runFeed.ts";
import { initiativeThread, mapRunToThread } from "../dispatch/threadMapping.ts";
import { runningAgents } from "./initiativeAgents.ts";
import {
  type FoldedRuns,
  foldRunRows,
  initiativeRepoRoots,
  isInitiativeSlug,
  isRegistryFileName,
  isRunFeedFileName,
  keptRuns,
  liveChildren,
  liveRunningCount,
  summarizeInitiative,
} from "./dispatchLiveSummary.ts";
import { makeWaveLiveReader } from "./waveLiveReader.ts";

type DispatchLiveSnapshot = Pick<
  PluginLiveState,
  "initiatives" | "children" | "closedInitiatives" | "readAt" | "readFailure"
>;

export interface DispatchLiveSource extends PluginLiveSource {
  readonly snapshot: Effect.Effect<DispatchLiveSnapshot, never, PluginCardSourceServices>;
}

export interface DispatchLiveSourceOptions {
  readonly initiativesRoot: string;
  readonly runFeedPath: string;
  /** `/proc` in production; when it is absent every unsettled run counts as alive. */
  readonly procRoot: string;
}

const LEDGER_FILE = "ledger.jsonl";
const PAIR_RECORD_FILE = "record.json";
const CHANGE_QUIET_PERIOD = Duration.millis(250);
// Liveness expires with time or a process exit, neither of which touches a watched file.
const RECHECK_INTERVAL = Duration.seconds(30);
// A failed `dp initiative show` is retried on a later refresh, but not on every one.
const UNAVAILABLE_RETRY_MS = 60_000;
// The longest `sidebarAutoSettleAfterDays` allows; the client trims closures to its own setting.
const CLOSED_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;

interface CachedInitiative {
  readonly ledgerSize: number | null;
  readonly ledgerMtime: number | null;
  readonly state: DispatchInitiativeState | null;
  readonly readAt: number;
}

interface CachedLedger {
  readonly size: number;
  readonly mtime: number | null;
  readonly activity: LedgerActivity;
}

interface SourceState {
  readonly cursor: RunFeedCursor | null;
  readonly runs: FoldedRuns;
  readonly threads: ReadonlyMap<string, ThreadId | null>;
  readonly initiatives: ReadonlyMap<string, CachedInitiative>;
  readonly ledgers: ReadonlyMap<string, CachedLedger>;
  /** What the last successful read reported, served again while reads fail. */
  readonly lastRead: Pick<DispatchLiveSnapshot, "initiatives" | "closedInitiatives">;
  readonly readAt: string | null;
}

const compareStrings = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

const sameSlugs = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  left.length === right.length && left.every((slug, index) => slug === right[index]);

const sortedChildren = (children: ReadonlyArray<PluginLiveChild>) =>
  children.toSorted((left, right) => compareStrings(left.id, right.id));

export const makeDispatchLiveSource = Effect.fn("DispatchLive.makeSource")(function* (
  options: DispatchLiveSourceOptions,
): Effect.fn.Return<DispatchLiveSource, never, PluginCardSourceServices | Scope.Scope> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const index = yield* PluginThreadIndex;
  const permit = yield* Semaphore.make(1);
  const waveLive = yield* makeWaveLiveReader({ procRoot: options.procRoot });
  const state = yield* Ref.make<SourceState>({
    cursor: null,
    runs: new Map(),
    threads: new Map(),
    initiatives: new Map(),
    ledgers: new Map(),
    lastRead: { initiatives: [], closedInitiatives: [] },
    readAt: null,
  });
  const openSlugs = yield* SubscriptionRef.make<ReadonlyArray<string>>([]);
  const needsRecheck = yield* SubscriptionRef.make(false);
  const unavailableSlugs = new Set<string>();
  const rejectedSlugs = new Set<string>();

  const pidAliveSet = Effect.fnUntraced(function* (runs: FoldedRuns) {
    const procPresent = yield* fs.exists(options.procRoot).pipe(Effect.orElseSucceed(() => false));
    const pids = new Set(
      [...runs.values()].flatMap((run) => (run.settled === null ? [run.opened.pid] : [])),
    );
    const alive = new Set<number>();
    for (const pid of pids) {
      const exists =
        !procPresent ||
        (yield* fs
          .exists(path.join(options.procRoot, String(pid)))
          .pipe(Effect.orElseSucceed(() => true)));
      if (exists) alive.add(pid);
    }
    return alive;
  });

  const readLedgers = Effect.fn("DispatchLive.readLedgers")(function* (
    previous: ReadonlyMap<string, CachedLedger>,
  ) {
    const names = yield* fs
      .readDirectory(options.initiativesRoot)
      .pipe(
        Effect.catch((error) =>
          error.reason._tag === "NotFound"
            ? Effect.succeed<ReadonlyArray<string>>([])
            : Effect.fail(error.message),
        ),
      );
    const ledgers = new Map<string, CachedLedger>();
    for (const slug of names.filter(isInitiativeSlug).toSorted(compareStrings)) {
      const file = path.join(options.initiativesRoot, slug, LEDGER_FILE);
      const info = yield* fs.stat(file).pipe(Effect.option);
      if (Option.isNone(info)) continue;
      const size = Number(info.value.size);
      const mtime = Option.match(info.value.mtime, {
        onNone: () => null,
        onSome: (at) => at.getTime(),
      });
      const cached = previous.get(slug);
      if (cached !== undefined && cached.size === size && cached.mtime === mtime) {
        ledgers.set(slug, cached);
        continue;
      }
      const contents = yield* fs.readFileString(file).pipe(Effect.option);
      if (Option.isNone(contents)) {
        yield* Effect.logWarning("dispatch ledger could not be read", { path: file });
        if (cached !== undefined) ledgers.set(slug, cached);
        continue;
      }
      ledgers.set(slug, { size, mtime, activity: readLedgerActivity(contents.value) });
    }
    return ledgers as ReadonlyMap<string, CachedLedger>;
  });

  const initiativeState = Effect.fn("DispatchLive.initiativeState")(function* (
    slug: string,
    cached: CachedInitiative | undefined,
    now: number,
    ledger: CachedLedger | undefined,
  ) {
    const ledgerSize = ledger?.size ?? null;
    const ledgerMtime = ledger?.mtime ?? null;
    if (
      cached !== undefined &&
      cached.ledgerSize === ledgerSize &&
      cached.ledgerMtime === ledgerMtime &&
      (cached.state !== null || now - cached.readAt < UNAVAILABLE_RETRY_MS)
    ) {
      return cached;
    }
    const read = yield* readInitiativeState(slug);
    if (read === null && !unavailableSlugs.has(slug)) {
      unavailableSlugs.add(slug);
      yield* Effect.logWarning("dp initiative show is unavailable for this initiative", { slug });
    } else if (read !== null) {
      unavailableSlugs.delete(slug);
    }
    return { ledgerSize, ledgerMtime, state: read, readAt: now } satisfies CachedInitiative;
  });

  const openDecisionCount = Effect.fn("DispatchLive.openDecisionCount")(function* (
    slug: string,
    checkouts: ReadonlyArray<string>,
  ) {
    let count = 0;
    for (const checkout of checkouts) {
      for (const record of yield* listDecisionRecords(checkout)) {
        if (record.state === "open" && record.initiative === slug) count += 1;
      }
    }
    return count;
  });

  const initiativeAgents = Effect.fn("DispatchLive.initiativeAgents")(function* (
    slug: string,
    entry: DispatchLiveInitiative | null,
    pair: PairSummary | null,
    now: number,
  ) {
    // An idle initiative costs no dp call: its seats come from the pair record alone.
    const worktrees =
      liveRunningCount(entry, now) > 0
        ? (entry?.repos ?? []).flatMap((repo) => repo.worktrees)
        : [];
    const read = worktrees.length === 0 ? [] : [...(yield* waveLive.read(worktrees)).values()];
    return {
      running: runningAgents({
        parts: read.flat().filter((part) => part.initiative === slug),
        seats: (pair?.seats ?? []).map((seat) => ({
          ...seat,
          open: seat.open && seat.sessionId !== null,
        })),
      }),
      soFar: null,
    } satisfies PluginInitiativeAgents;
  });

  const snapshot = permit.withPermits(1)(
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const previous = yield* Ref.get(state);

      const feed = yield* readRunFeed(options.runFeedPath, previous.cursor);
      const folded = foldRunRows(previous.runs, feed.rows);
      const alive = yield* pidAliveSet(folded);
      const pidAlive = (pid: number) => alive.has(pid);
      const kept = keptRuns(folded, { now, pidAlive });

      // A run's environment, which names its chat, disappears once its pid exits.
      const threads = new Map<string, ThreadId | null>();
      for (const { key, run, state: runState } of kept) {
        const cached = previous.threads.get(key);
        if (cached !== undefined && (cached !== null || runState !== "running")) {
          threads.set(key, cached);
        } else if (runState === "running") {
          threads.set(key, yield* mapRunToThread(run.opened, index));
        }
      }
      const children = liveChildren(folded, {
        now,
        pidAlive,
        threadIdFor: (key) => threads.get(key) ?? null,
      });

      const ledgers = yield* readLedgers(previous.ledgers).pipe(Effect.result);
      const runState = {
        cursor: feed.cursor,
        runs: new Map(kept.map(({ key, run }) => [key, run])),
        threads,
      };
      const anyRunning = kept.some((run) => run.state === "running");
      const nowIso = DateTime.formatIso(DateTime.makeUnsafe(now));

      if (Result.isFailure(ledgers)) {
        yield* Effect.logWarning("dispatch initiatives could not be listed", {
          path: options.initiativesRoot,
          detail: ledgers.failure,
        });
        yield* Ref.set(state, { ...previous, ...runState });
        yield* SubscriptionRef.set(needsRecheck, true);
        return {
          ...previous.lastRead,
          children: sortedChildren(children),
          ...(previous.readAt === null ? {} : { readAt: previous.readAt }),
          readFailure: { at: nowIso, detail: ledgers.failure },
        } satisfies DispatchLiveSnapshot;
      }

      const registry = new Map<string, DispatchLiveInitiative>();
      for (const entry of yield* listLiveInitiatives(options.initiativesRoot)) {
        if (isInitiativeSlug(entry.slug)) {
          registry.set(entry.slug, entry);
        } else if (!rejectedSlugs.has(entry.slug)) {
          rejectedSlugs.add(entry.slug);
          yield* Effect.logWarning("dispatch live registry entry has an invalid slug", {
            slug: entry.slug,
          });
        }
      }
      const closureOf = (slug: string) => ledgers.success.get(slug)?.activity.closure ?? null;
      const open = [...new Set([...ledgers.success.keys(), ...registry.keys()])]
        .filter((slug) => registry.get(slug)?.closed !== true && closureOf(slug) === null)
        .toSorted(compareStrings);

      const cache = new Map<string, CachedInitiative>();
      const initiatives: Array<PluginLiveInitiative> = [];
      for (const slug of open) {
        const entry = registry.get(slug) ?? null;
        const ledger = ledgers.success.get(slug);
        const cached = yield* initiativeState(slug, previous.initiatives.get(slug), now, ledger);
        cache.set(slug, cached);
        if (cached.state?.closed === true) continue;
        const checkout = yield* resolveInitiativeCheckout(options.initiativesRoot, slug, entry);
        const pair = yield* readPairSummary(options.initiativesRoot, slug);
        initiatives.push(
          summarizeInitiative(slug, entry, cached.state, {
            now,
            openDecisions: yield* openDecisionCount(slug, initiativeRepoRoots(entry, checkout)),
            orchestratorThreadId: entry === null ? null : yield* initiativeThread(entry, index),
            children,
            ledger: ledger?.activity ?? null,
            checkout,
            agents: yield* initiativeAgents(slug, entry, pair, now),
            ceilingUsd: pair?.ceilingUsd ?? null,
          }),
        );
      }

      const closedInitiatives: Array<PluginClosedInitiative> = [];
      for (const [slug, { activity }] of ledgers.success) {
        const closure = activity.closure;
        if (closure === null || closure.at === null) continue;
        if (now - Date.parse(closure.at) > CLOSED_WINDOW_MS) continue;
        closedInitiatives.push({
          slug,
          title: activity.title,
          outcome: closure.outcome,
          closedAt: closure.at,
          note: closure.note,
          repoRoots: initiativeRepoRoots(registry.get(slug) ?? null, null),
        });
      }

      const lastRead = { initiatives, closedInitiatives };
      yield* Ref.set(state, {
        ...runState,
        initiatives: cache,
        ledgers: ledgers.success,
        lastRead,
        readAt: nowIso,
      });
      yield* SubscriptionRef.set(openSlugs, open);
      yield* SubscriptionRef.set(
        needsRecheck,
        anyRunning ||
          initiatives.some((initiative) => initiative.running > 0) ||
          [...cache.values()].some((cached) => cached.state === null),
      );

      return {
        ...lastRead,
        children: sortedChildren(children),
        readAt: nowIso,
        readFailure: null,
      } satisfies DispatchLiveSnapshot;
    }),
  );

  const watchDirectory = (dir: string, accept: (name: string) => boolean) =>
    fs.watch(dir).pipe(
      Stream.filter((event) => accept(path.basename(event.path))),
      Stream.catchCause((cause) =>
        Stream.fromEffect(
          Effect.logWarning("dispatch live source could not watch a directory", {
            path: dir,
            cause,
          }),
        ).pipe(Stream.drain),
      ),
    );

  const feedName = path.basename(options.runFeedPath);
  const watchOpenSlugs = (watchSlug: (slug: string) => Stream.Stream<unknown>) =>
    SubscriptionRef.changes(openSlugs).pipe(
      Stream.changesWith(sameSlugs),
      Stream.switchMap((slugs) =>
        Stream.mergeAll(slugs.map(watchSlug), { concurrency: "unbounded" }),
      ),
    );
  const ledgerWatches = watchOpenSlugs((slug) =>
    watchDirectory(path.join(options.initiativesRoot, slug), (name) => name === LEDGER_FILE),
  );
  // Seats and the spend ceiling come from the pair record, which no ledger write accompanies.
  const pairRecordWatches = watchOpenSlugs((slug) =>
    watchDirectory(
      path.join(options.initiativesRoot, ".pairs", slug),
      (name) => name === PAIR_RECORD_FILE,
    ),
  );

  // Card-core republishes only when the derived state differs, so a quiet tick costs one snapshot.
  // Stream.tick fires at once; the snapshot that armed this timer is already fresh, so skip it.
  const rechecks = SubscriptionRef.changes(needsRecheck).pipe(
    Stream.changesWith((left, right) => left === right),
    Stream.switchMap((needed) =>
      needed ? Stream.tick(RECHECK_INTERVAL).pipe(Stream.drop(1)) : Stream.empty,
    ),
  );

  const changes = Stream.mergeAll(
    [
      watchDirectory(path.join(options.initiativesRoot, ".live"), isRegistryFileName),
      // A new initiative's directory appears here before it has a live entry.
      watchDirectory(options.initiativesRoot, isInitiativeSlug),
      watchDirectory(path.dirname(options.runFeedPath), (name) =>
        isRunFeedFileName(name, feedName),
      ),
      ledgerWatches,
      pairRecordWatches,
    ],
    { concurrency: "unbounded" },
  ).pipe(Stream.as(undefined), Stream.merge(rechecks), Stream.debounce(CHANGE_QUIET_PERIOD));

  return { id: "dispatch.live", snapshot, changes } satisfies DispatchLiveSource;
});

export const dispatchLiveSource: Effect.Effect<
  DispatchLiveSource,
  never,
  PluginCardSourceServices | Scope.Scope
> = Effect.suspend(() =>
  Effect.gen(function* () {
    const home = yield* HostProcess.HomeDirectory;
    const env = yield* HostProcess.Environment;
    return yield* makeDispatchLiveSource({
      initiativesRoot: yield* dispatchInitiativesRoot,
      runFeedPath: runFeedPath(env, home),
      procRoot: "/proc",
    });
  }),
);
