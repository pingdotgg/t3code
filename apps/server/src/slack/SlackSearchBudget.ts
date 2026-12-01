import { SLACK_SEARCH_PER_DAY, SLACK_SEARCH_PER_MINUTE, SlackError } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

const MILLISECONDS_PER_SECOND = 1_000;
const MINUTE_MS = 60 * MILLISECONDS_PER_SECOND;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** Matches the live-event reconnect ceiling, so a bad `retry_after` cannot park searches for hours. */
const MAX_UPSTREAM_PAUSE_MS = 300_000;

export class SlackSearchBudget extends Context.Service<
  SlackSearchBudget,
  {
    readonly acquire: Effect.Effect<void, SlackError>;
    readonly reportRateLimited: (retryAfterSeconds: number) => Effect.Effect<void>;
  }
>()("t3/slack/SlackSearchBudget") {}

interface BudgetState {
  readonly recentUses: ReadonlyArray<number>;
  readonly utcDay: number | undefined;
  readonly dailyUses: number;
  readonly pauseUntil: number;
}

export const make: Effect.Effect<SlackSearchBudget["Service"]> = Effect.gen(function* () {
  const state = yield* Ref.make<BudgetState>({
    recentUses: [],
    utcDay: undefined,
    dailyUses: 0,
    pauseUntil: Number.NEGATIVE_INFINITY,
  });

  const acquire = Effect.gen(function* () {
    const clock = yield* Clock.Clock;
    const retrySeconds = yield* Ref.modify<BudgetState, number | undefined>(state, (current) => {
      const now = clock.currentTimeMillisUnsafe();
      const utcDay = Math.floor(now / DAY_MS);
      const dailyUses = current.utcDay === utcDay ? current.dailyUses : 0;
      const recentUses = current.recentUses.filter((at) => at > now - MINUTE_MS);
      const oldestUse = recentUses[0];
      // Search stays blocked until every limit has cleared, so the countdown follows the last one.
      const retryAt = Math.max(
        recentUses.length >= SLACK_SEARCH_PER_MINUTE && oldestUse !== undefined
          ? oldestUse + MINUTE_MS
          : -Infinity,
        dailyUses >= SLACK_SEARCH_PER_DAY ? (utcDay + 1) * DAY_MS : -Infinity,
        current.pauseUntil > now ? current.pauseUntil : -Infinity,
      );

      if (retryAt !== -Infinity) {
        const seconds = Math.ceil((retryAt - now) / MILLISECONDS_PER_SECOND);
        return [Math.max(1, Math.min(seconds, Number.MAX_SAFE_INTEGER)), current];
      }

      return [
        undefined,
        {
          ...current,
          recentUses: [...recentUses, now],
          utcDay,
          dailyUses: dailyUses + 1,
        },
      ];
    });

    if (retrySeconds !== undefined) {
      return yield* new SlackError({
        reason: "rate-limited",
        message: "Slack search is rate-limited.",
        retryAfterSeconds: retrySeconds,
      });
    }
  }).pipe(Effect.withSpan("SlackSearchBudget.acquire"));

  const reportRateLimited = Effect.fn("SlackSearchBudget.reportRateLimited")(function* (
    retryAfterSeconds: number,
  ) {
    if (!(retryAfterSeconds > 0 && Number.isFinite(retryAfterSeconds))) return;

    const clock = yield* Clock.Clock;
    yield* Ref.update(state, (current) => ({
      ...current,
      pauseUntil: Math.max(
        current.pauseUntil,
        clock.currentTimeMillisUnsafe() +
          Math.min(retryAfterSeconds * MILLISECONDS_PER_SECOND, MAX_UPSTREAM_PAUSE_MS),
      ),
    }));
  });

  return SlackSearchBudget.of({ acquire, reportRateLimited });
});
