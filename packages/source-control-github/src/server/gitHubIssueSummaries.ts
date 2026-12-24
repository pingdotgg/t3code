import * as Arr from "effect/Array";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import type {
  IssueTrackerError,
  TrackerIssueSummary,
} from "@t3tools/source-control-core/server/IssueTracker";

const FRESH_MS = 30_000;
/** A badge nobody asked for in this long is no longer read ahead. */
const SHOWN_MS = 5 * 60_000;
const REPOSITORY_CAPACITY = 64;
/** Larger requests answer noticeably later, and a badge may be waiting on one. */
const AHEAD_PER_READ = 25;
const AHEAD_LIMIT = 50;

interface Repository {
  readonly host: string;
  readonly scope: string;
}

type Answer = Result.Result<TrackerIssueSummary | null, IssueTrackerError>;
type Read = Deferred.Deferred<ReadonlyMap<string, Answer>>;

/** A write replaces the entry, so a read that began before it has nowhere to leave its answer. */
interface Entry {
  askedAt: number;
  answer?: { readonly at: number; readonly result: Answer } | undefined;
  pending?: Read | undefined;
}

const isFresh = ({ answer }: Entry, now: number) =>
  answer !== undefined && now - answer.at < FRESH_MS;

/**
 * Shares linked-issue reads between badges and clients. Rows mount one by one as a sidebar
 * scrolls, so the first stale badge also has the other recently shown ones read ahead, in
 * requests of their own: it never waits for them, and they join a read already on its way.
 */
export const make = Effect.fnUntraced(function* (
  read: (
    repository: Repository,
    keys: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyMap<string, Answer>>,
) {
  const repositories = yield* Cache.make({
    capacity: REPOSITORY_CAPACITY,
    lookup: (_key: string) => Effect.sync(() => new Map<string, Entry>()),
  });
  const entriesOf = ({ host, scope }: Repository) =>
    Cache.get(repositories, `${host} ${scope}`.toLowerCase());

  /** Detached, because badges of other clients may be waiting on it when this caller leaves. */
  const start = (
    repository: Repository,
    batch: ReadonlyArray<readonly [string, Entry]>,
    now: number,
  ) => {
    const pending: Read = Deferred.makeUnsafe();
    for (const [, entry] of batch) entry.pending = pending;
    return read(
      repository,
      batch.map(([key]) => key),
    ).pipe(
      Effect.onExit((exit) =>
        Effect.suspend(() => {
          for (const [key, entry] of batch) {
            if (entry.pending !== pending) continue;
            entry.pending = undefined;
            const result = Exit.isSuccess(exit) ? exit.value.get(key) : undefined;
            if (result !== undefined && Result.isSuccess(result))
              entry.answer = { at: now, result };
          }
          return Deferred.done(pending, exit);
        }),
      ),
      Effect.forkDetach,
    );
  };

  const get = Effect.fnUntraced(function* (repository: Repository, keys: ReadonlyArray<string>) {
    const entries = yield* entriesOf(repository);
    const now = yield* Clock.currentTimeMillis;
    const asked = keys.map((key) => {
      const entry = entries.get(key) ?? { askedAt: now };
      entry.askedAt = now;
      entries.set(key, entry);
      return [key, entry] as const;
    });
    const missing = asked.filter(
      ([, entry]) => !isFresh(entry, now) && entry.pending === undefined,
    );
    const started = missing.length > 0 ? start(repository, missing, now) : undefined;
    // Noted before the read runs: a paused host fails it at once, and the caller must hear that.
    const waiting = asked.map(([key, entry]) => ({ key, entry, ...entry }));
    if (started !== undefined) {
      yield* started;
      const ahead: Array<readonly [string, Entry]> = [];
      for (const [key, entry] of entries) {
        if (now - entry.askedAt > SHOWN_MS) entries.delete(key);
        else if (ahead.length < AHEAD_LIMIT && !isFresh(entry, now) && entry.pending === undefined)
          ahead.push([key, entry]);
      }
      yield* Effect.forEach(
        Arr.chunksOf(ahead, AHEAD_PER_READ).map((batch) => start(repository, batch, now)),
        (started) => started,
        { discard: true },
      );
    }
    const answers = yield* Effect.forEach(
      waiting,
      Effect.fnUntraced(function* ({ key, entry, answer, pending }) {
        if (pending === undefined) return answer?.result;
        const result = (yield* Deferred.await(pending)).get(key);
        // A full read of the issue may have answered since. An answer from before the read is not
        // one: passing it off as new would keep a badge from retrying after a failure.
        return entry.answer === answer ? result : entry.answer?.result;
      }),
      { concurrency: "unbounded" },
    );
    return answers.filter((answer) => answer !== undefined);
  });

  /** Runs a full read of one issue and gives its answer to a badge that shows the same issue. */
  const observe = Effect.fnUntraced(function* <A, E, R>(
    repository: Repository,
    key: string,
    detail: Effect.Effect<A, E, R>,
    toSummary: (detail: A) => TrackerIssueSummary,
  ) {
    const entries = yield* entriesOf(repository);
    const at = yield* Clock.currentTimeMillis;
    const entry = entries.get(key);
    const pending = entry?.pending;
    const issue = yield* detail;
    // A summary read that began after this one knows better, and so does any read after a write.
    if (
      entry !== undefined &&
      entries.get(key) === entry &&
      (entry.pending === undefined || entry.pending === pending) &&
      (entry.answer === undefined || entry.answer.at <= at)
    ) {
      entry.pending = undefined;
      entry.answer = { at, result: Result.succeed(toSummary(issue)) };
    }
    return issue;
  });

  /** After a write, the next read must see it. */
  const invalidate = (repository: Repository, key: string) =>
    Effect.map(entriesOf(repository), (entries) => {
      entries.delete(key);
    });

  return { get, observe, invalidate };
});
