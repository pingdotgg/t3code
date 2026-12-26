import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import * as BitbucketApi from "./BitbucketApi.ts";
import * as BitbucketPullRequestApi from "./BitbucketPullRequestApi.ts";
import { decodePullRequestJson } from "./bitbucketPullRequestJson.ts";
import { bitbucketViewerPermissions, make } from "./BitbucketPullRequestProvider.ts";

it.effect.each([
  { state: "MERGED", mergedAt: "2025-06-16T23:40:46.222Z", closedAt: null },
  { state: "DECLINED", mergedAt: null, closedAt: "2025-06-16T23:40:46.222Z" },
])("reads the $state time from closed_on", ({ state, mergedAt, closedAt }) =>
  Effect.gen(function* () {
    const pullRequest = Result.getOrThrow(
      decodePullRequestJson(
        JSON.stringify({
          id: 52,
          title: "Release",
          state,
          source: { branch: { name: "release" } },
          destination: { branch: { name: "master" } },
          created_on: "2025-06-16T06:20:58.415108+00:00",
          // Comments after merging move this timestamp.
          updated_on: "2025-06-20T10:00:00.000000+00:00",
          closed_on: state === "OPEN" ? null : "2025-06-16T23:40:46.222238+00:00",
          links: { html: { href: "https://bitbucket.org/acme/web/pull-requests/52" } },
        }),
      ),
    );
    const provider = yield* make.pipe(
      Effect.provide(
        Layer.mock(BitbucketPullRequestApi.BitbucketPullRequestApi)({
          getPullRequest: () => Effect.succeed(pullRequest),
          getDiffStat: () => Effect.succeed({ additions: 0, deletions: 0, changedFiles: 0 }),
          getMergeability: () => Effect.succeed("unknown"),
          listChecks: () => Effect.succeed([]),
          getRepositoryPermission: () => Effect.succeed("write" as const),
        }),
      ),
    );
    const detail = yield* provider.getChangeRequest({
      cwd: "/repo",
      repository: "acme/web",
      host: "bitbucket.org",
      number: 52,
    });

    expect({ mergedAt: detail.mergedAt, closedAt: detail.closedAt }).toEqual({
      mergedAt,
      closedAt,
    });
  }),
);

for (const operation of [
  "getMergeability",
  "listChecks",
  "getRepositoryPermission",
  "listComments",
  "listCommits",
] as const) {
  it.effect.each(["response", "anonymous"])(
    `preserves rate limits from ${operation} on %s errors while recovering other optional-read failures`,
    (variant) =>
      Effect.gen(function* () {
        const pullRequest = Result.getOrThrow(
          decodePullRequestJson(`{
            "id": 1, "title": "Check polling", "state": "OPEN",
            "source": { "branch": { "name": "feature" } },
            "destination": { "branch": { "name": "main" } },
            "created_on": "2026-09-16T00:00:00Z",
            "updated_on": "2026-09-16T00:00:00Z",
            "links": { "html": { "href": "https://bitbucket.org/acme/web/pull-requests/1" } }
          }`),
        );
        for (const status of variant === "response" ? ([429, 403] as const) : ([429] as const)) {
          const provider = yield* make.pipe(
            Effect.provide(
              Layer.mock(BitbucketPullRequestApi.BitbucketPullRequestApi)({
                getPullRequest: () => Effect.succeed(pullRequest),
                getDiffStat: () => Effect.succeed({ additions: 0, deletions: 0, changedFiles: 0 }),
                getMergeability: () => Effect.succeed("unknown" as const),
                listChecks: () => Effect.succeed([]),
                getRepositoryPermission: () => Effect.succeed("write" as const),
                listComments: () => Effect.succeed({ comments: [], threads: [], truncated: false }),
                listCommits: () => Effect.succeed([]),
                [operation]: () =>
                  Effect.fail(
                    status === 403 || variant === "anonymous"
                      ? new BitbucketApi.BitbucketAuthenticationError({
                          operation: "request",
                          status,
                          credentialed: status === 403,
                        })
                      : new BitbucketApi.BitbucketResponseError({
                          operation: "request",
                          status,
                          responseBodyLength: 0,
                          retryAt: 120_000,
                        }),
                  ),
              }),
            ),
          );
          const reference = {
            cwd: "/repo",
            repository: "acme/web",
            number: 1,
            host: "bitbucket.org",
          };
          const result = yield* operation === "listComments" || operation === "listCommits"
            ? Effect.result(provider.getChangeRequestActivity(reference))
            : Effect.result(provider.getChangeRequest(reference));
          if (status === 429) {
            expect(result).toMatchObject({
              _tag: "Failure",
              failure:
                variant === "anonymous"
                  ? {
                      reason: "unauthenticated",
                      detail:
                        "Bitbucket isn't connected. Add your Bitbucket token in Settings → Source control & issues.",
                    }
                  : { reason: "rate-limited", retryAt: 120_000 },
            });
          } else {
            expect(result._tag).toBe("Success");
          }
        }
      }),
  );
}

it.effect("reads checks and PR state without diff, mergeability, or permission requests", () =>
  Effect.gen(function* () {
    const pullRequest = Result.getOrThrow(
      decodePullRequestJson(`{
      "id": 1, "title": "Checks", "state": "OPEN",
      "source": { "branch": { "name": "feature" } },
      "destination": { "branch": { "name": "main" } },
      "created_on": "2026-09-16T00:00:00Z", "updated_on": "2026-09-16T00:00:00Z",
      "links": { "html": { "href": "https://bitbucket.org/acme/web/pull-requests/1" } }
    }`),
    );
    let limited = false;
    const provider = yield* make.pipe(
      Effect.provide(
        Layer.mock(BitbucketPullRequestApi.BitbucketPullRequestApi)({
          getPullRequest: () => Effect.succeed(pullRequest),
          listChecks: () =>
            limited
              ? Effect.fail(
                  new BitbucketApi.BitbucketResponseError({
                    operation: "request",
                    status: 429,
                    responseBodyLength: 0,
                    retryAt: 120_000,
                  }),
                )
              : Effect.succeed([
                  { name: "build", status: "failure" as const, description: null, url: null },
                ]),
        }),
      ),
    );
    const read = provider.getChangeRequestChecks;
    if (read === undefined) return yield* Effect.die("checks read missing");
    const input = { cwd: "/repo", repository: "acme/web", host: "bitbucket.org", number: 1 };
    expect((yield* read(input)).checks[0]?.status).toBe("failure");
    limited = true;
    expect(yield* Effect.flip(read(input))).toMatchObject({
      reason: "rate-limited",
      retryAt: 120_000,
    });
  }),
);

it.effect("reads diffstat and conflicts once per commit pair and retries a failed read", () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    const called = () => calls.splice(0).toSorted();
    const build = { name: "build", status: "pending" as const, description: null, url: null };
    const serverError = new BitbucketApi.BitbucketResponseError({
      operation: "request",
      status: 500,
      responseBodyLength: 0,
    });
    let sourceCommit = "1111111";
    let conflictsFailing = false;
    const provider = yield* make.pipe(
      Effect.provide(
        Layer.mock(BitbucketPullRequestApi.BitbucketPullRequestApi)({
          getPullRequest: () =>
            Effect.sync(() => {
              calls.push("pullRequest");
              return Result.getOrThrow(
                decodePullRequestJson(
                  JSON.stringify({
                    id: 1,
                    title: "Sync",
                    state: "OPEN",
                    source: { branch: { name: "feature" }, commit: { hash: sourceCommit } },
                    destination: { branch: { name: "main" }, commit: { hash: "2222222" } },
                    created_on: "2026-09-16T00:00:00Z",
                    updated_on: "2026-09-16T00:00:00Z",
                    links: { html: { href: "https://bitbucket.org/acme/web/pull-requests/1" } },
                  }),
                ),
              );
            }),
          getDiffStat: () =>
            Effect.sync(() => {
              calls.push("diffstat");
              return { additions: 3, deletions: 1, changedFiles: 2 };
            }),
          getMergeability: () =>
            Effect.suspend(() => {
              calls.push("conflicts");
              return conflictsFailing
                ? Effect.fail(serverError)
                : Effect.succeed("conflicting" as const);
            }),
          listChecks: () =>
            Effect.sync(() => {
              calls.push("statuses");
              return [build];
            }),
          getRepositoryPermission: () =>
            Effect.sync(() => {
              calls.push("permission");
              return "write" as const;
            }),
        }),
      ),
    );
    const summary = provider.getChangeRequestSummary;
    if (summary === undefined) return yield* Effect.die("summary read missing");
    const input = { cwd: "/repo", repository: "acme/web", host: "bitbucket.org", number: 1 };

    expect(yield* summary(input)).toMatchObject({
      additions: 3,
      changedFiles: 2,
      mergeability: "conflicting",
      checksState: "pending",
    });
    expect(called()).toEqual(["conflicts", "diffstat", "pullRequest", "statuses"]);

    expect(yield* provider.getChangeRequest(input)).toMatchObject({
      additions: 3,
      mergeability: "conflicting",
    });
    expect(called()).toEqual(["permission", "pullRequest", "statuses"]);

    sourceCommit = "3333333";
    conflictsFailing = true;
    expect((yield* summary(input)).mergeability).toBe("unknown");
    expect(called()).toEqual(["conflicts", "diffstat", "pullRequest", "statuses"]);

    conflictsFailing = false;
    expect((yield* summary(input)).mergeability).toBe("conflicting");
    expect(called()).toEqual(["conflicts", "pullRequest", "statuses"]);
  }),
);

it.effect.each([
  { status: "pending", checksState: "pending" },
  { status: "success", checksState: "passing" },
  { status: "failure", checksState: "failing" },
] as const)("rolls up a $status check into the detail's checksState", ({ status, checksState }) =>
  Effect.gen(function* () {
    const pullRequest = Result.getOrThrow(
      decodePullRequestJson(`{
      "id": 1, "title": "Checks", "state": "OPEN",
      "source": { "branch": { "name": "feature" } },
      "destination": { "branch": { "name": "main" } },
      "created_on": "2026-09-16T00:00:00Z", "updated_on": "2026-09-16T00:00:00Z",
      "links": { "html": { "href": "https://bitbucket.org/acme/web/pull-requests/1" } }
    }`),
    );
    const provider = yield* make.pipe(
      Effect.provide(
        Layer.mock(BitbucketPullRequestApi.BitbucketPullRequestApi)({
          getPullRequest: () => Effect.succeed(pullRequest),
          getDiffStat: () => Effect.succeed({ additions: 0, deletions: 0, changedFiles: 0 }),
          getMergeability: () => Effect.succeed("unknown" as const),
          listChecks: () =>
            Effect.succeed([{ name: "build", status, description: null, url: null }]),
          getRepositoryPermission: () => Effect.succeed("write" as const),
        }),
      ),
    );
    const detail = yield* provider.getChangeRequest({
      cwd: "/repo",
      repository: "acme/web",
      host: "bitbucket.org",
      number: 1,
    });

    expect(detail.checksState).toBe(checksState);
  }),
);

it.effect.each([
  { head: "acme/web", base: "none", fork: "write", mergeability: "conflicting", pushHead: false },
  { head: "acme/web", base: "unavailable", fork: "write", mergeability: "conflicting" },
  { head: "fork/web", base: "write", fork: "none", mergeability: "conflicting", pushHead: false },
  { head: "fork/web", base: "read", fork: "write", mergeability: "conflicting", pushHead: true },
  // A refused fork read is a closed workspace only once the same token has answered for the base.
  {
    head: "fork/web",
    base: "read",
    fork: "unavailable",
    mergeability: "conflicting",
    pushHead: false,
  },
  { head: "fork/web", base: "unavailable", fork: "unavailable", mergeability: "conflicting" },
  { head: "fork/web", base: "write", fork: "rate-limited", mergeability: "conflicting" },
  { head: "fork/web", base: "write", fork: "none", mergeability: "mergeable", forkRead: false },
] as const)(
  "reports push access to a $mergeability pull request from $head as $pushHead ($base, $fork)",
  ({ head, base, fork, mergeability, ...expected }) =>
    Effect.gen(function* () {
      const pullRequest = Result.getOrThrow(
        decodePullRequestJson(
          JSON.stringify({
            id: 1,
            title: "Push access",
            state: "OPEN",
            source: { branch: { name: "feature" }, repository: { full_name: head } },
            destination: { branch: { name: "main" }, repository: { full_name: "acme/web" } },
            created_on: "2026-09-16T00:00:00Z",
            updated_on: "2026-09-16T00:00:00Z",
            links: { html: { href: "https://bitbucket.org/acme/web/pull-requests/1" } },
          }),
        ),
      );
      const read: Array<string> = [];
      const provider = yield* make.pipe(
        Effect.provide(
          Layer.mock(BitbucketPullRequestApi.BitbucketPullRequestApi)({
            getPullRequest: () => Effect.succeed(pullRequest),
            getDiffStat: () => Effect.succeed({ additions: 0, deletions: 0, changedFiles: 0 }),
            getMergeability: () => Effect.succeed(mergeability),
            listChecks: () => Effect.succeed([]),
            getRepositoryPermission: ({ repository }) =>
              Effect.suspend(() => {
                read.push(repository);
                const answer = repository === "acme/web" ? base : fork;
                return answer === "rate-limited"
                  ? Effect.fail(
                      new BitbucketApi.BitbucketResponseError({
                        operation: "request",
                        status: 429,
                        responseBodyLength: 0,
                        retryAt: 120_000,
                      }),
                    )
                  : Effect.succeed(answer);
              }),
          }),
        ),
      );
      const detail = yield* provider.getChangeRequest({
        cwd: "/repo",
        repository: "acme/web",
        host: "bitbucket.org",
        number: 1,
      });

      expect(detail.viewerPermissions.pushHead).toBe(
        "pushHead" in expected ? expected.pushHead : undefined,
      );
      expect(read.includes("fork/web")).toBe(head === "fork/web" && !("forkRead" in expected));
    }),
);

it.effect("serves only Bitbucket Cloud hosts unless an API base url is configured", () =>
  Effect.gen(function* () {
    const servedHosts = (env: Record<string, string>) =>
      make.pipe(
        Effect.map(({ servesHost }) =>
          ["bitbucket.org", "altssh.bitbucket.org", "bitbucket.example.com"].filter(
            (host) => servesHost?.(host) === true,
          ),
        ),
        Effect.provide(
          Layer.merge(
            Layer.mock(BitbucketPullRequestApi.BitbucketPullRequestApi)({}),
            ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
          ),
        ),
      );

    expect(yield* servedHosts({})).toEqual(["bitbucket.org", "altssh.bitbucket.org"]);
    expect(
      yield* servedHosts({ T3CODE_BITBUCKET_API_BASE_URL: "https://bitbucket.example.com/api" }),
    ).toEqual(["bitbucket.org", "altssh.bitbucket.org", "bitbucket.example.com"]);
  }),
);

describe("bitbucketViewerPermissions", () => {
  it("keeps merge from credentials that can only read the repository", () => {
    expect(bitbucketViewerPermissions({ canWrite: false })).toEqual({
      actions: ["close"],
      comment: true,
      resolve: true,
      verdicts: ["comment", "approve", "request-changes"],
      requestReviewers: true,
    });
  });
});
