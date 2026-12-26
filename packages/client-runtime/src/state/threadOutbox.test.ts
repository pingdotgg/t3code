import { MessageId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { resolveThreadOutboxStaleness, threadMessagesMovedOn } from "./threadOutbox.ts";

const at = (time: string) => Date.parse(`2026-09-05T${time}.000Z`);
const queued = { messageId: MessageId.make("queued"), writtenAtMs: at("10:00:00") };
const behind = { messageId: MessageId.make("first"), atMs: at("11:00:05") };
const row = (time: string | null) => ({
  rowCurrent: true,
  latestUserAuthoredMessageAt: time === null ? null : `2026-09-05T${time}.000Z`,
});
const authored = (id: string, time: string, createdBy: "user" | "agent" = "user") => ({
  id: MessageId.make(id),
  role: "user" as const,
  text: "hello",
  createdBy,
  creationSource: "web" as const,
  scheduledTaskId: undefined,
  idleCompaction: undefined,
  createdAt: DateTime.makeUnsafe(at(time)),
});

describe("resolveThreadOutboxStaleness", () => {
  it("decides from a synchronized row", () => {
    expect(resolveThreadOutboxStaleness({ ...queued, ...row(null) })).toBe("current");
    expect(resolveThreadOutboxStaleness({ ...queued, ...row("09:59:59") })).toBe("current");
  });

  it("asks when the row cannot tell", () => {
    // The newer time may be the queued message itself, accepted with its reply lost.
    expect(resolveThreadOutboxStaleness({ ...queued, ...row("10:00:01") })).toBe("ask");
    expect(resolveThreadOutboxStaleness({ ...queued, ...row("09:00:00"), rowCurrent: false })).toBe(
      "ask",
    );
    expect(resolveThreadOutboxStaleness({ ...queued, behind, ...row("11:00:04") })).toBe("current");
    expect(resolveThreadOutboxStaleness({ ...queued, behind, ...row("12:00:00") })).toBe("ask");
    // A replayed receipt gives no time, so nothing covers the newer row.
    const replayed = { messageId: behind.messageId };
    expect(resolveThreadOutboxStaleness({ ...queued, behind: replayed, ...row("11:00:04") })).toBe(
      "ask",
    );
  });
});

describe("threadMessagesMovedOn", () => {
  it("leaves a message the host already holds to its receipt", () => {
    const accepted = [authored("queued", "10:00:01"), authored("other", "12:00:00")];
    expect(threadMessagesMovedOn(accepted, queued)).toBe(false);
  });

  it("counts only another author's later message", () => {
    const own = [authored("first", "11:00:09")];
    expect(threadMessagesMovedOn(own, { ...queued, behind })).toBe(false);
    expect(threadMessagesMovedOn([authored("wake", "12:00:00", "agent")], queued)).toBe(false);
    expect(threadMessagesMovedOn([authored("earlier", "09:00:00")], queued)).toBe(false);
    expect(threadMessagesMovedOn([authored("other", "10:30:00")], queued)).toBe(true);
    // Written before this client's own delivery, which the queued message followed.
    expect(
      threadMessagesMovedOn([...own, authored("other", "10:30:00")], { ...queued, behind }),
    ).toBe(false);
    expect(
      threadMessagesMovedOn([...own, authored("other", "12:00:00")], { ...queued, behind }),
    ).toBe(true);
  });
});
