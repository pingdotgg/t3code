import { SourceControlProviderKind } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";

const RESERVE_RATIO = 0.1;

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
  const remaining = Number(headers["x-ratelimit-remaining"]?.trim() || undefined);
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
    /** Returns the exhausted resource when a live window reports zero. */
    readonly observe: (
      host: string,
      headers: Readonly<Record<string, string | undefined>>,
    ) => Effect.Effect<GitHubQuotaResource | undefined>;
  }
>()("@t3tools/source-control-github/server/GitHubQuota") {}

const make = Effect.gen(function* () {
  const lowBalances = yield* Ref.make<ReadonlyMap<string, ReadonlyArray<QuotaSnapshot>>>(new Map());
  const keyOf = (host: string, resource: string, scope: string) =>
    `${host.trim().toLowerCase()}\0${resource}\0${scope}`;

  const admit: GitHubQuota["Service"]["admit"] = Effect.fn("GitHubQuota.admit")(
    function* (host, resource, options) {
      const now = yield* Clock.currentTimeMillis;
      const key = keyOf(host, resource, yield* SourceControlRateLimit.CredentialScope);
      const windows = (yield* Ref.get(lowBalances)).get(key);
      if (windows === undefined) return;
      let snapshot: QuotaSnapshot | undefined;
      for (const window of windows) {
        if (options?.allowReserve && window.remaining > 0) continue;
        if (window.resetAtMs > (snapshot?.resetAtMs ?? now)) snapshot = window;
      }
      if (snapshot === undefined) return;
      return yield* new SourceControlRateLimit.SourceControlRateLimitPausedError({
        provider: SourceControlProviderKind.make("github"),
        host: host.trim().toLowerCase(),
        retryAt: snapshot.resetAtMs,
        pauseReason: snapshot.remaining === 0 ? "quota-exhausted" : "reserve-protected",
        resource,
        remaining: snapshot.remaining,
        limit: snapshot.limit,
      });
    },
  );

  const observe: GitHubQuota["Service"]["observe"] = Effect.fn("GitHubQuota.observe")(
    function* (host, headers) {
      const quota = quotaFromHeaders(headers);
      if (quota === null) return;
      const now = yield* Clock.currentTimeMillis;
      if (quota.resetAtMs <= now) return;
      const key = keyOf(host, quota.resource, yield* SourceControlRateLimit.CredentialScope);
      const low = quota.remaining < quota.limit * RESERVE_RATIO;
      yield* Ref.update(lowBalances, (current) => {
        if (!low && !current.has(key)) return current;
        // GitHub can alternate between live reset windows for the same credential.
        // A healthy balance in one window must not hide an exhausted one in another.
        const previous = current.get(key) ?? [];
        const sameWindow = previous.find((entry) => entry.resetAtMs === quota.resetAtMs);
        // A higher balance can be a delayed response. Only reset can lift a pause.
        if (sameWindow && (!low || sameWindow.remaining === 0)) return current;
        const windows = previous.filter(
          (entry) => entry.resetAtMs > now && entry.resetAtMs !== quota.resetAtMs,
        );
        if (low) windows.push(quota);
        const next = new Map(current);
        if (windows.length === 0) next.delete(key);
        else next.set(key, windows);
        return next;
      });
      return quota.remaining === 0 ? quota.resource : undefined;
    },
  );

  return GitHubQuota.of({ admit, observe });
});

export const layer = Layer.effect(GitHubQuota, make);
