import { assert, it } from "@effect/vitest";

import { adoptSnoozeRows, EMPTY_SNOOZE_ROWS, reconcileSnoozeRows } from "./DataSnoozeEditor.ts";

it("snooze options keep their row keys when another tab changes a different option, as apps/web", () => {
  const now = new Date("2026-12-10T09:00:00Z");
  const one = { kind: "after", minutes: 60 } as const;
  const two = { kind: "after", minutes: 120 } as const;
  const rows = adoptSnoozeRows(EMPTY_SNOOZE_ROWS, [one, two], now);
  const three = { kind: "after", minutes: 180 } as const;
  const next = reconcileSnoozeRows(rows, [one, three], now);
  const keyOf = (state: typeof rows, minutes: number) =>
    state.keys[
      state.presets.findIndex((preset) => "minutes" in preset && preset.minutes === minutes)
    ];
  assert.strictEqual(keyOf(next, 60), keyOf(rows, 60));
  assert.notInclude(rows.keys, keyOf(next, 180));
});
