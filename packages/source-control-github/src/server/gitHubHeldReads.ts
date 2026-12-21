import {
  DETAIL_CACHE_TTL,
  type ProviderRepositoryRef,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import { isGitHubDotCom } from "./GitHubCredentials.ts";
import * as GitHubPullRequestApi from "./GitHubPullRequestApi.ts";
import type { GitHubPullRequestCore } from "./gitHubPullRequestJson.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";

type PullRequestInput = ProviderRepositoryRef & { readonly number: number };

type Detail = Pick<
  GitHubPullRequestCore,
  "state" | "url" | "headSha" | "baseBranch" | "mergeability" | "mergeQueue"
> & {
  /**
   * The end of GitHub's hour in which this read saved a request, because its list of the head's
   * runs also named those that wait for approval. Zero without the whole list.
   */
  readonly savedUntil: number;
};

interface Question {
  readonly path: string;
  readonly ask: Effect.Effect<
    GitHubPullRequestApi.RevalidatedAnswer<unknown>,
    GitHubPullRequestApi.GitHubPullRequestApiError
  >;
}

interface PullRequestReads {
  /** The account that they carry, by its fingerprint. */
  readonly account: string;
  last: { readonly startedAt: number; readonly value: unknown } | undefined;
  /** About the last read. None when it can change without a trace in the answers. */
  questions: ReadonlyArray<Question>;
  readonly answers: Map<string, { readonly askedAt: number; readonly changedAt: number }>;
  /** The saved requests: how many new answers GitHub may still charge for in this hour. */
  budget: number;
  budgetEndsAt: number;
  writtenAt: number;
  silentUntil: number;
  readonly asking: Semaphore.Semaphore;
}

/**
 * How late a change shows that no answer reports, such as a permission or a branch rule. The
 * minute for which the server keeps a detail comes on top.
 */
const MAX_AGE_MS = 5 * 60_000;
/** Right after a change GitHub can answer from an older copy, or still compute the merge state. */
const SETTLE_MS = 30_000;
/** Reads that one event wakes share the answers. */
const SHARED_MS = 1_000;
/** How long nothing is asked after a refusal, or after a list that can be longer than one page. */
const SILENT_MS = 30 * 60_000;
/** Enough to ask everything at once. */
const MAX_BUDGET = 6;
/**
 * How long before the end of GitHub's hour nothing is asked, so all reads are full. While the
 * server keeps a held detail, any other read needs a full one beside it, which the next hour would
 * pay. The rest is for a question that waits for a free connection, and a clock that is behind.
 */
const RESET_MARGIN_MS = Duration.toMillis(DETAIL_CACHE_TTL) + 30_000;
/** For all logins together. GitHub allows each 900 requests a minute, and free ones count. */
const MAX_ASKED_PER_MINUTE = 300;

/**
 * Answers the polls of an open view with the last read again while GitHub says for free that
 * nothing moved. A new answer costs a request, and only what was saved before pays for it: each
 * read saves one, because its list of the head's runs also names those that wait for approval.
 */
export const make = Effect.gen(function* () {
  const api = yield* GitHubPullRequestApi.GitHubPullRequestApi;
  const policy = yield* GitHubRequestPolicy.GitHubRequestPolicy;
  const pullRequests = yield* Cache.make({
    capacity: 64,
    lookup: (key: string) =>
      Effect.sync((): PullRequestReads => ({
        account: key.slice(0, key.indexOf("\0")),
        last: undefined,
        questions: [],
        answers: new Map(),
        budget: 0,
        budgetEndsAt: 0,
        writtenAt: 0,
        silentUntil: 0,
        asking: Semaphore.makeUnsafe(1),
      })),
  });
  const pullRequestKey = (input: { readonly repository: string; readonly number: number }) =>
    `\0${input.repository.toLowerCase()}\0${input.number}`;

  /**
   * Null for a read that has to come from GitHub: any but the poll of a view, and those of a client
   * of another machine, which name their account and have `revalidateChecks`. In the span of
   * `detail`.
   */
  const readsOf = Effect.fnUntraced(function* (input: PullRequestInput) {
    const mayReuse =
      isGitHubDotCom(input.host) &&
      (yield* SourceControlRateLimit.ViewPoll) &&
      (yield* GitHubRequestPolicy.PinnedGitHubCredential) === null;
    if (!mayReuse) return null;
    // The account that this read's requests carry.
    const own = yield* policy.credential(input.host).pipe(
      Effect.map(({ fingerprint }) => fingerprint),
      Effect.orElseSucceed(() => ""),
    );
    return own === "" ? null : yield* Cache.get(pullRequests, `${own}${pullRequestKey(input)}`);
  });

  const questionsAbout = (input: PullRequestInput, detail: Detail): ReadonlyArray<Question> => {
    const { headSha } = detail;
    if (
      headSha == null ||
      detail.state !== "open" ||
      detail.savedUntil === 0 ||
      // GitHub still computes the first, and a queue moves by itself.
      detail.mergeability === "unknown" ||
      detail.mergeQueue !== undefined ||
      // A renamed repository answers with redirects, and GitHub charges for those.
      !detail.url.toLowerCase().includes(`/${input.repository.toLowerCase()}/pull/`)
    ) {
      return [];
    }
    const base = detail.baseBranch.split("/").map(encodeURIComponent).join("/");
    const question = (path: string, isList = false): Question => ({
      path,
      ask: api.revalidate({ ...input, isList, path: `repos/${input.repository}/${path}` }),
    });
    // `pulls/N` is no help: it embeds the repository, whose counters move all day.
    return [
      // Only this list says that auto-merge, the merge queue or the stack changed.
      question(`issues/${input.number}/events?per_page=100`, true),
      question(`git/ref/heads/${base}`),
      question(`issues/${input.number}`),
      question(`commits/${headSha}/check-runs?per_page=100`),
      question(`commits/${headSha}/status?per_page=100`),
      { path: `runs/${headSha}`, ask: api.listHeadWorkflowRuns({ ...input, headSha }) },
    ];
  };

  let minute = 0;
  let askedInMinute = 0;

  // In the span of `ask`, and the request that it sends has its own.
  const answer = Effect.fnUntraced(function* (reads: PullRequestReads, question: Question) {
    const askedAt = yield* Clock.currentTimeMillis;
    const { budgetEndsAt } = reads;
    // Paid back for a free answer, so one that nobody waited for counts as charged.
    reads.budget--;
    const outcome = yield* Effect.result(question.ask);
    if (outcome._tag === "Success" && outcome.success.complete) {
      const { changedAt, charged } = outcome.success;
      reads.answers.set(question.path, { askedAt, changedAt });
      if (!charged && reads.budgetEndsAt === budgetEndsAt) reads.budget++;
      return;
    }
    reads.answers.delete(question.path);
    if (
      outcome._tag === "Success" ||
      outcome.failure._tag === "GitHubApiNotFoundError" ||
      (outcome.failure._tag === "GitHubApiResponseError" && outcome.failure.status < 500)
    ) {
      reads.silentUntil = askedAt + SILENT_MS;
    }
  });

  /**
   * Asks what nobody asked since `since`, first what it does not know and what changed last. Every
   * answer can have changed, so it asks only as much at once as it can pay for, and stops when it
   * had to pay. It asks nothing when the minute has no room for the rest.
   */
  const ask = Effect.fn("GitHubHeldReads.ask")(function* (
    host: string,
    reads: PullRequestReads,
    since: number,
  ) {
    const changedAt = ({ path }: Question) =>
      reads.answers.get(path)?.changedAt ?? Number.MAX_SAFE_INTEGER;
    const due = reads.questions
      .filter(({ path }) => (reads.answers.get(path)?.askedAt ?? 0) < since)
      .toSorted((a, b) => changedAt(b) - changedAt(a));
    while (due.length > 0) {
      const resetAt = yield* policy.nextReset(host, reads.account);
      const now = yield* Clock.currentTimeMillis;
      if (now >= reads.budgetEndsAt) reads.budget = 0;
      if (Math.floor(now / 60_000) !== minute) {
        minute = Math.floor(now / 60_000);
        askedInMinute = 0;
      }
      const { budget } = reads;
      const hasRoom = askedInMinute + due.length <= MAX_ASKED_PER_MINUTE;
      const resetsSoon = now >= resetAt - RESET_MARGIN_MS;
      if (budget === 0 || now < reads.silentUntil || resetsSoon || !hasRoom) return;
      const batch = due.splice(0, budget);
      askedInMinute += batch.length;
      yield* Effect.forEach(batch, (question) => answer(reads, question), {
        concurrency: "unbounded",
        discard: true,
      });
      if (reads.budget < budget) return;
    }
  });

  /** Runs `full`, or returns its last value with the time of that read as `held`. */
  const detail = Effect.fn("GitHubHeldReads.detail")(function* <A extends Detail, E, R>(
    input: PullRequestInput,
    full: Effect.Effect<A, E, R>,
  ) {
    const reads = yield* readsOf(input);
    if (reads === null) return yield* full;
    const now = yield* Clock.currentTimeMillis;
    const since = now - SHARED_MS;
    const { last } = reads;
    /** Whether nothing moved since the last read, by answers of `askedSince` or later. */
    const isCurrent = (askedSince: number) =>
      last !== undefined &&
      now - last.startedAt < MAX_AGE_MS &&
      last.startedAt >= reads.writtenAt + SETTLE_MS &&
      reads.questions.length > 0 &&
      reads.questions.every(({ path }) => {
        const known = reads.answers.get(path);
        return (
          known !== undefined &&
          known.askedAt >= askedSince &&
          last.startedAt >= known.changedAt + SETTLE_MS
        );
      });
    const asked = reads.asking.withPermit(ask(input.host, reads, since));
    const waits = isCurrent(0);
    if (waits) yield* asked;
    const held = waits && isCurrent(since);
    let value = last?.value as A;
    if (!held) {
      const startedAt = yield* Clock.currentTimeMillis;
      let refused = false;
      const read = Effect.provideService(
        full,
        GitHubRequestPolicy.OnAppRefused,
        Effect.sync(() => void (refused = true)),
      );
      // It does not wait for answers that cannot replace it.
      value = yield* waits ? read : Effect.raceFirst(read, Effect.andThen(asked, Effect.never));
      reads.last = { startedAt, value };
      // The user's own login answered then, and no answer tells when that is another one.
      reads.questions = refused ? [] : questionsAbout(input, value);
    }
    if (value.savedUntil > 0) {
      // What was saved in one of GitHub's hours does not pay in the next.
      const saved = value.savedUntil === reads.budgetEndsAt ? reads.budget : 0;
      reads.budget = Math.min(saved + 1, MAX_BUDGET);
      reads.budgetEndsAt = value.savedUntil;
    }
    return held && last ? { ...value, held: last.startedAt } : value;
  });

  /**
   * Something may have been written to this pull request, or without a scope to any. Sends nothing,
   * so it adds no span of its own.
   */
  const noteWrite = Effect.fnUntraced(function* (scope?: {
    readonly repository: string;
    readonly number: number;
  }) {
    const now = yield* Clock.currentTimeMillis;
    for (const [key, reads] of yield* Cache.entries(pullRequests)) {
      if (scope === undefined || key.endsWith(pullRequestKey(scope))) reads.writtenAt = now;
    }
  });

  return { detail, noteWrite };
});
