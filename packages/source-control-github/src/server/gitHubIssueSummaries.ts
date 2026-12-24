import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import { ISSUE_SUMMARY_BATCH_LIMIT } from "@t3tools/contracts/issue";
import type {
  IssueTrackerError,
  TrackerIssueSummary,
} from "@t3tools/source-control-core/server/IssueTracker";

const FRESH_MS = 30_000;
/** A badge nobody asked for in this long is no longer read along with the others. */
const SHOWN_MS = 5 * 60_000;
const REPOSITORY_CAPACITY = 64;

interface Repository {
  readonly host: string;
  readonly scope: string;
}

type Answer = Result.Result<TrackerIssueSummary | null, IssueTrackerError>;

interface Entry {
  askedAt: number;
  /** Reads that began before this step may predate a write. */
  changedStep: number;
  answer?: { readonly step: number; readonly at: number; readonly result: Answer };
}

/**
 * Shares linked-issue reads between badges and clients. Rows mount one by one as a sidebar
 * scrolls, so each read also takes the badges that arrived during the last one and the recently
 * shown ones that went stale: a pass over many rows costs a request or two, not one per row.
 */
export const make = Effect.fnUntraced(function* (
  read: (
    repository: Repository,
    keys: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyMap<string, Answer>>,
) {
  // Orders arrivals, reads and writes that fall in the same millisecond.
  let step = 0;
  const repositories = yield* Cache.make({
    capacity: REPOSITORY_CAPACITY,
    lookup: (_key: string) =>
      Effect.map(Semaphore.make(1), (lock) => ({ lock, entries: new Map<string, Entry>() })),
  });
  const stateOf = ({ host, scope }: Repository) =>
    Cache.get(repositories, `${host} ${scope}`.toLowerCase());

  const isFresh = ({ answer, changedStep }: Entry, now: number) =>
    answer !== undefined &&
    answer.step > changedStep &&
    Result.isSuccess(answer.result) &&
    now - answer.at < FRESH_MS;

  const get = Effect.fnUntraced(function* (repository: Repository, keys: ReadonlyArray<string>) {
    const { lock, entries } = yield* stateOf(repository);
    const arrived = ++step;
    const askedAt = yield* Clock.currentTimeMillis;
    const asked = keys.map((key) => {
      const entry = entries.get(key) ?? { askedAt, changedStep: 0 };
      entry.askedAt = askedAt;
      entries.set(key, entry);
      return [key, entry] as const;
    });
    const answers = () => asked.flatMap(([, { answer }]) => answer?.result ?? []);
    if (asked.every(([, entry]) => isFresh(entry, askedAt))) return answers();
    return yield* lock.withPermit(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        // A read that began after this call answers it even when it failed, so callers waiting
        // on an unreachable host do not each try it in turn.
        const missing = asked.filter(
          ([, entry]) =>
            !isFresh(entry, now) &&
            !(
              entry.answer !== undefined && entry.answer.step > Math.max(arrived, entry.changedStep)
            ),
        );
        if (missing.length === 0) return answers();
        const batch = new Map(missing);
        for (const [key, entry] of entries) {
          if (now - entry.askedAt > SHOWN_MS) entries.delete(key);
          else if (batch.size < ISSUE_SUMMARY_BATCH_LIMIT && !isFresh(entry, now))
            batch.set(key, entry);
        }
        const started = ++step;
        const results = yield* read(repository, [...batch.keys()]);
        for (const [key, entry] of batch) {
          const result = results.get(key);
          if (result !== undefined && (entry.answer?.step ?? 0) < started)
            entry.answer = { step: started, at: now, result };
        }
        return answers();
      }),
    );
  });

  /** Runs a full read of one issue and gives its answer to a badge that shows the same issue. */
  const observe = Effect.fnUntraced(function* <A, E, R>(
    repository: Repository,
    key: string,
    detail: Effect.Effect<A, E, R>,
    toSummary: (detail: A) => TrackerIssueSummary,
  ) {
    const started = ++step;
    const at = yield* Clock.currentTimeMillis;
    const issue = yield* detail;
    const entry = (yield* stateOf(repository)).entries.get(key);
    if (entry !== undefined && (entry.answer?.step ?? 0) < started)
      entry.answer = { step: started, at, result: Result.succeed(toSummary(issue)) };
    return issue;
  });

  /** After a write, the next read must see it. */
  const invalidate = (repository: Repository, key: string) =>
    Effect.map(stateOf(repository), ({ entries }) => {
      const entry = entries.get(key);
      if (entry !== undefined) entry.changedStep = ++step;
    });

  return { get, observe, invalidate };
});
