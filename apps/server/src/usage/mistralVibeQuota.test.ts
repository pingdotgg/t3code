import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { decodeMistralVibeQuota } from "./mistralVibeQuota.ts";

it.effect("uses the Vibe budget and normalizes the reset timestamp", () =>
  Effect.gen(function* () {
    const quota = yield* decodeMistralVibeQuota(
      JSON.stringify({
        vibe_budget: {
          initial_budget: 50,
          usage_percentage: 37.5,
          reset_at: "2026-12-01T01:00:00+01:00",
        },
        api_budget: { initial_budget: 90, usage_percentage: 12 },
      }),
    );
    expect(quota.accounts[0]?.windows).toEqual([
      {
        id: "monthly",
        kind: "monthly",
        label: "Monthly allowance",
        usedPercent: 37.5,
        resetsAt: "2026-12-01T00:00:00.000Z",
      },
    ]);
  }),
);

it.effect("caps exhausted allowances and drops invalid reset times", () =>
  Effect.gen(function* () {
    const quota = yield* decodeMistralVibeQuota(
      JSON.stringify({
        vibe_budget: { initial_budget: 50, usage_percentage: 130, reset_at: "unknown" },
      }),
    );
    const window = quota.accounts[0]?.windows[0];
    expect(window?.usedPercent).toBe(100);
    expect(window?.resetsAt).toBeUndefined();
  }),
);

it.effect("rejects malformed or unavailable budgets", () =>
  Effect.gen(function* () {
    for (const budget of [
      null,
      { initial_budget: 0, usage_percentage: 0 },
      { initial_budget: 100, usage_percentage: "45" },
    ]) {
      const result = yield* decodeMistralVibeQuota(JSON.stringify({ vibe_budget: budget })).pipe(
        Effect.result,
      );
      expect(result._tag).toBe("Failure");
    }
  }),
);
