import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import {
  formatComposerContextReference,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";

import type { TimelineEntry } from "../../session-logic";
import { deriveMessagesTimelineRows } from "./MessagesTimeline.logic";
import { deriveTimelineMinimapItems, resolveTimelineMinimapPreview } from "./timelineMinimapItems";

describe("deriveTimelineMinimapItems", () => {
  it("keeps the turn's last reply when a later run in it answers blank", () => {
    const at = "2026-11-06T00:00:00Z";
    const message = (
      id: string,
      role: "user" | "assistant",
      run: string,
      text: string,
    ): TimelineEntry => ({
      kind: "message",
      id,
      createdAt: at,
      message: {
        id: MessageId.make(id),
        role,
        runId: RunId.make(run),
        text,
        streaming: false,
        createdAt: at,
        updatedAt: at,
      },
    });
    // A background or watch wake starts its run from a notification, not a user message.
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        message("user", "user", "run-1", "Watch CI and tell me"),
        message("reply", "assistant", "run-1", "Watching CI now."),
        message("wake-reply", "assistant", "run-2", " \n"),
      ],
      latestRun: null,
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    expect(deriveTimelineMinimapItems(rows)[0]?.assistantText).toBe("Watching CI now.");
  });
});

describe("resolveTimelineMinimapPreview", () => {
  it("previews a quote, a context chip and a file link in the user's message as their text", () => {
    const quote = serializeAssistantCitation({
      version: 1,
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("thread-1"),
      messageId: MessageId.make("assistant-1"),
      text: "The cache misses on a cold start.",
      start: 0,
      end: 33,
      prefix: "",
      suffix: "",
    });
    const file = formatComposerContextReference({
      kind: "file",
      contextId: toComposerContextId("readme"),
      label: "README.md",
    });
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: `${quote}\nWhere do ${file} and [math.ts](src/math.ts) cover this?`,
      assistantText: null,
    });
    expect(preview?.userText).toBe(
      "The cache misses on a cold start. Where do README.md and math.ts cover this?",
    );
  });
  it("keeps single tildes as the user message bubble shows them", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: "Deploy takes 2~3 days, review 4~5 days",
      assistantText: null,
    });
    expect(preview?.userText).toBe("Deploy takes 2~3 days, review 4~5 days");
  });
});
