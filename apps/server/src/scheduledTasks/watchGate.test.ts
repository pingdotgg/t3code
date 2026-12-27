// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import { expect, it } from "vite-plus/test";
import type { WatchGateState } from "@t3tools/contracts/scheduledTask";
import { decideWatchGate, parseGateTarget } from "./watchGate.ts";

const check = (state: WatchGateState | undefined, value: string | null, day = "2026-01-01") =>
  decideWatchGate(
    state,
    value === null ? { ok: false, error: "offline" } : { ok: true, value },
    day + "T10:00:00.000Z",
    day,
    1,
  );
it("baselines silently and keeps a capped change pending across midnight", () => {
  const base = check(undefined, "a");
  expect(base.result).toBe("baseline");
  expect(check(base, "a").result).toBe("unchanged");
  const changed = check(base, "b");
  expect(changed).toMatchObject({ result: "changed", baseline: "b", wakesOnDay: 1 });
  const capped = check(changed, "c");
  expect(capped).toMatchObject({ result: "capped", baseline: "b", observed: "c" });
  expect(check(capped, "c", "2026-01-02")).toMatchObject({
    result: "changed",
    wakesOnDay: 1,
    baseline: "c",
  });
});
it("preserves the baseline through errors and resets consecutive failures on success", () => {
  const failed = check(check(check(undefined, "a"), null), null);
  expect(failed).toMatchObject({
    result: "error",
    baseline: "a",
    consecutiveErrors: 2,
    wakesOnDay: 0,
  });
  expect(check(failed, "a")).toMatchObject({
    result: "unchanged",
    lastError: null,
    consecutiveErrors: 0,
  });
});
it.each([
  "http://example.com",
  "https://user@example.com",
  "https://[::1]",
  "https://169.254.169.254",
  "https://127.1",
  "https://[::ffff:7f00:1]",
])("rejects unsafe target %s", (target) => {
  expect(parseGateTarget({ kind: "url", target, dailyWakeCap: 4 })).toBeNull();
});
