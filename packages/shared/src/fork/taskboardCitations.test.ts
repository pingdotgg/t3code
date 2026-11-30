import { type AssistantCitation, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  expandAssistantCitationsForProvider,
  renderAssistantCitationsAsText,
  serializeAssistantCitation,
} from "../assistantCitations.ts";

function makeCitation(messageId: string, comment?: string): AssistantCitation {
  return {
    version: 1,
    environmentId: EnvironmentId.make("env-1"),
    threadId: ThreadId.make("thread-1"),
    messageId: MessageId.make(messageId),
    text: "Deploy to prod now?",
    start: 0,
    end: 19,
    prefix: "",
    suffix: "",
    ...(comment !== undefined ? { comment } : {}),
  };
}

describe("taskboardCitations", () => {
  it("attributes Taskboard-only quotes to the host Taskboard rather than earlier assistant responses", () => {
    const prompt = serializeAssistantCitation(makeCitation("taskboard-task-t-1"));
    const expanded = expandAssistantCitationsForProvider(prompt);

    expect(expanded).toContain("host Taskboard (anytask), not earlier assistant responses");
    expect(renderAssistantCitationsAsText(prompt)).toContain("> Taskboard quote:");
    expect(renderAssistantCitationsAsText(prompt)).not.toContain("> Assistant quote:");
  });

  it("distinguishes Taskboard quotes from assistant quotes in mixed prompts", () => {
    const prompt = [
      serializeAssistantCitation(makeCitation("message-1")),
      serializeAssistantCitation(makeCitation("taskboard-task-t-2", "Hold off")),
    ].join(" ");
    const expanded = expandAssistantCitationsForProvider(prompt);

    expect(expanded).toContain('starts with "taskboard-task-"');
    expect(expanded).toContain("optional citation.comment");
    const rendered = renderAssistantCitationsAsText(prompt);
    expect(rendered).toContain("> Assistant quote:");
    expect(rendered).toContain("> Taskboard quote:");
  });

  it("keeps ordinary assistant-only citation framing unchanged", () => {
    const prompt = serializeAssistantCitation(makeCitation("message-1"));
    const expanded = expandAssistantCitationsForProvider(prompt);

    expect(expanded).toContain(
      "The following excerpts were selected from earlier assistant responses.",
    );
    expect(expanded).not.toContain("Taskboard");
  });
});
