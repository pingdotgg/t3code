import { type AssistantCitation, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { isDashboardCitation, timelineCitation } from "./dashboardCitation";

const threadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};

const quote = (messageId: string): AssistantCitation => ({
  version: 1,
  ...threadRef,
  messageId: MessageId.make(messageId),
  text: "Pick A",
  start: 0,
  end: 6,
  prefix: "",
  suffix: " or B",
  comment: "A, please",
});

describe("a historical Dashboard quote", () => {
  it("keeps every id in the reserved namespace out of the timeline", () => {
    expect(isDashboardCitation(quote("dashboard-slot-decide"))).toBe(true);
    expect(timelineCitation(quote("dashboard-slot-x"))).toBeNull();
  });

  it.each([
    "6f1c2a0e-6c55-4f43-9d1b-1d2f0b9c4e7a",
    "message:6f1c2a0e-6c55-4f43-9d1b-1d2f0b9c4e7a",
    "turn-item:send",
  ])("leaves the message quote %s to the timeline", (messageId) => {
    const citation = quote(messageId);
    expect(isDashboardCitation(citation)).toBe(false);
    expect(timelineCitation(citation)).toBe(citation);
  });
});
