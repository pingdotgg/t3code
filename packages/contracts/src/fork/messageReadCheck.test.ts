import { assert, describe, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { MessageReadCheckInput, MessageReadCheckResult } from "./messageReadCheck.ts";

const decodeInput = Schema.decodeUnknownExit(MessageReadCheckInput);
const decodeResult = Schema.decodeUnknownExit(MessageReadCheckResult);

describe("MessageReadCheck contracts", () => {
  it("accepts a threadId with 1 to 64 messageIds", () => {
    const one = { threadId: "thread:a", messageIds: ["msg:1"] };
    const max = {
      threadId: "thread:a",
      messageIds: Array.from({ length: 64 }, (_, index) => `msg:${index + 1}`),
    };
    assert.isTrue(Exit.isSuccess(decodeInput(one)));
    assert.isTrue(Exit.isSuccess(decodeInput(max)));
  });

  it("rejects empty, oversized, blank, or missing fields", () => {
    for (const input of [
      { threadId: "thread:a", messageIds: [] },
      {
        threadId: "thread:a",
        messageIds: Array.from({ length: 65 }, (_, index) => `msg:${index + 1}`),
      },
      { threadId: "thread:a", messageIds: [""] },
      { threadId: "thread:a", messageIds: ["   "] },
      { threadId: "", messageIds: ["msg:1"] },
      { messageIds: ["msg:1"] },
    ]) {
      assert.isTrue(Exit.isFailure(decodeInput(input)), JSON.stringify(input));
    }
  });

  it("decodes 3-state message read statuses and rejects unknown values", () => {
    assert.isTrue(
      Exit.isSuccess(
        decodeResult({
          statuses: {
            "msg:1": "read",
            "msg:2": "unread",
            "msg:3": "unknown",
          },
        }),
      ),
    );
    assert.isTrue(
      Exit.isFailure(
        decodeResult({
          statuses: {
            "msg:1": "pending",
          },
        }),
      ),
    );
  });
});
