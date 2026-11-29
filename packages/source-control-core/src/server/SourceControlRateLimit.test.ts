import { SourceControlProviderKind } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import * as TestClock from "effect/testing/TestClock";

import * as SourceControlRateLimit from "./SourceControlRateLimit.ts";

const github = { provider: SourceControlProviderKind.make("github"), host: "github.com" };

it.effect("isolates cooldowns for verified credentials on the same host", () =>
  Effect.gen(function* () {
    const limits = yield* SourceControlRateLimit.SourceControlRateLimit;
    yield* limits
      .recordRateLimit({ ...github, lease: 0 })
      .pipe(Effect.provideService(SourceControlRateLimit.CredentialScope, "first"));
    yield* limits
      .check(github)
      .pipe(Effect.provideService(SourceControlRateLimit.CredentialScope, "second"));
    const error = yield* limits
      .check(github)
      .pipe(Effect.provideService(SourceControlRateLimit.CredentialScope, "first"), Effect.flip);
    assert.strictEqual(error._tag, "SourceControlRateLimitPausedError");
  }).pipe(Effect.provide(SourceControlRateLimit.layer)),
);

it("parses Retry-After seconds and HTTP dates", () => {
  assert.equal(SourceControlRateLimit.retryAtFromHeader("120", 1_000), 121_000);
  assert.equal(
    SourceControlRateLimit.retryAtFromHeader("Thu, 01 Jan 1970 00:02:01 GMT", 1_000),
    121_000,
  );
  assert.isUndefined(SourceControlRateLimit.retryAtFromHeader("later", 1_000));
});

it.effect("lets an interactive request through without clearing an active pause", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(1_000);
    const limits = yield* SourceControlRateLimit.SourceControlRateLimit;
    const lease = yield* limits.check(github);
    yield* limits.recordRateLimit({ ...github, lease, retryAt: 121_000 });

    const interactiveLease = yield* limits.check(github, { allowPaused: true });
    yield* limits.recordSuccess({ ...github, lease: interactiveLease });

    assert.equal(interactiveLease, 1);
    assert.equal((yield* Effect.flip(limits.check(github))).retryAt, 121_000);

    yield* limits.recordRateLimit({ ...github, lease: interactiveLease, retryAt: 61_000 });
    assert.equal((yield* Effect.flip(limits.check(github))).retryAt, 121_000);
  }).pipe(Effect.provide(SourceControlRateLimit.layer)),
);

it.effect("keeps providers and hosts isolated", () =>
  Effect.gen(function* () {
    const limits = yield* SourceControlRateLimit.SourceControlRateLimit;
    const lease = yield* limits.check(github);
    yield* limits.recordRateLimit({ ...github, lease });

    assert.equal(
      yield* limits.check({
        provider: SourceControlProviderKind.make("gitlab"),
        host: "github.com",
      }),
      0,
    );
    assert.equal(
      yield* limits.check({
        provider: SourceControlProviderKind.make("github"),
        host: "github.example.com",
      }),
      0,
    );
  }).pipe(Effect.provide(SourceControlRateLimit.layer)),
);

it.effect("does not let an older success clear a concurrent pause", () =>
  Effect.gen(function* () {
    const limits = yield* SourceControlRateLimit.SourceControlRateLimit;
    const firstLease = yield* limits.check(github);
    const concurrentLease = yield* limits.check(github);

    yield* limits.recordRateLimit({ ...github, lease: firstLease });
    yield* limits.recordSuccess({ ...github, lease: concurrentLease });

    assert.equal((yield* Effect.flip(limits.check(github))).retryAt, 30_000);
  }).pipe(Effect.provide(SourceControlRateLimit.layer)),
);

it.effect("keeps a fresh provider reset from an older request", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(0);
    const limits = yield* SourceControlRateLimit.SourceControlRateLimit;
    const staleLease = yield* limits.check(github);
    yield* limits.recordRateLimit({ ...github, lease: staleLease });

    yield* TestClock.adjust("31 seconds");
    yield* limits.recordRateLimit({ ...github, lease: staleLease, retryAt: 61_000 });

    assert.equal((yield* Effect.flip(limits.check(github))).retryAt, 61_000);
  }).pipe(Effect.provide(SourceControlRateLimit.layer)),
);

const gitlab = { provider: SourceControlProviderKind.make("gitlab"), host: "GitLab.com" };

const captureLogs = () => {
  const logs: Array<{ level: string; name: unknown; fields: Record<string, unknown> }> = [];
  const logger = Logger.make(({ logLevel, message }) => {
    const [name, fields] = [message].flat() as [unknown, Record<string, unknown>?];
    logs.push({ level: logLevel, name, fields: fields ?? {} });
  });
  return {
    logs,
    named: (name: string) => logs.filter((log) => log.name === name),
    provide: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provide(Logger.layer([logger])),
        Effect.provideService(References.MinimumLogLevel, "Debug"),
      ),
  };
};

it.effect("logs a fallback cooldown start and a header-driven extension", () => {
  const capture = captureLogs();
  return capture
    .provide(
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000);
        const limits = yield* SourceControlRateLimit.SourceControlRateLimit;
        const first = yield* limits.check(gitlab);
        const second = yield* limits.check(gitlab);
        yield* limits.recordRateLimit({ ...gitlab, lease: first, operation: "detail" });
        yield* limits.recordRateLimit({
          ...gitlab,
          lease: second,
          retryAt: 121_000,
          operation: "list",
        });
      }),
    )
    .pipe(
      Effect.provide(SourceControlRateLimit.layer),
      Effect.tap(() =>
        Effect.sync(() => {
          const [started, extended] = capture.named("source-control.rate-limit.cooldown");
          assert.strictEqual(started?.level, "Warn");
          assert.deepStrictEqual(started?.fields, {
            provider: "gitlab",
            host: "gitlab.com",
            operation: "detail",
            outcome: "started",
            source: "fallback-backoff",
            retryAt: "1970-01-01T00:00:31.000Z",
            durationMs: 30_000,
            previousRetryAt: null,
            attempt: 1,
          });
          assert.deepStrictEqual(extended?.fields, {
            provider: "gitlab",
            host: "gitlab.com",
            operation: "list",
            outcome: "extended",
            source: "response-headers",
            retryAt: "1970-01-01T00:02:01.000Z",
            durationMs: 120_000,
            previousRetryAt: "1970-01-01T00:00:31.000Z",
            attempt: 1,
          });
        }),
      ),
    );
});

it.effect("logs a repeat 429 that does not move the reset at debug level", () => {
  const capture = captureLogs();
  return capture
    .provide(
      Effect.gen(function* () {
        yield* TestClock.setTime(0);
        const limits = yield* SourceControlRateLimit.SourceControlRateLimit;
        const first = yield* limits.check(gitlab);
        const second = yield* limits.check(gitlab);
        yield* limits.recordRateLimit({ ...gitlab, lease: first, retryAt: 60_000 });
        yield* limits.recordRateLimit({ ...gitlab, lease: second, retryAt: 30_000 });
      }),
    )
    .pipe(
      Effect.provide(SourceControlRateLimit.layer),
      Effect.tap(() =>
        Effect.sync(() => {
          const [, repeat] = capture.named("source-control.rate-limit.cooldown");
          assert.strictEqual(repeat?.level, "Debug");
          assert.strictEqual(repeat?.fields.outcome, "unchanged");
          assert.strictEqual(repeat?.fields.retryAt, "1970-01-01T00:01:00.000Z");
        }),
      ),
    );
});

it.effect("logs locally refused requests once, then a count at most once a minute", () => {
  const capture = captureLogs();
  return capture
    .provide(
      Effect.gen(function* () {
        yield* TestClock.setTime(0);
        const limits = yield* SourceControlRateLimit.SourceControlRateLimit;
        const lease = yield* limits.check(gitlab);
        yield* limits.recordRateLimit({ ...gitlab, lease, retryAt: 300_000 });
        for (let index = 0; index < 4; index++) {
          yield* Effect.flip(limits.check(gitlab, { operation: "detail" }));
        }
        yield* TestClock.adjust("1 minute");
        const error = yield* Effect.flip(limits.check(gitlab, { operation: "detail" }));
        assert.strictEqual(error.retryAt, 300_000);
        yield* limits.check(gitlab, { allowPaused: true, operation: "detail" });
      }),
    )
    .pipe(
      Effect.provide(SourceControlRateLimit.layer),
      Effect.tap(() =>
        Effect.sync(() => {
          const suppressed = capture.named("source-control.rate-limit.suppressed");
          assert.deepStrictEqual(
            suppressed.map((log) => log.fields),
            [
              {
                provider: "gitlab",
                host: "gitlab.com",
                operation: "detail",
                reason: "cooldown-active",
                retryAt: "1970-01-01T00:05:00.000Z",
                remainingMs: 300_000,
                suppressedSinceLastLog: 1,
              },
              {
                provider: "gitlab",
                host: "gitlab.com",
                operation: "detail",
                reason: "cooldown-active",
                retryAt: "1970-01-01T00:05:00.000Z",
                remainingMs: 240_000,
                suppressedSinceLastLog: 4,
              },
            ],
          );
        }),
      ),
    );
});

it("reads status, route and allowlisted rate-limit headers from CLI output", () => {
  const output = [
    "glab: GET https://gitlab.com/api/v4/projects/acme%2Fsecret-app/merge_requests/9137?private_token=glpat-abc123&state=opened: 429 Too Many Requests",
    "HTTP/2 429",
    "Authorization: Bearer glpat-abc123",
    "Cookie: _gitlab_session=deadbeef",
    "PRIVATE-TOKEN: glpat-abc123",
    "Retry-After: 60",
    "RateLimit-Limit: 2000",
    "RateLimit-Remaining: 0",
    "RateLimit-Reset: 1764400000",
    "RateLimit-Observed: <script>alert(1)</script>",
    "X-RateLimit-Name: throttle_authenticated_api",
    "",
    '{"message":"Retry later","user":"dan@example.com"}',
  ].join("\n");

  const response = SourceControlRateLimit.describeRateLimitResponse(output);

  assert.deepStrictEqual(response, {
    status: 429,
    method: "GET",
    route: "/api/v4/projects/:param/merge_requests/:param",
    headers: {
      "retry-after": "60",
      "ratelimit-limit": "2000",
      "ratelimit-remaining": "0",
      "ratelimit-reset": "1764400000",
      "x-ratelimit-name": "throttle_authenticated_api",
    },
  });
  const logged = JSON.stringify(response);
  for (const secret of [
    "glpat",
    "deadbeef",
    "secret-app",
    "acme",
    "9137",
    "state",
    "example.com",
  ]) {
    assert.notInclude(logged, secret);
  }
});

it("describes output without headers, status or URL as an empty response", () => {
  assert.deepStrictEqual(
    SourceControlRateLimit.describeRateLimitResponse("API rate limit exceeded."),
    { headers: {} },
  );
  assert.deepStrictEqual(
    SourceControlRateLimit.describeRateLimitResponse(
      `Retry-After: ${"9".repeat(80)}\nRateLimit-Reset:\nretry-after soon\n429 Too Many Requests`,
    ),
    { status: 429, headers: {} },
  );
  assert.deepStrictEqual(
    SourceControlRateLimit.describeRateLimitResponse("POST https://[bad/api/v4/graphql: 429"),
    { status: 429, method: "POST", headers: {} },
  );
});

it("templates routes so ids, names and queries are not logged", () => {
  assert.strictEqual(
    SourceControlRateLimit.rateLimitRouteTemplate(
      "/api/v4/projects/123/merge_requests/7/notes?sort=asc#frag",
    ),
    "/api/v4/projects/:param/merge_requests/:param/notes",
  );
  assert.strictEqual(
    SourceControlRateLimit.rateLimitRouteTemplate("projects/group%2Frepo/pipelines"),
    "projects/:param/pipelines",
  );
});
