import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { VcsProcessExitError } from "@t3tools/contracts";
import { assert, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as GitLabCli from "./GitLabCli.ts";
import * as GitLabPullRequestCli from "./GitLabPullRequestCli.ts";
import * as GitLabPullRequestProvider from "./GitLabPullRequestProvider.ts";

it.effect("reports activity as rate limited when only the reactions endpoint is", () =>
  Effect.gen(function* () {
    const provider = yield* GitLabPullRequestProvider.make.pipe(
      Effect.provide(
        GitLabPullRequestCli.layer.pipe(
          Layer.provide(GitLabCli.layer),
          Layer.provide(
            TestSourceControlHost.layer({
              process: {
                run: (input) =>
                  input.args[1] === "graphql"
                    ? Effect.fail(
                        new VcsProcessExitError({
                          operation: input.operation,
                          command: input.command,
                          cwd: input.cwd,
                          exitCode: 1,
                          detail: "API rate limit exceeded.",
                          failureKind: "rate-limited",
                        }),
                      )
                    : Effect.succeed(TestSourceControlHost.processOutput("[]")),
              },
            }),
          ),
          Layer.provide(FileSystem.layerNoop({})),
        ),
      ),
    );
    const reference = {
      cwd: "/repo",
      repository: "acme/web",
      host: "gitlab.example.test",
      number: 1,
    };

    expect(yield* Effect.result(provider.getChangeRequestActivity(reference))).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "PullRequestProviderError",
        reason: "rate-limited",
        cause: { _tag: "GitLabCliRateLimitError" },
      },
    });
  }).pipe(Effect.provide(NodeCrypto.layerDigest)),
);

// Branch lookups name no host, so their requests count for glab's default one.
const host = "gitlab.com";

/** A host whose GraphQL answers arrive after its REST ones, as GitLab.com's do under load. */
const summariesOn = (remaining: ((answered: number) => number) | null) =>
  Effect.gen(function* () {
    const calls = { started: 0, answered: 0 };
    const { provider, gitlab } = yield* Effect.all({
      provider: GitLabPullRequestProvider.make,
      gitlab: GitLabCli.GitLabCli,
    }).pipe(
      Effect.provide(
        GitLabPullRequestCli.layer.pipe(
          Layer.provideMerge(GitLabCli.layer),
          Layer.provide(
            TestSourceControlHost.layer({
              process: {
                run: (input) => {
                  calls.started += 1;
                  if (input.args[0] === "mr") {
                    return Effect.succeed(TestSourceControlHost.processOutput("[]"));
                  }
                  const graphql = input.args[1] === "graphql";
                  const number = Number(/merge_requests\/(\d+)/u.exec(input.args[1] ?? "")?.[1]);
                  return Effect.sleep(graphql ? "2 seconds" : "1 second").pipe(
                    Effect.map(() => {
                      calls.answered += 1;
                      return TestSourceControlHost.processOutput(
                        graphql
                          ? JSON.stringify({ data: { project: { mergeRequests: { nodes: [] } } } })
                          : `HTTP/2.0 200 OK\n${remaining === null ? "" : `Ratelimit-Limit: 100\nRatelimit-Remaining: ${remaining(calls.answered)}\nRatelimit-Reset: 60\n`}Server: test\n\n${JSON.stringify(
                              {
                                iid: number,
                                title: `Merge request ${number}`,
                                web_url: `https://${host}/acme/web/-/merge_requests/${number}`,
                                source_branch: "feature",
                                target_branch: "main",
                                created_at: "2026-07-01T00:00:00Z",
                                updated_at: "2026-07-02T00:00:00Z",
                              },
                            )}`,
                      );
                    }),
                  );
                },
              },
            }),
          ),
          Layer.provide(FileSystem.layerNoop({})),
        ),
      ),
    );
    const summary = provider.getChangeRequestSummary;
    assert.isDefined(summary);
    /** A sync sweep's read by default; `deferrable: false` is any other caller's. */
    const read = (project: number, number: number, deferrable = true) =>
      Effect.result(
        summary({ cwd: `/repo-${project}`, repository: `acme/p${project}`, host, number }),
      ).pipe(Effect.provideService(SourceControlRateLimit.Deferrable, deferrable));

    /** Starts the reads together and waits out the host's answers. */
    const readTogether = <A>(reads: ReadonlyArray<Effect.Effect<A>>) =>
      Effect.gen(function* () {
        const fiber = yield* Effect.all(reads, { concurrency: "unbounded" }).pipe(Effect.forkChild);
        yield* TestClock.adjust("5 seconds");
        return yield* Fiber.join(fiber);
      });
    const readOne = (project: number, number: number, deferrable = true) =>
      readTogether([read(project, number, deferrable)]).pipe(Effect.map(([result]) => result!));
    /** A branch's merge request lookup, as background discovery makes it. */
    const lookUp = (branch: number, deferrable = true) =>
      Effect.result(
        gitlab.listMergeRequests({
          cwd: "/repo-0",
          headSelector: `feature-${branch}`,
          state: "all",
        }),
      ).pipe(Effect.provideService(SourceControlRateLimit.Deferrable, deferrable));
    return { calls, lookUp, read, readOne, readTogether };
  });

it.effect("starts at most half a minute's quota of sweep reads across checkouts", () =>
  Effect.gen(function* () {
    const { calls, read, readOne, readTogether } = yield* summariesOn((answered) => 100 - answered);
    // A cold start: 20 projects with two due merge requests each, all read in the same sweep.
    const due = Array.from({ length: 40 }, (_, index) => read(index % 20, index + 1));

    const first = yield* readTogether(due);
    // Sixteen summaries of three requests each fit in 50; none is left with its record read and
    // its GraphQL reads refused.
    expect(calls.started).toBe(48);
    const refused = first.filter((result) => result._tag === "Failure");
    expect(first).toHaveLength(16 + refused.length);
    for (const result of refused) {
      // The resource marks this server's own pacing: callers must not pause the host over it.
      expect(result).toMatchObject({
        failure: { reason: "rate-limited", retryAt: 60_000, rateLimitResource: "background-sync" },
      });
    }

    // Only the sweep is deferred: a list, a diff or any other read still goes out.
    expect((yield* readOne(0, 99, false))._tag).toBe("Success");
    expect(calls.started).toBe(51);

    // The sweep stays deferred for the rest of the clock minute (this read starts at 54s) and
    // gets its share again in the next one.
    yield* TestClock.adjust("44 seconds");
    expect((yield* readOne(1, 2))._tag).toBe("Failure");
    expect(calls.started).toBe(51);
    yield* TestClock.adjust("1 second");
    const second = yield* readTogether(due.slice(16));
    expect(second.filter((result) => result._tag === "Success")).toHaveLength(16);
    expect(calls.started).toBe(51 + 48);
  }).pipe(Effect.provide(NodeCrypto.layerDigest)),
);

it.effect("counts what the host says other clients spent against the sweep's share", () =>
  Effect.gen(function* () {
    // An agent on the same account spent most of the minute: 15 are left when the record answers.
    const { calls, read, readOne, readTogether } = yield* summariesOn(() => 15);
    expect((yield* readOne(0, 1))._tag).toBe("Success");

    // A wave that would fit in those 15 three times over is held back whole.
    const wave = yield* readTogether(Array.from({ length: 15 }, (_, index) => read(index, 2)));
    for (const result of wave) {
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { reason: "rate-limited", retryAt: 60_000, rateLimitResource: "background-sync" },
      });
    }
    expect((yield* readOne(1, 2, false))._tag).toBe("Success");
    expect(calls.started).toBe(6);

    yield* TestClock.adjust("45 seconds");
    expect((yield* readOne(1, 2))._tag).toBe("Success");
  }).pipe(Effect.provide(NodeCrypto.layerDigest)),
);

it.effect("stops pacing a host that reports no request limit", () =>
  Effect.gen(function* () {
    const { calls, read, readOne, readTogether } = yield* summariesOn(null);
    yield* readOne(0, 1);
    const all = yield* readTogether(Array.from({ length: 40 }, (_, index) => read(index, 2)));
    expect(all.every((result) => result._tag === "Success")).toBe(true);
    expect(calls.started).toBe(3 + 120);
  }).pipe(Effect.provide(NodeCrypto.layerDigest)),
);

it.effect("admits background branch lookups from the same share as the sweep's summaries", () =>
  Effect.gen(function* () {
    const { calls, lookUp, read, readTogether } = yield* summariesOn((answered) => 100 - answered);
    yield* readTogether(Array.from({ length: 16 }, (_, index) => read(index, 1)));
    expect(calls.started).toBe(48);

    // A cold backfill of 54 branches in the same minute gets what is left of the share.
    const lookups = yield* Effect.all(
      Array.from({ length: 54 }, (_, index) => lookUp(index)),
      { concurrency: "unbounded" },
    );
    expect(lookups.filter((result) => result._tag === "Success")).toHaveLength(2);
    expect(calls.started).toBe(50);
    // A thread's own event still looks its branch up at once.
    expect((yield* lookUp(0, false))._tag).toBe("Success");

    yield* TestClock.adjust("55 seconds");
    expect((yield* lookUp(2))._tag).toBe("Success");
  }).pipe(Effect.provide(NodeCrypto.layerDigest)),
);
