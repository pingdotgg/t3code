import { type AssistantCitation, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  isDashboardCitation,
  taskboardCitationSourceProps,
  timelineCitation,
} from "./dashboardCitation";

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

describe("Dashboard and Taskboard quotes", () => {
  it("keeps every id in the reserved namespaces out of the timeline", () => {
    expect(isDashboardCitation(quote("dashboard-slot-decide"))).toBe(true);
    expect(timelineCitation(quote("dashboard-slot-x"))).toBeNull();
    expect(isDashboardCitation(quote("taskboard-task-t-42"))).toBe(true);
    expect(timelineCitation(quote("taskboard-task-t-42"))).toBeNull();
    expect(taskboardCitationSourceProps(threadRef, "t-42")).toEqual({
      "data-assistant-citation-source": "taskboard-task-t-42",
      "data-assistant-citation-environment": "environment",
      "data-assistant-citation-thread": "thread",
    });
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
