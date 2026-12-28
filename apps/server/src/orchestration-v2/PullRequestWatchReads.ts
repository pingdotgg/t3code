import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  PullRequestWatchRead,
  PullRequestWatchReadFailure,
  PullRequestWatchReadInput,
} from "@t3tools/contracts/threadPullRequest";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { threadPullRequestKeyOf } from "../sourceControl/threadPullRequests.ts";

const NEVER_READ: PullRequestWatchRead = { checksReadAt: null, reviewsReadAt: null, failure: null };

/** Watches share a read per project, because checkout access differs between projects. */
export const watchGroupKey = (
  projectId: ProjectId,
  pullRequest: Parameters<typeof threadPullRequestKeyOf>[0],
) => `${projectId} ${threadPullRequestKeyOf(pullRequest)}`;

/** What one pass learned. A part it did not read keeps its earlier time. */
export interface PullRequestWatchReadReport {
  /** Epoch milliseconds when the host answered. */
  readonly checksReadAt?: number | undefined;
  readonly reviewsReadAt?: number | undefined;
  readonly failure?: Omit<PullRequestWatchReadFailure, "since"> | undefined;
}

/**
 * When each watched pull request was last read, by watch group. Held in memory, since saving every
 * read would append a thread event per poll. A restarted server knows nothing until it reads again.
 */
export class PullRequestWatchReads extends Context.Service<
  PullRequestWatchReads,
  {
    readonly report: (key: string, report: PullRequestWatchReadReport) => Effect.Effect<void>;
    readonly retain: (keys: { readonly has: (key: string) => boolean }) => Effect.Effect<void>;
    readonly subscribe: (input: PullRequestWatchReadInput) => Stream.Stream<PullRequestWatchRead>;
  }
>()("t3/orchestration-v2/PullRequestWatchReads") {}

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

function applyReport(
  last: PullRequestWatchRead,
  report: PullRequestWatchReadReport,
  now: number,
): PullRequestWatchRead {
  // A host's own clock can run ahead of this one, and a cached answer can predate the last read.
  const readAt = (ms: number | undefined, before: string | null) =>
    ms === undefined
      ? before
      : iso(Math.max(Math.min(ms, now), before === null ? 0 : Date.parse(before)));
  const { failure } = report;
  const ongoing =
    last.failure !== null && (last.failure.scope === "all" || failure?.scope === "reviews");
  return {
    checksReadAt: readAt(report.checksReadAt, last.checksReadAt),
    reviewsReadAt: readAt(report.reviewsReadAt, last.reviewsReadAt),
    failure:
      failure !== undefined
        ? { ...failure, since: ongoing && last.failure ? last.failure.since : iso(now) }
        : last.failure !== null && report.reviewsReadAt === undefined
          ? { ...last.failure, scope: "reviews" }
          : null,
  };
}

const make = Effect.gen(function* () {
  const reads = yield* SubscriptionRef.make<ReadonlyMap<string, PullRequestWatchRead>>(new Map());
  return PullRequestWatchReads.of({
    report: Effect.fn("PullRequestWatchReads.report")(function* (key, report) {
      const now = yield* Clock.currentTimeMillis;
      yield* SubscriptionRef.update(reads, (all) =>
        new Map(all).set(key, applyReport(all.get(key) ?? NEVER_READ, report, now)),
      );
    }),
    retain: Effect.fn("PullRequestWatchReads.retain")((keys) =>
      SubscriptionRef.update(reads, (all) =>
        [...all.keys()].every((key) => keys.has(key))
          ? all
          : new Map([...all].filter(([key]) => keys.has(key))),
      ),
    ),
    subscribe: (input) => {
      const key = watchGroupKey(input.projectId, input);
      return SubscriptionRef.changes(reads).pipe(
        Stream.map((all) => all.get(key) ?? NEVER_READ),
        Stream.changes,
      );
    },
  });
});

export const layer = Layer.effect(PullRequestWatchReads, make);
