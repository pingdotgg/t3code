import { assert, it } from "@effect/vitest";

import { messagesFor } from "../../i18n/messages.ts";
import { formatCompactElapsedSeconds } from "./AgentElapsed.ts";

it("writes compact timers under ten hours as hours and minutes, as apps/web", () => {
  const format = (seconds: number) => formatCompactElapsedSeconds(seconds, messagesFor("en"));
  assert.strictEqual(format(42), "42s");
  assert.strictEqual(format(25 * 60), "25m");
  assert.strictEqual(format(90 * 60), "1h 30m");
  assert.strictEqual(format(120 * 60), "2h 00m");
  assert.strictEqual(format(11 * 3600), "11h");
});
