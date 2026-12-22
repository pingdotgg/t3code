import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import {
  HttpClient,
  HttpClientError,
  HttpClientResponse,
  type HttpClientRequest,
} from "effect/http";
import { GraphQLClient, GraphQLResolver } from "effect/graphql";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";

import * as GitHubRest from "./GitHubRest.ts";
import { PinnedGitHubCredential } from "./GitHubRequestPolicy.ts";
import { PullRequestMutationsGraphQLGroup } from "./pullRequestMutations.graphql.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubGraphQlClient from "./gitHubGraphQlClient.ts";
import * as GitHubQuota from "./GitHubQuota.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import { PullRequestBatchesGraphQLGroup } from "./pullRequestBatches.graphql.ts";
import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";

const appSignedOut = Layer.mock(GitHubAppSignIn.GitHubAppSignIn)({
  enabled: false,
  token: () => Effect.succeedNone,
  invalidate: () => Effect.void,
});

const NOW = Date.parse("2026-10-05T12:00:00.000Z");

function harness(
  respond: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Response | Effect.Effect<Response, HttpClientError.HttpClientError>,
  options?: { readonly appToken?: string; readonly account?: string },
) {
  const requests: Array<HttpClientRequest.HttpClientRequest> = [];
  let invalidations = 0;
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
        const answer = respond(request);
        return Effect.isEffect(answer)
          ? answer.pipe(Effect.map((response) => HttpClientResponse.fromWeb(request, response)))
          : Effect.succeed(HttpClientResponse.fromWeb(request, answer));
      }),
    ),
    GitHubQuota.layer,
    SourceControlRateLimit.layer,
    options?.appToken === undefined
      ? appSignedOut
      : Layer.mock(GitHubAppSignIn.GitHubAppSignIn)({
          enabled: true,
          token: () => Effect.succeedSome(options.appToken ?? ""),
          invalidate: () => Effect.void,
        }),
  );
  const layer = GitHubRest.layer.pipe(Layer.provideMerge(services));
  return { layer, requests, invalidations: () => invalidations };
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
  it.effect("shares only overlapping reads under the same credential and releases failures", () => {
    let failing = true;
    const { layer, requests } = harness(() =>
      Effect.delay(
        Effect.sync(() =>
          failing
            ? json({}, { status: 500 })
            : json({ data: { repository: { pullRequest: stats } } }),
        ),
        "1 second",
      ),
    );
    return Effect.gen(function* () {
      const client = yield* GraphQLClient.make(
        PullRequestBatchesGraphQLGroup.middleware(GitHubGraphQlClient.GitHubGraphQlAuth),
      ).pipe(Effect.provide(GitHubGraphQlClient.layer));
      const read = (account: string) =>
        client.PullRequestStats({ owner: "acme", name: "web", number: 7 }).pipe(
          GitHubGraphQlClient.call({ host: "github.com", operation: "stats" }),
          Effect.provideService(PinnedGitHubCredential, {
            host: "github.com",
            token: Redacted.make(account),
            credentialFingerprint: account,
          }),
          Effect.provideService(SourceControlRateLimit.CredentialScope, "shared"),
        );
      const reads = yield* Effect.forEach(
        ["one", "one", "two"],
        (account) => Effect.flip(read(account)),
        {
          concurrency: "unbounded",
        },
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(reads);
      expect(requests.map((request) => request.headers["authorization"]).toSorted()).toEqual([
        "Bearer one",
        "Bearer two",
      ]);
      failing = false;
      const retry = yield* read("one").pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(retry)).toEqual({ repository: { pullRequest: stats } });
    }).pipe(Effect.provide(layer));
  });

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
                        repository: { pullRequest: stats },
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

  it.effect("isolates reads after a mutation and charges each shared query once", () => {
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    let count = 0;
    const { layer } = harness(() => {
      count++;
      if (count === 2) return json({ data: { addReaction: { reaction: { content: "HEART" } } } });
      const repository = count === 1 ? null : { pullRequest: stats };
      return Effect.delay(
        Effect.sync(() => json({ data: { repository, rateLimit: { cost: 17 } } })),
        "1 second",
      );
    });
    return Effect.gen(function* () {
      const client = yield* GraphQLClient.make(
        PullRequestBatchesGraphQLGroup.middleware(GitHubGraphQlClient.GitHubGraphQlAuth),
      );
      const writer = yield* GraphQLClient.make(
        PullRequestMutationsGraphQLGroup.middleware(GitHubGraphQlClient.GitHubGraphQlAuth),
      );
      const read = client
        .PullRequestStats({ owner: "acme", name: "web", number: 7 })
        .pipe(GitHubGraphQlClient.call({ host: "github.com", operation: "stats" }));
      const before = yield* Effect.forkChild(read);
      yield* TestClock.adjust(0);
      yield* writer
        .AddReaction({ subjectId: "issue", content: "HEART" })
        .pipe(GitHubGraphQlClient.call({ host: "github.com", operation: "react" }));
      const after = yield* Effect.all([read, read], { concurrency: "unbounded" }).pipe(
        Effect.forkChild,
      );
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(before)).toEqual({ repository: null });
      const updated = { repository: { pullRequest: stats } };
      expect(yield* Fiber.join(after)).toEqual([updated, updated]);
      expect(count).toBe(3);
      expect(spans.flatMap((span) => span.attributes.get("github.graphql.cost") ?? [])).toEqual([
        17, 17,
      ]);
    }).pipe(
      Effect.provide(GitHubGraphQlClient.layer.pipe(Layer.provideMerge(layer))),
      Effect.withTracer(tracer),
    );
  });

  it.effect("sends identical concurrent mutations independently", () => {
    const { layer, requests } = harness(() =>
      Effect.delay(
        Effect.sync(() => json({ data: { addReaction: { reaction: { content: "HEART" } } } })),
        "1 second",
      ),
    );
    return Effect.gen(function* () {
      const client = yield* GraphQLClient.make(
        PullRequestMutationsGraphQLGroup.middleware(GitHubGraphQlClient.GitHubGraphQlAuth),
      ).pipe(Effect.provide(GitHubGraphQlClient.layer));
      const write = client
        .AddReaction({ subjectId: "issue", content: "HEART" })
        .pipe(GitHubGraphQlClient.call({ host: "github.com", operation: "react" }));
      const writes = yield* Effect.all([write, write], { concurrency: "unbounded" }).pipe(
        Effect.forkChild,
      );
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(writes);
      expect(requests).toHaveLength(2);
    }).pipe(Effect.provide(layer));
  });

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

  it.effect("reads a 403 secondary limit as a rate limit, and a 401 as a refused token", () => {
    const answers = [
      json({ message: "You have exceeded a secondary rate limit." }, { status: 403 }),
      json({ message: "Bad credentials" }, { status: 401 }),
      json(
        { data: null, errors: [{ message: "You have exceeded a secondary rate limit." }] },
        { status: 403, headers: { "retry-after": "60" } },
      ),
      json(
        { message: "You have exceeded a secondary rate limit." },
        { status: 403, headers: exhausted("graphql") },
      ),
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
        retryAt: NOW + 60_000,
      });
      const host = "github.secondary.test";
      expect((yield* Effect.flip(readStats(host)))._tag).toBe("GitHubApiRateLimitError");
      const api = yield* GitHubRest.GitHubRest;
      const rest = api.rest({ host, operation: "user", path: "user" });
      expect((yield* Effect.flip(rest))._tag).toBe("SourceControlRateLimitPausedError");
      expect(invalidations()).toBe(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("retries an idempotent query once after a transient transport error", () =>
    Effect.gen(function* () {
      const firstAttempted = yield* Deferred.make<void>();
      let attempts = 0;
      const { layer, requests } = harness((request) => {
        attempts += 1;
        if (attempts === 1) {
          return Deferred.succeed(firstAttempted, undefined).pipe(
            Effect.andThen(
              Effect.fail(
                new HttpClientError.HttpClientError({
                  reason: new HttpClientError.TransportError({
                    request,
                    cause: new Error("socket hang up"),
                  }),
                }),
              ),
            ),
          );
        }
        return json({ data: { _0_repository: { pullRequest: stats } } });
      });
      const result = yield* Effect.gen(function* () {
        const lookup = yield* makeStatsLookup;
        const fiber = yield* lookup("github.com").pipe(Effect.forkChild);
        yield* Deferred.await(firstAttempted);
        yield* TestClock.adjust("1 second");
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(layer));
      expect(result).toEqual({ repository: { pullRequest: stats } });
      expect(requests).toHaveLength(2);
    }),
  );

  it.effect("does not retry a 4xx transport failure", () =>
    Effect.gen(function* () {
      const { layer, requests } = harness(() =>
        json({ message: "Bad credentials" }, { status: 401 }),
      );
      const result = yield* readStats("github.com").pipe(Effect.result, Effect.provide(layer));
      expect(result._tag).toBe("Failure");
      expect(requests).toHaveLength(1);
    }),
  );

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
