import { describe, expect, it } from "vite-plus/test";

import { queuedRunEditBlockedReason } from "./queuedRunEdit.ts";

describe("queuedRunEditBlockedReason", () => {
  it("blocks edits only while a question holds the composer", () => {
    expect(queuedRunEditBlockedReason({ openQuestionCount: 0 })).toBeNull();
    expect(queuedRunEditBlockedReason({ openQuestionCount: 1 })).toBe(
      "Answer the question to edit queued messages",
    );
  });
});
