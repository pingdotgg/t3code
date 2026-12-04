import { SourceControlProviderKind } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";

const RESERVE_RATIO = 0.1;
const WINDOW_MS = 3_600_000;

type GitHubQuotaResource = string;

interface QuotaSnapshot {
  readonly limit: number;
  readonly remaining: number;
  readonly resetAtMs: number;
}

function quotaFromHeaders(
  headers: Readonly<Record<string, string | undefined>>,
): (QuotaSnapshot & { readonly resource: GitHubQuotaResource }) | null {
  const resource = headers["x-ratelimit-resource"]?.trim();
  const limit = Number(headers["x-ratelimit-limit"]);
  const remaining = Number(headers["x-ratelimit-remaining"]);
  const reset = Number(headers["x-ratelimit-reset"]);
  if (
    !resource ||
    !Number.isFinite(limit) ||
    limit <= 0 ||
    !Number.isFinite(remaining) ||
    remaining < 0 ||
    !Number.isFinite(reset)
  ) {
    return null;
  }
  return { resource, limit, remaining, resetAtMs: reset * 1_000 };
}

/** Local debits would drift: 304s and requests that never reach GitHub spend nothing. */
export class GitHubQuota extends Context.Service<
  GitHubQuota,
  {
    readonly admit: (
      host: string,
      resource: GitHubQuotaResource,
      options?: { readonly allowReserve: boolean },
    ) => Effect.Effect<void, SourceControlRateLimit.SourceControlRateLimitPausedError>;
    readonly observe: (
      host: string,
      headers: Readonly<Record<string, string | undefined>>,
    ) => Effect.Effect<void>;
  }
>()("@t3tools/source-control-github/server/GitHubQuota") {}

const make = Effect.gen(function* () {
  // One token's requests can land on several independent counters, each with its own window.
  const counters = yield* Ref.make<ReadonlyMap<string, ReadonlyArray<QuotaSnapshot>>>(new Map());
  const keyOf = (host: string, resource: string, scope: string) =>
    `${host.trim().toLowerCase()}\0${resource}\0${scope}`;

  const admit: GitHubQuota["Service"]["admit"] = Effect.fn("GitHubQuota.admit")(
    function* (host, resource, options) {
      const now = yield* Clock.currentTimeMillis;
      const key = keyOf(host, resource, yield* SourceControlRateLimit.CredentialScope);
      let retryAt: number | undefined;
      for (const snapshot of (yield* Ref.get(counters)).get(key) ?? []) {
        if (snapshot.resetAtMs <= now) continue;
        const floor = options?.allowReserve === true ? 1 : snapshot.limit * RESERVE_RATIO;
        if (snapshot.remaining >= floor) continue;
        retryAt = Math.min(retryAt ?? Infinity, snapshot.resetAtMs);
      }
      if (retryAt === undefined) return;
      return yield* new SourceControlRateLimit.SourceControlRateLimitPausedError({
        provider: SourceControlProviderKind.make("github"),
        host: host.trim().toLowerCase(),
        retryAt,
      });
    },
  );

  const observe: GitHubQuota["Service"]["observe"] = Effect.fn("GitHubQuota.observe")(
    function* (host, headers) {
      const quota = quotaFromHeaders(headers);
      if (quota === null) return;
      const now = yield* Clock.currentTimeMillis;
      const key = keyOf(host, quota.resource, yield* SourceControlRateLimit.CredentialScope);
      yield* Ref.update(counters, (current) => {
        const live = (current.get(key) ?? []).filter((other) => other.resetAtMs > now);
        // A window lasts an hour: a reset that far before another counter's has already passed.
        if (live.some((other) => quota.resetAtMs <= other.resetAtMs - WINDOW_MS)) return current;
        const next = new Map(current);
        next.set(key, [
          // Regional responses can increase the balance within a window: the latest reading wins.
          ...live.filter(
            (other) =>
              other.resetAtMs !== quota.resetAtMs && other.resetAtMs > quota.resetAtMs - WINDOW_MS,
          ),
          { limit: quota.limit, remaining: quota.remaining, resetAtMs: quota.resetAtMs },
        ]);
        return next;
      });
    },
  );

  return GitHubQuota.of({ admit, observe });
});

export const layer = Layer.effect(GitHubQuota, make);
