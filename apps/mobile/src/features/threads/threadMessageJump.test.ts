import { AssistantCitation, MessageId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  finishThreadMessageJump,
  highlightJumpedCitation,
  highlightedCitation,
  pendingThreadMessageJump,
  requestThreadMessageJump,
} from "./threadMessageJump";

const citation = Schema.decodeSync(AssistantCitation)({
  version: 1,
  environmentId: "environment-1",
  threadId: "thread-1",
  messageId: "message-1",
  text: "manifest",
  start: 10,
  end: 18,
  prefix: "Reads the ",
  suffix: " first",
});

describe("threadMessageJump", () => {
  it("lets a jump lapse when its thread never showed", () => {
    using now = vi.spyOn(Date, "now").mockReturnValue(0);
    requestThreadMessageJump("thread-a", MessageId.make("message-1"));
    expect(pendingThreadMessageJump("thread-a")).toBe("message-1");
    expect(pendingThreadMessageJump("thread-b")).toBeNull();
    now.mockReturnValue(30_000);
    expect(pendingThreadMessageJump("thread-a")).toBeNull();
  });

  it("highlights a quote's passage briefly once its jump lands", () => {
    vi.useFakeTimers();
    using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
    const source = { threadId: citation.threadId, messageId: citation.messageId };

    requestThreadMessageJump("thread-key", citation.messageId, citation);
    expect(highlightedCitation(source)).toBeNull();
    expect(highlightJumpedCitation("thread-key")).toBe(true);
    finishThreadMessageJump("thread-key");
    expect(highlightedCitation(source)).toBe(citation);
    expect(highlightedCitation({ ...source, messageId: MessageId.make("other") })).toBeNull();

    vi.advanceTimersByTime(3_000);
    expect(highlightedCitation(source)).toBeNull();
  });
});
