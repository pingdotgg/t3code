import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { isUsageLimit, usageWindowResetAt } from "./adapter.ts";

const goWindows = [
  {
    id: "go_rolling",
    kind: "session",
    label: "Go session",
    usedPercent: 100,
    resetsAt: "2027-01-01T18:00:00.000Z",
  },
  {
    id: "go_weekly",
    kind: "weekly",
    label: "Go weekly",
    usedPercent: 64,
    resetsAt: "2027-01-05T00:00:00.000Z",
  },
  {
    id: "go_monthly",
    kind: "monthly",
    label: "Go monthly",
    usedPercent: 100,
    resetsAt: "2027-01-30T15:34:42.000Z",
  },
] as const;

describe("OpenCode2Adapter usage limits", () => {
  it.effect("classifies an exhausted OpenCode Go allowance as a usage limit", () =>
    Effect.sync(() => {
      assert.isTrue(
        isUsageLimit({
          type: "provider.go-limit",
          message:
            "OpenCode Go monthly usage limit reached. Switch to a free model, or turn on Extra Usage on the Go page in OpenCode Console to keep going.",
        }),
      );
      assert.isTrue(
        isUsageLimit({
          type: "provider.go-limit",
          message: "OpenCode Go 5 hour usage limit reached.",
        }),
      );
      // OpenCode answers an empty balance with 402, which never resets.
      assert.isFalse(
        isUsageLimit({ type: "provider.quota", status: 402, message: "no balance left" }),
      );
      assert.isTrue(
        isUsageLimit({ type: "provider.quota", status: 429, message: "window exhausted" }),
      );
      assert.isTrue(isUsageLimit({ type: "provider.rate-limit", message: "slow down" }));
      assert.isFalse(isUsageLimit({ type: "provider.unknown", message: "boom" }));
      assert.isTrue(
        isUsageLimit({
          type: "provider.unknown",
          message: "You've hit your Pro limit · Resets at 2027-01-30T15:34:42Z",
        }),
      );
    }),
  );

  it.effect("resolves a Go limit's reset from the window its message names", () =>
    Effect.sync(() => {
      assert.equal(
        usageWindowResetAt(
          "OpenCode Go monthly usage limit reached. Switch to a free model, or turn on Extra Usage on the Go page in OpenCode Console to keep going.",
          goWindows,
        ),
        "2027-01-30T15:34:42.000Z",
      );
      assert.equal(
        usageWindowResetAt(
          "OpenCode Go 5 hour usage limit reached. Try a free model meanwhile.",
          goWindows,
        ),
        "2027-01-01T18:00:00.000Z",
      );
      assert.equal(
        usageWindowResetAt(
          "OpenCode Go weekly usage limit reached. Try a free model meanwhile.",
          goWindows,
        ),
        "2027-01-05T00:00:00.000Z",
      );
      // A message that names no window falls back to the exhausted one that resets last.
      assert.equal(
        usageWindowResetAt("OpenCode Go usage limit reached.", goWindows),
        "2027-01-30T15:34:42.000Z",
      );
      // A weekly window under its limit is never the fallback.
      assert.equal(
        usageWindowResetAt(
          "OpenCode Go usage limit reached.",
          goWindows.filter((window) => window.id !== "go_monthly" && window.id !== "go_rolling"),
        ),
        null,
      );
    }),
  );

  it.effect("leaves the reset unset when the snapshot cannot supply one", () =>
    Effect.sync(() => {
      assert.equal(usageWindowResetAt("OpenCode Go usage limit reached.", []), null);
      // A window without a parseable reset is ignored.
      assert.equal(
        usageWindowResetAt("OpenCode Go usage limit reached.", [
          { id: "go_monthly", kind: "monthly", label: "Go monthly", usedPercent: 100 },
        ]),
        null,
      );
    }),
  );

  it.effect("keeps console budgets out of the Go window fallback", () =>
    Effect.sync(() => {
      assert.equal(
        usageWindowResetAt("OpenCode Go usage limit reached.", [
          {
            id: "budget_1",
            kind: "other",
            label: "Shared Console budget for all spend",
            usedPercent: 100,
            resetsAt: "2027-01-02T00:00:00.000Z",
          },
        ]),
        null,
      );
    }),
  );
});
