import { describe, expect, it } from "vite-plus/test";

import { selectRetainedTurnFoldAssistantIds, type TurnFoldReplyEntry } from "./turnFoldReplies.ts";

describe("turnFoldReplies", () => {
  it("keeps the assistant context immediately before an answered question", () => {
    const entries: TurnFoldReplyEntry[] = [
      { kind: "assistant", id: "early", text: "Checking the codebase." },
      { kind: "work" },
      {
        kind: "assistant",
        id: "context",
        text: "The pin icon is just the hover button on the highlighted row.",
      },
      { kind: "reasoning" },
      { kind: "work", toolName: "AskUserQuestion" },
      { kind: "question-answer" },
      { kind: "work" },
      { kind: "assistant", id: "final", text: "Sol round 2 is running." },
    ];
    expect([...selectRetainedTurnFoldAssistantIds(entries)]).toEqual(["context"]);
  });

  describe("a short sign-off after an answer", () => {
    const answer = {
      kind: "assistant",
      id: "answer",
      text: "Closed #25391, #24213, and #16016 as fixed, plus #16252 since it no longer occurs, each with a reason comment; #25623 was already closed, and #25632 is now updated with main merged in at 0a511f7.",
    } as const;
    const watch = { kind: "work", toolName: "mcp__t3-code__watch_pull_request" } as const;
    const retained = (...entries: TurnFoldReplyEntry[]) => [
      ...selectRetainedTurnFoldAssistantIds([
        ...entries,
        { kind: "assistant", id: "final", text: "Watching #25632." },
      ]),
    ];

    it("keeps the answer when only housekeeping separates them", () => {
      expect(retained(answer, watch)).toEqual(["answer"]);
      expect(retained(answer, { kind: "reasoning" })).toEqual(["answer"]);
      expect(
        retained(answer, watch, { kind: "assistant", id: "note", text: "The watch is on." }),
      ).toEqual(["answer"]);
      expect(
        retained({ ...answer, text: `Let me know if you want changes. ${answer.text}` }, watch),
      ).toEqual(["answer"]);
      expect(
        retained({ ...answer, text: `Now I'm confident the fix is right. ${answer.text}` }, watch),
      ).toEqual(["answer"]);
      // A long structured reply is an answer even when it opens like a progress note.
      expect(
        retained(
          {
            ...answer,
            text: `I'm reviewing the diff. Findings:\n\n- **Finding 1:** ${answer.text}\n- **Finding 2:** ${answer.text}`,
          },
          watch,
        ),
      ).toEqual(["answer"]);
    });
  });

  describe("a cleanup note after a background-task kill", () => {
    const answer = {
      kind: "assistant",
      id: "answer",
      text: `## Mail router is live\n\n${"Routing verified against the live worker. ".repeat(60)}`,
    } as const;
    const kill = { kind: "work", toolName: "Run manage_task" } as const;
    const note = (text: string): TurnFoldReplyEntry => ({ kind: "assistant", id: "final", text });
    const cleanup = `I stopped the leftover verification task. ${"It had finished its check. ".repeat(20)}`;

    it("keeps the answer when a plain note follows a display-titled task kill", () => {
      const reasoning = { kind: "reasoning" } as const;
      expect([
        ...selectRetainedTurnFoldAssistantIds([answer, kill, reasoning, note(cleanup)]),
      ]).toEqual(["answer"]);
      expect([
        ...selectRetainedTurnFoldAssistantIds([answer, kill, note("Stopped the leftover task.")]),
      ]).toEqual(["answer"]);
    });

    it("does not treat a longer note as a sign-off without cleanup before it", () => {
      expect([
        ...selectRetainedTurnFoldAssistantIds([answer, { kind: "reasoning" }, note(cleanup)]),
      ]).toEqual([]);
      expect([
        ...selectRetainedTurnFoldAssistantIds([answer, kill, note(`## Receipt\n\n${cleanup}`)]),
      ]).toEqual([]);
    });
  });
});
