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

const SITE_RATE_PER_SECOND = 5;
const SITE_BURST = 10;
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
    /** Like `call` for an operation that sends several requests and awaits `gate` before each. */
    readonly callEach: <A, R>(
      site: string,
      operation: (gate: Effect.Effect<void>) => Effect.Effect<A, IssueTrackerError, R>,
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

  const callEach = <A, R>(
    site: string,
    operation: (gate: Effect.Effect<void>) => Effect.Effect<A, IssueTrackerError, R>,
    attempt = 0,
  ): Effect.Effect<A, IssueTrackerError, R> =>
    operation(gate(site)).pipe(
      Effect.catchIf(
        (error: IssueTrackerError) =>
          error.reason === "rate-limited" && attempt < RATE_LIMIT_RETRIES,
        (error) =>
          Clock.currentTimeMillis.pipe(
            Effect.flatMap((now) => hold(site, error.retryAt ?? now + RATE_LIMIT_FALLBACK_MS)),
            Effect.andThen(callEach(site, operation, attempt + 1)),
          ),
      ),
    );

  const call = <A, R>(site: string, operation: Effect.Effect<A, IssueTrackerError, R>) =>
    callEach(site, (gated) => Effect.andThen(gated, operation));

  return JiraAgentSiteLimiter.of({ gate, hold, call, callEach });
});

export const layer = Layer.effect(JiraAgentSiteLimiter, make);
