import { assert, describe, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { IDLE_WAKE_PROMPT_MAX_CHARS, IdleWakeScheduleInput } from "./idleWake.ts";

const decode = Schema.decodeUnknownExit(IdleWakeScheduleInput);
const base = { threadId: "thread:a", wakeAt: "2026-11-16T00:00:00.000Z" };

describe("IdleWakeScheduleInput", () => {
  it("accepts an ISO instant, an absolute guard path, a prompt and a dedup key", () => {
    for (const input of [
      base,
      { ...base, wakeAt: "2026-11-16T09:30:00+08:00" },
      { ...base, wakeAt: "2026-11-16T00:00:00Z" },
      { ...base, wakeAt: "2028-02-29T23:59:59.999-12:00" },
      { ...base, guardPath: "/var/run/unread/item" },
      { ...base, guardPath: "C:\\inbox\\item" },
      { ...base, guardPath: "D:/inbox/item" },
      { ...base, guardPath: "\\\\host\\share\\item" },
      { ...base, prompt: "x".repeat(IDLE_WAKE_PROMPT_MAX_CHARS), dedupKey: "inbox" },
    ]) {
      assert.isTrue(Exit.isSuccess(decode(input)), JSON.stringify(input));
    }
  });

  it("refuses a bad time, a relative or NUL guard path, and an oversized or empty field", () => {
    for (const input of [
      { ...base, wakeAt: "tomorrow" },
      { ...base, wakeAt: "2026-11-16" },
      { ...base, wakeAt: "2026-11-16T00:00:00" },
      { ...base, wakeAt: "2026-13-40T00:00:00Z" },
      { ...base, wakeAt: "2026-02-30T00:00:00Z" },
      { ...base, wakeAt: "2026-02-29T00:00:00Z" },
      { ...base, wakeAt: "2026-04-31T00:00:00+02:00" },
      { ...base, wakeAt: "2026-11-16T24:00:00Z" },
      { ...base, wakeAt: "2026-11-16T00:60:00Z" },
      { ...base, wakeAt: "2026-11-16T00:00:00+24:00" },
      { ...base, guardPath: "inbox/item" },
      { ...base, guardPath: "./item" },
      { ...base, guardPath: "" },
      { ...base, guardPath: "/inbox/\0item" },
      { ...base, prompt: "x".repeat(IDLE_WAKE_PROMPT_MAX_CHARS + 1) },
      { ...base, prompt: "   " },
      { ...base, dedupKey: "" },
      { ...base, dedupKey: "k".repeat(257) },
      { wakeAt: base.wakeAt },
    ]) {
      assert.isTrue(Exit.isFailure(decode(input)), JSON.stringify(input));
    }
  });
});
