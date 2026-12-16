/**
 * The request budget of each Jira site, shared by everything the agent sends: the poller's reads
 * and the outbox's writes spend the same token bucket, and a 429 holds every caller to the site.
 */
import type { IssueTrackerError } from "@t3tools/source-control-core/server/IssueTracker";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { siteOrigin } from "@t3tools/issue-tracker-jira/server/JiraApi";
import { TokenBucket } from "../issueAgent/tokenBucket.ts";

export const SITE_RATE_PER_SECOND = 5;
export const SITE_BURST = 10;
const RATE_LIMIT_RETRIES = 3;
const RATE_LIMIT_FALLBACK_MS = 5_000;

/** The host that names a site's budget: `acme` and `acme.atlassian.net` are the same site. */
export const siteKey = (site: string): string => {
  const origin = siteOrigin(site);
  return (origin === null ? site : new URL(origin).host).toLowerCase();
};

export class JiraAgentSiteLimiter extends Context.Service<
  JiraAgentSiteLimiter,
  {
    /** Waits until the site has a token and no 429 hold is active. */
    readonly gate: (site: string) => Effect.Effect<void>;
    /** Holds every call to the site until `until` (epoch ms). */
    readonly hold: (site: string, until: number) => Effect.Effect<void>;
    /** One call under the bucket; a 429 holds the site and the call is tried again a few times. */
    readonly call: <A, R>(
      site: string,
      operation: Effect.Effect<A, IssueTrackerError, R>,
    ) => Effect.Effect<A, IssueTrackerError, R>;
  }
>()("t3/jiraAgent/JiraAgentSiteLimiter") {}

const make = Effect.sync(() => {
  const buckets = new Map<string, TokenBucket>();
  const holds = new Map<string, number>();

  const gate = Effect.fn("JiraAgentSiteLimiter.gate")(function* (site: string) {
    while (true) {
      const now = yield* Clock.currentTimeMillis;
      let bucket = buckets.get(site);
      if (bucket === undefined) {
        bucket = new TokenBucket(SITE_RATE_PER_SECOND, SITE_BURST, now);
        buckets.set(site, bucket);
      }
      const wait = Math.max(bucket.take(now), (holds.get(site) ?? 0) - now);
      if (wait <= 0) return;
      yield* Effect.sleep(wait);
    }
  });

  const hold = (site: string, until: number) =>
    Effect.sync(() => {
      holds.set(site, Math.max(holds.get(site) ?? 0, until));
    });

  const call = <A, R>(
    site: string,
    operation: Effect.Effect<A, IssueTrackerError, R>,
    attempt = 0,
  ): Effect.Effect<A, IssueTrackerError, R> =>
    gate(site).pipe(
      Effect.andThen(operation),
      Effect.catchIf(
        (error: IssueTrackerError) =>
          error.reason === "rate-limited" && attempt < RATE_LIMIT_RETRIES,
        (error) =>
          Clock.currentTimeMillis.pipe(
            Effect.flatMap((now) => hold(site, error.retryAt ?? now + RATE_LIMIT_FALLBACK_MS)),
            Effect.andThen(call(site, operation, attempt + 1)),
          ),
      ),
    );

  return JiraAgentSiteLimiter.of({ gate, hold, call });
});

export const layer = Layer.effect(JiraAgentSiteLimiter, make);
