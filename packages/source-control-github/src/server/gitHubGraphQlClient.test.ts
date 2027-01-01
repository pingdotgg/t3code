import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as GraphQLClient from "effect/graphql/GraphQLClient";
import * as GraphQLResolver from "effect/graphql/GraphQLResolver";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as GitHubRest from "./GitHubRest.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubGraphQlClient from "./gitHubGraphQlClient.ts";
import * as GitHubQuota from "./GitHubQuota.ts";
import * as GitHubReadToken from "./GitHubReadToken.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import { PullRequestBatchesGraphQLGroup } from "./pullRequestBatches.graphql.ts";
import { PullRequestListingsGraphQLGroup } from "./pullRequestListings.graphql.ts";
import { PullRequestMutationsGraphQLGroup } from "./pullRequestMutations.graphql.ts";
import { PullRequestReadsGraphQLGroup } from "./pullRequestReads.graphql.ts";
import { PullRequestReviewsGraphQLGroup } from "./pullRequestReviews.graphql.ts";
import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";
import { VcsProcessExitError } from "@t3tools/contracts/vcs";
import * as HttpClientError from "effect/http/HttpClientError";

const appSignedOut = Layer.mock(GitHubAppSignIn.GitHubAppSignIn)({
  enabled: false,
  token: () => Effect.succeedNone,
  invalidate: () => Effect.void,
});

const NOW = Date.parse("2026-10-05T12:00:00.000Z");

function harness(
  respond: (request: HttpClientRequest.HttpClientRequest) => Response | "unreachable",
  options?: {
    readonly appToken?: string;
    readonly account?: string;
    /** What each run of the read token command prints; null exits non-zero. Unset, it is unset. */
    readonly readTokens?: ReadonlyArray<string | null>;
  },
) {
  const requests: Array<HttpClientRequest.HttpClientRequest> = [];
  let invalidations = 0;
  const commandRuns: Array<SourceControlHost.SourceControlProcessInput> = [];
  const readTokens = [...(options?.readTokens ?? [])];
  const readToken = GitHubReadToken.layer.pipe(
    Layer.provide(
      TestSourceControlHost.layer({
        process: {
          run: (input) =>
            Effect.suspend(() => {
              commandRuns.push(input);
              const token = readTokens.shift();
              return token === undefined || token === null
                ? Effect.fail(
                    new VcsProcessExitError({
                      operation: input.operation,
                      command: input.command,
                      cwd: input.cwd,
                      exitCode: 1,
                      detail: "no installation token",
                    }),
                  )
                : Effect.succeed(TestSourceControlHost.processOutput(`${token}\n`));
            }),
        },
      }),
    ),
    Layer.provide(
      Layer.succeed(
        HostProcess.Environment,
        options?.readTokens === undefined
          ? {}
          : { [GitHubReadToken.COMMAND_VARIABLE]: "/opt/read-token" },
      ),
    ),
  );
  const services = Layer.mergeAll(
    Layer.succeed(GitHubCredentials.GitHubCredentials, {
      get: (host) =>
        Effect.succeed({
          host,
          token: Redacted.make("secret"),
          source: "gh" as const,
          ...(options?.account === undefined ? {} : { account: options.account }),
          fingerprint: `${host}:secret`,
        }),
      saved: () => Effect.succeedNone,
      fingerprint: (host, token) => Effect.succeed(`${host}:${token}`),
      invalidate: () =>
        Effect.sync(() => {
          invalidations++;
        }),
    }),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        requests.push(request);
        const response = respond(request);
        return response === "unreachable"
          ? Effect.fail(
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({ request }),
              }),
            )
          : Effect.succeed(HttpClientResponse.fromWeb(request, response));
      }),
    ),
    GitHubQuota.layer,
    SourceControlRateLimit.layer,
    readToken,
    options?.appToken === undefined
      ? appSignedOut
      : Layer.mock(GitHubAppSignIn.GitHubAppSignIn)({
          enabled: true,
          token: () => Effect.succeedSome(options.appToken ?? ""),
          invalidate: () => Effect.void,
        }),
  );
  const layer = GitHubRest.layer.pipe(Layer.provideMerge(services));
  return { layer, requests, invalidations: () => invalidations, commandRuns };
}

const json = (body: unknown, init?: ResponseInit) =>
  new Response(JSON.stringify(body), {
    ...init,
    headers: { "content-type": "application/json", ...init?.headers },
  });

const makeStatsLookup = Effect.gen(function* () {
  const client = yield* GraphQLClient.make(
    PullRequestBatchesGraphQLGroup.middleware(GitHubGraphQlClient.GitHubGraphQlAuth),
  ).pipe(Effect.provide(GitHubGraphQlClient.layer));
  const resolver = GraphQLResolver.aliased(client.PullRequestStats, {
    batchKey: GitHubGraphQlClient.batchKey,
  });
  return (host: string, number = 7) =>
    GraphQLResolver.request({ owner: "acme", name: "web", number }, resolver).pipe(
      Effect.provideService(GitHubGraphQlClient.GitHubGraphQlTarget, { host, operation: "stats" }),
    );
});

const readStats = (host: string, number?: number) =>
  Effect.flatMap(makeStatsLookup, (lookup) => lookup(host, number));

const stats = { additions: 3, deletions: 1 };
const resetAt = NOW + 600_000;
const exhausted = (resource: string) => ({
  "x-ratelimit-resource": resource,
  "x-ratelimit-limit": "10000",
  "x-ratelimit-remaining": "0",
  "x-ratelimit-reset": String(resetAt / 1000),
});

describe("GitHubGraphQlAuth", () => {
  it.effect("asks again with the user's own credential when the app token gets NOT_FOUND", () => {
    const { layer, requests } = harness(
      (request) =>
        request.headers["authorization"] === "Bearer app-token"
          ? json({
              data: { _0_repository: null },
              errors: [{ type: "NOT_FOUND", message: "Could not resolve to a Repository" }],
            })
          : json({ data: { _0_repository: { pullRequest: stats } } }),
      { appToken: "app-token" },
    );
    return Effect.gen(function* () {
      expect(yield* readStats("github.com")).toEqual({ repository: { pullRequest: stats } });
      expect(requests.map((request) => request.headers["authorization"])).toEqual([
        "Bearer app-token",
        "Bearer secret",
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "sends each host's lookups to its own endpoint with its token, never in one batch",
    () => {
      const { layer, requests } = harness(() =>
        json({ data: { _0_repository: { pullRequest: stats } } }),
      );
      return Effect.gen(function* () {
        const lookup = yield* makeStatsLookup;
        yield* Effect.all([lookup("github.com"), lookup("github.acme.test")], {
          concurrency: "unbounded",
        });
        expect(requests.map((request) => request.url).toSorted()).toEqual([
          "https://api.github.com/graphql",
          "https://github.acme.test/api/graphql",
        ]);
        expect(requests[0]?.headers["authorization"]).toBe("Bearer secret");
        expect(requests[0]?.headers["x-github-api-version"]).toBe("2022-11-28");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "batches a repository's lookups only with lookups read as the same account, which a rule picks over the app",
    () => {
      const requests: Array<HttpClientRequest.HttpClientRequest> = [];
      const layer = GitHubRest.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            Layer.succeed(GitHubCredentials.GitHubCredentials, {
              // A rule reads `acme` as `work`; every other repository as the host's own login.
              get: (host, repository) =>
                Effect.succeed({
                  host,
                  token: Redacted.make(repository === "acme/web" ? "work-token" : "personal-token"),
                  source: "gh" as const,
                  fingerprint: `${host}:${repository === "acme/web" ? "work" : "personal"}`,
                  ...(repository === "acme/web" ? { ruled: true } : {}),
                }),
              saved: () => Effect.succeedNone,
              fingerprint: (host, token) => Effect.succeed(`${host}:${token}`),
              invalidate: () => Effect.void,
            }),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) => {
                requests.push(request);
                return Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    json({
                      data: {
                        _0_repository: { pullRequest: stats },
                        _1_repository: { pullRequest: stats },
                      },
                    }),
                  ),
                );
              }),
            ),
            GitHubQuota.layer,
            SourceControlRateLimit.layer,
            Layer.mock(GitHubAppSignIn.GitHubAppSignIn)({
              enabled: true,
              token: () => Effect.succeedSome("app-token"),
              invalidate: () => Effect.void,
            }),
          ),
        ),
      );
      return Effect.gen(function* () {
        const policy = yield* GitHubRequestPolicy.GitHubRequestPolicy;
        const client = yield* GraphQLClient.make(
          PullRequestBatchesGraphQLGroup.middleware(GitHubGraphQlClient.GitHubGraphQlAuth),
        ).pipe(Effect.provide(GitHubGraphQlClient.layer));
        const resolver = GraphQLResolver.aliased(client.PullRequestStats, {
          batchKey: GitHubGraphQlClient.batchKey,
        });
        const lookup = (owner: string, number: number) =>
          policy.withRepositoryAccount(
            { host: "github.com", repository: `${owner}/web` },
            GraphQLResolver.request({ owner, name: "web", number }, resolver).pipe(
              Effect.provideService(GitHubGraphQlClient.GitHubGraphQlTarget, {
                host: "github.com",
                operation: "stats",
              }),
            ),
          );
        yield* Effect.all([lookup("acme", 1), lookup("someone", 2), lookup("other", 3)], {
          concurrency: "unbounded",
        });
        const bodyFor = (token: string) => {
          const body = requests.find(
            (request) => request.headers["authorization"] === `Bearer ${token}`,
          )?.body;
          return body?._tag === "Uint8Array" ? new TextDecoder().decode(body.body) : "";
        };
        expect(requests.map((request) => request.headers["authorization"]).toSorted()).toEqual([
          "Bearer app-token",
          "Bearer work-token",
        ]);
        expect(bodyFor("work-token")).toContain('"acme"');
        expect(bodyFor("work-token")).not.toContain('"someone"');
        expect(bodyFor("app-token")).toContain('"someone"');
        expect(bodyFor("app-token")).toContain('"other"');
        expect(bodyFor("app-token")).not.toContain('"acme"');
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("keeps a shared pause when a RATE_LIMITED answer omits the quota resource", () => {
    const reset = Math.floor(NOW / 1000) + 600;
    const { layer, requests } = harness(() =>
      json(
        { data: null, errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] },
        { headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) } },
      ),
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const first = yield* Effect.flip(readStats("github.com"));
      expect(first).toMatchObject({ _tag: "GitHubApiRateLimitError", retryAt: reset * 1000 });
      const api = yield* GitHubRest.GitHubRest;
      const rest = yield* Effect.flip(
        api.rest({ host: "github.com", operation: "stack", path: "repos/acme/web/stacks" }),
      );
      expect(rest).toMatchObject({ _tag: "SourceControlRateLimitPausedError" });
      expect(requests).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each(["graphql", "core"] as const)(
    "only pauses the exhausted %s quota for the credential that spent it",
    (resource) => {
      const headers = exhausted(resource);
      const { layer, requests } = harness((request) => {
        if (requests.length === 1) {
          return resource === "graphql"
            ? json(
                {
                  data: null,
                  errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }],
                },
                { headers },
              )
            : json({ message: "API rate limit exceeded" }, { status: 403, headers });
        }
        return request.url.endsWith("/graphql")
          ? json({ data: { _0_repository: { pullRequest: stats } } })
          : json({ login: "octocat" });
      });
      return Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const api = yield* GitHubRest.GitHubRest;
        const graphql = Effect.asVoid(readStats("github.com"));
        const rest = Effect.asVoid(
          api.rest({ host: "github.com", operation: "user", path: "user" }),
        );
        const [blocked, available] =
          resource === "graphql" ? ([graphql, rest] as const) : ([rest, graphql] as const);
        expect(yield* Effect.flip(blocked)).toMatchObject({
          _tag: "GitHubApiRateLimitError",
          retryAt: resetAt,
          resource,
        });
        yield* available;
        expect(
          yield* Effect.flip(
            blocked.pipe(Effect.provideService(SourceControlRateLimit.Interactive, true)),
          ),
        ).toMatchObject({
          _tag: "SourceControlRateLimitPausedError",
          retryAt: resetAt,
          resource,
        });
        yield* blocked.pipe(Effect.provideService(SourceControlRateLimit.CredentialScope, "other"));
        expect(requests).toHaveLength(3);
        yield* TestClock.setTime(resetAt);
        yield* blocked;
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("traces batch cost and quota without exposing the request", () => {
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const { layer, requests } = harness(() =>
      json(
        {
          data: {
            _0_repository: { pullRequest: stats },
            _1_repository: null,
            rateLimit: { cost: 17 },
          },
        },
        { headers: { "x-ratelimit-remaining": "4990", "x-ratelimit-resource": "graphql" } },
      ),
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const lookup = yield* makeStatsLookup;
      const results = yield* Effect.all([lookup("github.com", 4242), lookup("github.com", 4243)], {
        concurrency: "unbounded",
      });
      expect(results).toEqual([{ repository: { pullRequest: stats } }, { repository: null }]);
      expect(requests).toHaveLength(1);
      const body = requests[0]!.body;
      if (body._tag !== "Uint8Array") throw new Error("Expected a JSON request");
      const sent = new TextDecoder().decode(body.body);
      expect(sent.match(/rateLimit\s*\{\s*cost\s*\}/g)).toHaveLength(1);
      expect(spans.filter((span) => span.attributes.has("github.graphql.cost"))).toHaveLength(1);
      const execute = spans.find((span) => span.name === "GitHubGraphQlAuth.execute")!;
      const attributes = Object.fromEntries(execute.attributes);
      expect(attributes).toMatchObject({
        "github.kind": "graphql",
        "github.operation": "stats",
        "github.graphql.operation_name": "PullRequestStats",
        "github.graphql.cost": 17,
        "http.response.status_code": 200,
        "github.ratelimit.remaining": 4990,
        "github.ratelimit.resource": "graphql",
      });
      expect(String(attributes["github.graphql.query_hash"])).toMatch(/^[0-9a-f]{8}$/);
      const everything = JSON.stringify(spans.map((span) => Object.fromEntries(span.attributes)));
      expect(everything).not.toContain("additions");
      expect(everything).not.toContain("acme");
      expect(everything).not.toContain("4242");
      expect(everything).not.toContain("secret");
      expect(spans.some((span) => span.attributes.has("url.full"))).toBe(false);
    }).pipe(Effect.provide(layer), Effect.withTracer(tracer));
  });

  it.effect("backs off across APIs on secondary limits while primary quota remains", () => {
    const { layer } = harness(() =>
      json(
        { message: "You have exceeded a secondary rate limit." },
        {
          status: 403,
          headers: {
            ...exhausted("graphql"),
            "x-ratelimit-remaining": "4900",
            "x-ratelimit-reset": String(NOW / 1000 + 2400),
          },
        },
      ),
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const host = "github.com";
      const api = yield* GitHubRest.GitHubRest;
      const rest = api.rest({ host, operation: "user", path: "user" });
      for (const retryAt of [NOW + 60_000, NOW + 180_000]) {
        expect(yield* Effect.flip(readStats(host))).toMatchObject({
          _tag: "GitHubApiRateLimitError",
          retryAt,
        });
        expect(yield* Effect.flip(rest)).toMatchObject({
          _tag: "SourceControlRateLimitPausedError",
          retryAt,
        });
        yield* TestClock.setTime(retryAt);
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("reads a 403 secondary limit as a rate limit, and a 401 as a refused token", () => {
    const answers = [
      json({ message: "You have exceeded a secondary rate limit." }, { status: 403 }),
      json({ message: "Bad credentials" }, { status: 401 }),
      json(
        { data: null, errors: [{ message: "You have exceeded a secondary rate limit." }] },
        { status: 403, headers: { ...exhausted("graphql"), "retry-after": "90" } },
      ),
      json(
        { message: "You have exceeded a secondary rate limit." },
        { status: 403, headers: exhausted("graphql") },
      ),
      json({ login: "octocat" }),
    ];
    const { layer, invalidations } = harness(() => answers.shift()!);
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      expect((yield* Effect.flip(readStats("github.com")))._tag).toBe("GitHubApiRateLimitError");
      expect((yield* Effect.flip(readStats("github.example")))._tag).toBe(
        "GitHubApiAuthenticationError",
      );
      expect(yield* Effect.flip(readStats("github.acme.test"))).toMatchObject({
        _tag: "GitHubApiRateLimitError",
        retryAt: NOW + 90_000,
      });
      const host = "github.secondary.test";
      expect((yield* Effect.flip(readStats(host)))._tag).toBe("GitHubApiRateLimitError");
      const api = yield* GitHubRest.GitHubRest;
      const rest = api.rest({ host, operation: "user", path: "user" });
      expect(yield* Effect.flip(rest)).toMatchObject({
        _tag: "SourceControlRateLimitPausedError",
        retryAt: resetAt,
      });
      // A user action on the other API still goes out during the shared pause.
      yield* rest.pipe(Effect.provideService(SourceControlRateLimit.Interactive, true));
      expect(answers).toHaveLength(0);
      expect(invalidations()).toBe(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps the quota reserve for interactive requests", () => {
    const reset = Math.floor(NOW / 1000) + 600;
    const { layer, requests } = harness(() =>
      json(
        { data: { _0_repository: { pullRequest: stats } } },
        {
          headers: {
            "x-ratelimit-resource": "graphql",
            "x-ratelimit-limit": "5000",
            "x-ratelimit-remaining": "100",
            "x-ratelimit-reset": String(reset),
          },
        },
      ),
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      yield* readStats("github.com", 1).pipe(
        Effect.provideService(SourceControlRateLimit.Interactive, true),
      );
      const background = yield* Effect.flip(readStats("github.com", 2));
      expect(background._tag).toBe("SourceControlRateLimitPausedError");
      expect(requests).toHaveLength(1);
      const api = yield* GitHubRest.GitHubRest;
      yield* api.rest({ host: "github.com", operation: "user", path: "user" });
      expect(requests).toHaveLength(2);
    }).pipe(Effect.provide(layer));
  });
});

const INSTALLATION = "Bearer installation-token";
const USER = "Bearer secret";
const NOT_FOUND = () =>
  json({
    data: { _0_repository: null },
    errors: [{ type: "NOT_FOUND", message: "Could not resolve to a Repository" }],
  });
const answered = () => json({ data: { _0_repository: { pullRequest: stats } } });
const authorizations = (requests: ReadonlyArray<HttpClientRequest.HttpClientRequest>) =>
  requests.map((request) => request.headers["authorization"]);

const github = { host: "github.com", operation: "test" };
const viewerPermissions = Effect.gen(function* () {
  const client = yield* GraphQLClient.make(
    PullRequestReadsGraphQLGroup.middleware(GitHubGraphQlClient.GitHubGraphQlAuth),
  ).pipe(Effect.provide(GitHubGraphQlClient.layer));
  return yield* client
    .ViewerPermissions({ owner: "acme", name: "web", number: 7 })
    .pipe(GitHubGraphQlClient.call(github));
});
const readsClient = GraphQLClient.make(
  PullRequestReadsGraphQLGroup.middleware(GitHubGraphQlClient.GitHubGraphQlAuth),
).pipe(Effect.provide(GitHubGraphQlClient.layer));
const detailVariables = { owner: "acme", name: "web", number: 7, headRef: "refs/pull/7/head" };
const pullRequestCore = Effect.gen(function* () {
  const client = yield* readsClient;
  return yield* client
    .PullRequestCore({
      ...detailVariables,
      required: true,
      detailedChecks: true,
      requestedReviewers: 100,
      mergeQueue: true,
      branchRules: true,
    })
    .pipe(GitHubGraphQlClient.call(github));
});
const viewerStanding = Effect.gen(function* () {
  const client = yield* readsClient;
  return yield* client
    .PullRequestViewerStanding({ owner: "acme", name: "web", number: 7 })
    .pipe(GitHubGraphQlClient.call(github));
});
const addReaction = Effect.gen(function* () {
  const client = yield* GraphQLClient.make(
    PullRequestMutationsGraphQLGroup.middleware(GitHubGraphQlClient.GitHubGraphQlAuth),
  ).pipe(Effect.provide(GitHubGraphQlClient.layer));
  return yield* client
    .AddReaction({ subjectId: "PR_7", content: "HEART" })
    .pipe(GitHubGraphQlClient.call(github));
});
const searchPullRequests = Effect.gen(function* () {
  const client = yield* GraphQLClient.make(
    PullRequestListingsGraphQLGroup.middleware(GitHubGraphQlClient.GitHubGraphQlAuth),
  ).pipe(Effect.provide(GitHubGraphQlClient.layer));
  return yield* client
    .PullRequestSearch({ q: "is:pr repo:acme/web", first: 10, stats: false, brief: false })
    .pipe(GitHubGraphQlClient.call(github));
});
const reviewsClient = GraphQLClient.make(
  PullRequestReviewsGraphQLGroup.middleware(GitHubGraphQlClient.GitHubGraphQlAuth),
).pipe(Effect.provide(GitHubGraphQlClient.layer));
const pullRequest = { owner: "acme", name: "web", number: 7 };
const pullRequestActivity = Effect.gen(function* () {
  const client = yield* readsClient;
  return yield* client
    .PullRequestActivity({ ...pullRequest, head: true, withComments: true, withReviews: true })
    .pipe(GitHubGraphQlClient.call(github));
});
const reviewThreads = Effect.gen(function* () {
  const client = yield* reviewsClient;
  return yield* client
    .ReviewThreads({ ...pullRequest, requestedReviewers: 50 })
    .pipe(GitHubGraphQlClient.call(github));
});
const reviewThreadPages = Effect.gen(function* () {
  const client = yield* reviewsClient;
  return yield* client
    .ReviewThreadPages({ ...pullRequest, after: "cursor" })
    .pipe(GitHubGraphQlClient.call(github));
});
const reviewThreadComments = Effect.gen(function* () {
  const client = yield* reviewsClient;
  return yield* client
    .ReviewThreadComments({ ...pullRequest, threadId: "PRRT_1" })
    .pipe(GitHubGraphQlClient.call(github));
});
const reviewDismissals = Effect.gen(function* () {
  const client = yield* reviewsClient;
  return yield* client.ReviewDismissals(pullRequest).pipe(GitHubGraphQlClient.call(github));
});
const readUser = Effect.gen(function* () {
  const api = yield* GitHubRest.GitHubRest;
  return yield* api.rest({ host: "github.com", operation: "user", path: "user" });
});
const rest = (input: { readonly path: string; readonly method?: "GET" | "POST" }) =>
  Effect.gen(function* () {
    const api = yield* GitHubRest.GitHubRest;
    return yield* api.rest({ host: "github.com", operation: "test", ...input });
  });
const rateLimited = (reset: number) =>
  json(
    { data: null, errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] },
    { headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) } },
  );

describe("GitHubGraphQlAuth with an installation read token", () => {
  it.effect("answers a read any reader shares with the token the command prints", () => {
    const { layer, requests, commandRuns } = harness(answered, {
      readTokens: ["installation-token"],
    });
    return Effect.gen(function* () {
      expect(yield* readStats("github.com")).toEqual({ repository: { pullRequest: stats } });
      expect(authorizations(requests)).toEqual([INSTALLATION]);
      expect(commandRuns).toMatchObject([{ command: "/opt/read-token", args: [] }]);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    { name: "a read of the viewer's own standing", call: viewerPermissions },
    { name: "a pull request's viewer standing", call: viewerStanding },
    { name: "a write", call: addReaction },
    { name: "a search, which leaves out what the reader cannot see", call: searchPullRequests },
    { name: "a REST read of the viewer", call: readUser },
    {
      name: "a REST write",
      call: rest({ path: "repos/acme/web/issues/7/comments", method: "POST" }),
    },
    { name: "REST reviews", call: rest({ path: "repos/acme/web/pulls/7/reviews" }) },
  ])("keeps the user's own credential for $name", ({ call }) => {
    const { layer, requests } = harness(answered, { readTokens: ["installation-token"] });
    return Effect.gen(function* () {
      yield* readStats("github.com");
      yield* Effect.ignore(call);
      expect(authorizations(requests)).toEqual([INSTALLATION, USER]);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    { name: "NOT_FOUND", answer: NOT_FOUND },
    {
      name: "FORBIDDEN",
      answer: () =>
        json({
          data: { _0_repository: null },
          errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }],
        }),
    },
    {
      name: "HTTP 403 not accessible by integration",
      answer: () => json({ message: "Resource not accessible by integration" }, { status: 403 }),
    },
    {
      name: "a refused token",
      answer: () => json({ message: "Bad credentials" }, { status: 401 }),
    },
    { name: "a server error", answer: () => new Response("bad gateway", { status: 502 }) },
    { name: "no answer at all", answer: () => "unreachable" as const },
  ])("hands the user's credential a read the installation meets with $name", ({ answer }) => {
    const { layer, requests, invalidations } = harness(
      (request) => (request.headers["authorization"] === INSTALLATION ? answer() : answered()),
      { readTokens: ["installation-token"] },
    );
    return Effect.gen(function* () {
      expect(yield* readStats("github.com")).toEqual({ repository: { pullRequest: stats } });
      expect(authorizations(requests)).toEqual([INSTALLATION, USER]);
      expect(invalidations()).toBe(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "pauses only the installation when it is rate limited, and the user's reads go on",
    () => {
      const reset = Math.floor(NOW / 1000) + 600;
      const { layer, requests } = harness(
        (request) =>
          request.headers["authorization"] === INSTALLATION
            ? json(
                {
                  data: null,
                  errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }],
                },
                { headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) } },
              )
            : answered(),
        { readTokens: ["installation-token"] },
      );
      return Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        expect(yield* readStats("github.com", 1)).toEqual({ repository: { pullRequest: stats } });
        yield* readStats("github.com", 2);
        yield* Effect.ignore(callStats({ allowReserve: true }));
        yield* readUser;
        expect(authorizations(requests)).toEqual([INSTALLATION, USER, USER, USER, USER]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("answers a pull request's detail, which leaves the viewer out, with the token", () => {
    const { layer, requests } = harness(answered, { readTokens: ["installation-token"] });
    return Effect.gen(function* () {
      yield* Effect.ignore(pullRequestCore);
      expect(authorizations(requests)).toEqual([INSTALLATION]);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    { name: "activity", call: pullRequestActivity },
    { name: "review threads", call: reviewThreads },
    { name: "later review thread pages", call: reviewThreadPages },
    { name: "a thread's later comments", call: reviewThreadComments },
    { name: "review dismissals", call: reviewDismissals },
  ])("answers a pull request's $name, which leave the viewer out, with the token", ({ call }) => {
    const { layer, requests } = harness(answered, { readTokens: ["installation-token"] });
    return Effect.gen(function* () {
      yield* Effect.ignore(call);
      expect(authorizations(requests)).toEqual([INSTALLATION]);
    }).pipe(Effect.provide(layer));
  });

  it("keeps reviews on the user's credential unless their states leave a pending review out", () => {
    expect(GitHubGraphQlClient.readsPendingReviews("{reviews(first:100){nodes{id}}}")).toBe(true);
    expect(
      GitHubGraphQlClient.readsPendingReviews("{reviews(first:100 states:[PENDING APPROVED]){id}}"),
    ).toBe(true);
    expect(GitHubGraphQlClient.readsPendingReviews("{reviews(first:100 states:$states){id}}")).toBe(
      true,
    );
    expect(
      GitHubGraphQlClient.readsPendingReviews(
        "{reviews(first:100 states:[APPROVED COMMENTED]){id}latestReviews(first:1){id}}",
      ),
    ).toBe(false);
  });

  it.effect("answers a REST read of a repository with the token", () => {
    const { layer, requests } = harness(answered, { readTokens: ["installation-token"] });
    return Effect.gen(function* () {
      yield* rest({ path: "repos/acme/web/actions/runs?head_sha=abc&per_page=100" });
      yield* rest({ path: "/repos/acme/web" });
      expect(authorizations(requests)).toEqual([INSTALLATION, INSTALLATION]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("moves to the command's next token when one runs out, within the same read", () => {
    const reset = Math.floor(NOW / 1000) + 600;
    const { layer, requests, commandRuns } = harness(
      (request) =>
        request.headers["authorization"] === "Bearer first-token" ? rateLimited(reset) : answered(),
      { readTokens: ["first-token", "second-token"] },
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      yield* readStats("github.com", 1);
      yield* rest({ path: "repos/acme/web/actions/runs" });
      expect(authorizations(requests)).toEqual([
        "Bearer first-token",
        "Bearer second-token",
        "Bearer second-token",
      ]);
      expect(commandRuns[0]?.env?.["GH_READ_TOKEN_SPENT"]).toBeUndefined();
      expect(commandRuns[1]?.env).toMatchObject({
        GH_READ_TOKEN_SPENT: "first-token",
        GH_READ_TOKEN_SPENT_UNTIL: String(reset),
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("never sends a spent token before its reset, even when the command prints it", () => {
    const reset = Math.floor(NOW / 1000) + 600;
    const { layer, requests } = harness(
      (request) =>
        request.headers["authorization"] === INSTALLATION ? rateLimited(reset) : answered(),
      { readTokens: ["installation-token", "installation-token", "installation-token"] },
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      yield* readStats("github.com", 1);
      yield* TestClock.adjust("30 seconds");
      yield* readStats("github.com", 2);
      expect(authorizations(requests)).toEqual([INSTALLATION, USER, USER]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("gives up on tokens after a few hops when the command keeps minting spent ones", () => {
    const reset = Math.floor(NOW / 1000) + 600;
    const minted = Array.from({ length: 20 }, (_, index) => `minted-${index}`);
    const { layer, requests } = harness(
      (request) =>
        String(request.headers["authorization"]).startsWith("Bearer minted-")
          ? rateLimited(reset)
          : answered(),
      { readTokens: minted },
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      yield* readStats("github.com", 1);
      expect(authorizations(requests).at(-1)).toBe(USER);
      expect(requests.length).toBeLessThanOrEqual(9);
    }).pipe(Effect.provide(layer));
  });

  it.effect("spends the installation's whole quota, keeping the reserve for the user", () => {
    const reset = Math.floor(NOW / 1000) + 600;
    const { layer, requests } = harness(
      (request) =>
        request.headers["authorization"] === INSTALLATION
          ? json(
              { data: { _0_repository: { pullRequest: stats } } },
              {
                headers: {
                  "x-ratelimit-resource": "graphql",
                  "x-ratelimit-limit": "5000",
                  "x-ratelimit-remaining": "100",
                  "x-ratelimit-reset": String(reset),
                },
              },
            )
          : answered(),
      { readTokens: ["installation-token"] },
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      yield* readStats("github.com", 1);
      yield* Effect.ignore(viewerPermissions);
      yield* readStats("github.com", 2);
      expect(authorizations(requests)).toEqual([INSTALLATION, USER, INSTALLATION]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("runs the command again once GitHub refuses its token", () => {
    const { layer, requests, commandRuns } = harness(
      (request) =>
        request.headers["authorization"] === "Bearer first-token"
          ? json({ message: "Bad credentials" }, { status: 401 })
          : answered(),
      { readTokens: ["first-token", "second-token"] },
    );
    return Effect.gen(function* () {
      yield* readStats("github.com", 1);
      yield* readStats("github.com", 2);
      expect(authorizations(requests)).toEqual(["Bearer first-token", USER, "Bearer second-token"]);
      expect(commandRuns).toHaveLength(2);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "never sends a refused token again, and asks a failing command again after 30 s",
    () => {
      const { layer, requests, commandRuns } = harness(
        (request) =>
          request.headers["authorization"] === "Bearer first-token" ||
          request.headers["authorization"] === "Bearer second-token"
            ? json({ message: "Bad credentials" }, { status: 401 })
            : answered(),
        { readTokens: ["first-token", "first-token", "second-token", "first-token"] },
      );
      return Effect.gen(function* () {
        yield* readStats("github.com", 1);
        yield* readStats("github.com", 2);
        yield* readStats("github.com", 3);
        expect(commandRuns).toHaveLength(2);
        yield* TestClock.adjust("30 seconds");
        yield* readStats("github.com", 4);
        yield* readStats("github.com", 5);
        expect(authorizations(requests)).toEqual([
          "Bearer first-token",
          USER,
          USER,
          USER,
          "Bearer second-token",
          USER,
          USER,
        ]);
        expect(commandRuns).toHaveLength(4);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("runs the command once per five minutes", () => {
    const { layer, requests, commandRuns } = harness(answered, {
      readTokens: ["first-token", "second-token"],
    });
    return Effect.gen(function* () {
      yield* readStats("github.com", 1);
      yield* TestClock.adjust("4 minutes");
      yield* readStats("github.com", 2);
      yield* TestClock.adjust("2 minutes");
      yield* readStats("github.com", 3);
      expect(authorizations(requests)).toEqual([
        "Bearer first-token",
        "Bearer first-token",
        "Bearer second-token",
      ]);
      expect(commandRuns).toHaveLength(2);
    }).pipe(Effect.provide(layer));
  });

  it.effect("sends every read with the user's credential when no command is set", () => {
    const { layer, requests, commandRuns } = harness(answered);
    return Effect.gen(function* () {
      yield* readStats("github.com");
      expect(authorizations(requests)).toEqual([USER]);
      expect(commandRuns).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "keeps a read under a pinned credential on it, where the installation could see more",
    () => {
      const { layer, requests, commandRuns } = harness(
        (request) => (request.headers["authorization"] === INSTALLATION ? answered() : NOT_FOUND()),
        { readTokens: ["installation-token"] },
      );
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(readStats("github.com"));
        expect(exit._tag).toBe("Failure");
        expect(authorizations(requests)).toEqual(["Bearer pinned"]);
        expect(commandRuns).toHaveLength(0);
      }).pipe(
        Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, {
          host: "github.com",
          token: Redacted.make("pinned"),
          credentialFingerprint: "github.com:pinned",
        }),
        Effect.provide(layer),
      );
    },
  );

  it.effect.each([
    { name: "answers it", installation: "answers", expected: [INSTALLATION] },
    { name: "cannot see it", installation: "missing", expected: [INSTALLATION, "Bearer pinned"] },
  ])(
    "sends a read whose reader is checked apart to the installation despite a pin, which $name",
    ({ installation, expected }) => {
      const found = () => json({ data: { repository: { pullRequest: stats } } });
      const { layer, requests } = harness(
        (request) =>
          request.headers["authorization"] === INSTALLATION && installation === "missing"
            ? NOT_FOUND()
            : found(),
        { readTokens: ["installation-token"] },
      );
      return Effect.gen(function* () {
        expect(yield* callStats({ readerChecked: true })).toEqual({
          repository: { pullRequest: stats },
        });
        expect(authorizations(requests)).toEqual(expected);
      }).pipe(
        Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, {
          host: "github.com",
          token: Redacted.make("pinned"),
          credentialFingerprint: "github.com:pinned",
        }),
        Effect.provide(layer),
      );
    },
  );
});

const callStats = (target: Partial<GitHubGraphQlClient.GitHubGraphQlTarget["Service"]> = {}) =>
  Effect.gen(function* () {
    const client = yield* GraphQLClient.make(
      PullRequestBatchesGraphQLGroup.middleware(GitHubGraphQlClient.GitHubGraphQlAuth),
    ).pipe(Effect.provide(GitHubGraphQlClient.layer));
    return yield* client
      .PullRequestStats({ owner: "acme", name: "web", number: 7 })
      .pipe(GitHubGraphQlClient.call({ host: "github.com", operation: "stats", ...target }));
  });

describe("call", () => {
  it.effect("fails an answer whose errors all say NOT_FOUND as a missing resource", () => {
    const { layer } = harness(
      () =>
        json({
          data: { repository: null },
          errors: [
            {
              type: "NOT_FOUND",
              path: ["repository"],
              message: "Could not resolve to a Repository",
            },
          ],
        }),
      { account: "work" },
    );
    return Effect.gen(function* () {
      const error = yield* Effect.flip(callStats());
      expect(error).toMatchObject({
        _tag: "GitHubApiNotFoundError",
        host: "github.com",
        operation: "stats",
        githubErrors: ["Could not resolve to a Repository (at repository)"],
        credential: "gh",
        account: "work",
      });
      expect(error.message).toContain("the gh account work for github.com");
      expect(error.message).not.toContain("secret");
    }).pipe(Effect.provide(layer));
  });
});
