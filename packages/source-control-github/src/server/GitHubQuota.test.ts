import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as GitHubQuota from "./GitHubQuota.ts";
import { CredentialScope } from "@t3tools/source-control-core/server/SourceControlRateLimit";

const RESET = Date.parse("2026-12-13T23:43:19-08:00");
const headers = (remaining: number, resource = "graphql", reset = RESET) => ({
  "x-ratelimit-resource": resource,
  "x-ratelimit-limit": "10000",
  "x-ratelimit-remaining": String(remaining),
  "x-ratelimit-reset": String(reset / 1000),
});

describe("GitHubQuota", () => {
  it.effect("refuses a background request below the reserve, per quota and account", () =>
    Effect.gen(function* () {
      const quota = yield* GitHubQuota.GitHubQuota;
      yield* quota.observe("github.com", headers(999));
      const refused = yield* Effect.flip(quota.admit("github.com", "graphql"));
      assert.strictEqual(refused.retryAt, RESET);
      yield* quota.admit("github.com", "core");
      yield* quota.admit("ghe.example", "graphql");
      yield* quota.admit("github.com", "graphql").pipe(Effect.provideService(CredentialScope, "b"));
      yield* quota.admit("github.com", "graphql", { allowReserve: true });
    }).pipe(Effect.provide(GitHubQuota.layer)),
  );

  it.effect("protects the reserve across overlapping GitHub reset windows", () =>
    Effect.gen(function* () {
      const quota = yield* GitHubQuota.GitHubQuota;
      yield* TestClock.setTime(RESET - 600_000);
      const later = Date.parse("2026-12-13T23:55:33-08:00");
      const healthy = headers(4000, "graphql", later);
      const background = quota.admit("github.com", "graphql");
      const interactive = quota.admit("github.com", "graphql", { allowReserve: true });
      yield* quota.observe("github.com", healthy);
      yield* quota.observe("github.com", headers(400));
      const nextReset = quota.nextReset("github.com", "");
      const { "x-ratelimit-reset": _, ...unnamed } = headers(4000, "core");
      yield* quota.observe("github.com", unnamed);
      yield* quota.observe("github.com", headers(4000, "core", RESET + 86_400_000));
      assert.strictEqual(yield* nextReset, 0, "no answer has named the end of REST's hour");
      yield* quota.observe("github.com", headers(4000, "core", later));
      assert.strictEqual(yield* nextReset, RESET);
      assert.strictEqual((yield* Effect.flip(background)).retryAt, RESET);
      yield* quota.observe("github.com", healthy);
      yield* quota.observe("github.com", headers(1000));
      assert.strictEqual((yield* Effect.flip(background)).retryAt, RESET);
      yield* interactive;
      yield* quota.observe("github.com", headers(0));
      yield* quota.observe("github.com", headers(800, "graphql", later));
      yield* quota.observe("github.com", headers(1000));
      assert.strictEqual((yield* Effect.flip(interactive)).retryAt, RESET);
      assert.strictEqual((yield* Effect.flip(background)).retryAt, later);
      yield* TestClock.setTime(RESET);
      yield* interactive;
      assert.strictEqual((yield* Effect.flip(background)).retryAt, later);
      yield* quota.observe("github.com", headers(0));
      assert.strictEqual(yield* nextReset, RESET, "GitHub still names it, so its clock is behind");
      yield* quota.observe("github.com", healthy);
      assert.strictEqual(yield* nextReset, later);
      yield* quota.observe("github.com", headers(4000, "graphql", later + 86_400_000));
      assert.strictEqual(yield* nextReset, later);
      yield* TestClock.setTime(later);
      yield* background;
    }).pipe(Effect.provide(GitHubQuota.layer)),
  );
});
