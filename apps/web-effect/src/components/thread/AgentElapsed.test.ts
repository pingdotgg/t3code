import { assert, it } from "@effect/vitest";

import { messagesFor } from "../../i18n/messages.ts";
import { formatCompactElapsedSeconds } from "./AgentElapsed.ts";

it("writes compact timers with the app language's decimal separator, as apps/web", () => {
  const format = (seconds: number, locale: string) =>
    formatCompactElapsedSeconds(seconds, messagesFor(locale), locale);
  assert.strictEqual(format(42, "en"), "42s");
  assert.strictEqual(format(25 * 60, "en"), "25m");
  assert.strictEqual(format(90 * 60, "en"), "1.5h");
  assert.strictEqual(format(90 * 60, "de"), "1,5h");
  assert.strictEqual(format(120 * 60, "de"), "2h");
  assert.strictEqual(format(11 * 3600, "de"), "11h");
});
