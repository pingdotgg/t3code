import { describe, expect, it } from "vite-plus/test";

import {
  findTerminalTurnFoldAssistantIndex,
  isSupersededAssistantReply,
  selectRetainedTurnFoldAssistantIds,
  selectSupersededTurnFoldAssistantIds,
  selectTurnFoldSteerAnswerIds,
  turnItemFoldReplyEntry,
  type TurnFoldReplyEntry,
} from "./turnFoldReplies.ts";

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
    it("keeps a long answer when one tool call separates them", () => {
      const longAnswer = { ...answer, text: `## Findings\n\n- ${answer.text}\n- ${answer.text}` };
      const edit = { kind: "work" } as const;
      expect(retained(longAnswer, edit)).toEqual(["answer"]);
      // Server paging sees a long reply as this placeholder and must agree.
      expect(retained({ ...answer, text: "x".repeat(400) }, edit)).toEqual(["answer"]);
      expect(retained(longAnswer, edit, edit)).toEqual([]);
      expect(retained(answer, edit)).toEqual([]);
    });
    it("excludes delivery=async messages from terminal selection and keeps them inline", () => {
      const asyncNote: TurnFoldReplyEntry = {
        kind: "assistant",
        id: "async-note",
        text: "Background job finished.",
        delivery: "async",
      };
      // Trailing async notification does not displace the non-async thin sign-off as terminal,
      // so the substantive answer before the sign-off is still retained alongside the async note.
      const withTrailingAsync: TurnFoldReplyEntry[] = [
        answer,
        watch,
        { kind: "assistant", id: "final", text: "Watching #25632." },
        asyncNote,
      ];
      expect(findTerminalTurnFoldAssistantIndex(withTrailingAsync)).toBe(2);
      expect([...selectRetainedTurnFoldAssistantIds(withTrailingAsync)]).toEqual([
        "async-note",
        "answer",
      ]);

      // When the only assistant message is async, there is no terminal reply boundary.
      const onlyAsync: TurnFoldReplyEntry[] = [{ kind: "work" }, asyncNote];
      expect(findTerminalTurnFoldAssistantIndex(onlyAsync)).toBe(-1);
      expect([...selectRetainedTurnFoldAssistantIds(onlyAsync)]).toEqual(["async-note"]);

      // Async notifications between steer and steer replies do not break steer-answer detection.
      const steeredWithAsync: TurnFoldReplyEntry[] = [
        { kind: "steer" },
        asyncNote,
        { kind: "assistant", id: "steer-ans", text: "Handled steer." },
        { kind: "assistant", id: "confirm", text: "All set." },
      ];
      expect([...selectTurnFoldSteerAnswerIds(steeredWithAsync)]).toEqual(["steer-ans"]);
      expect([
        ...selectTurnFoldSteerAnswerIds(steeredWithAsync, { includeConfirmingReply: true }),
      ]).toEqual(["steer-ans", "confirm"]);
    });
  });

  describe("superseded back-to-back duplicate replies", () => {
    const firstDraft = [
      "All three rollout checks (`rev 4` on `release-a`) are live and verified end-to-end.",
      "",
      "### 1. Catalog Sync + Labels — LIVE & SERVING",
      "- Linked source `source-101` first into `feed-202` and pushed all `814/814` catalog labels (`0` errors).",
      "- Release 7 shipped and deployed live (`app-repo` PR `#3213`, commit `4e80a673`, `7,889` full-suite tests passed).",
      "",
      "Next triggers (whenever ready): reply when the external edit freeze ends.",
    ].join("\n");
    const revisedFinal = [
      "All three rollout checks (`rev 4` on `release-a`) are completed, deployed, and verified live.",
      "",
      "### 1. Catalog Sync + Labels — LIVE & SERVING",
      "- Linked source `source-101` first into `feed-202` and pushed `814/814` catalog labels (`0` errors).",
      "- Release 7 shipped and deployed live (`app-repo` PR `#3213`, commit `4e80a673`, `7,889` full-suite tests passed).",
      "",
      "No independent work remains.",
    ].join("\n");

    it("detects exact copies, verbatim containments, and lightly edited restatements", () => {
      expect(isSupersededAssistantReply("Done.", "  Done.  ")).toBe(true);
      expect(
        isSupersededAssistantReply(
          "The migration finished cleanly with all 42 rows verified in staging.",
          "The migration finished cleanly with all 42 rows verified in staging.\n\nNo independent work remains.",
        ),
      ).toBe(true);
      expect(isSupersededAssistantReply(firstDraft, revisedFinal)).toBe(true);
    });

    it("does not treat short sign-offs or distinct follow-up replies as superseding", () => {
      expect(isSupersededAssistantReply(firstDraft, "No independent work remains.")).toBe(false);
      expect(
        isSupersededAssistantReply(
          "Here is the answer.",
          "The formatter has run and all tests pass now.",
        ),
      ).toBe(false);
      expect(
        isSupersededAssistantReply(
          "CI agents picked up web-app deploy PR #3213 and are running shard 0.",
          "billing-service is now live at tag 202612201653 with all health checks green.",
        ),
      ).toBe(false);
      expect(isSupersededAssistantReply("Done with step 1.", "Done with step 2.")).toBe(false);
      // Templated status updates with different counts or targets stay distinct.
      expect(
        isSupersededAssistantReply(
          "CI status update: 6 of 14 required checks have passed so far on this branch.",
          "CI status update: 14 of 14 required checks have passed so far on this branch.",
        ),
      ).toBe(false);
      expect(
        isSupersededAssistantReply(
          "## repo-a summary\n\nAll 120 unit tests passed with 0 warnings across 18 suites.",
          "## repo-b summary\n\nAll 98 unit tests passed with 0 warnings across 14 suites.",
        ),
      ).toBe(false);
    });

    it("supersedes back-to-back restatements across reasoning, notifications, and housekeeping", () => {
      const entries: TurnFoldReplyEntry[] = [
        { kind: "assistant", id: "draft-1", text: firstDraft, phase: "final_answer" },
        { kind: "reasoning" },
        turnItemFoldReplyEntry({ type: "notification" }),
        { kind: "assistant", id: "draft-2", text: revisedFinal, phase: "final_answer" },
        { kind: "work", toolName: "t3_thread_organize" },
        {
          kind: "assistant",
          id: "final",
          text: `${revisedFinal}\n\nVerified live.`,
          phase: "final_answer",
        },
      ];
      expect([...selectSupersededTurnFoldAssistantIds(entries)]).toEqual(["draft-1", "draft-2"]);
    });

    it("never supersedes across a user steer, question answer, wake, or real tool work", () => {
      for (const boundary of [
        { kind: "steer" } as const,
        { kind: "question-answer" } as const,
        { kind: "interactive-pause" } as const,
        { kind: "wake" } as const,
        { kind: "work" } as const,
      ]) {
        const entries: TurnFoldReplyEntry[] = [
          { kind: "assistant", id: "first", text: firstDraft, phase: "final_answer" },
          boundary,
          { kind: "assistant", id: "second", text: revisedFinal, phase: "final_answer" },
        ];
        expect([...selectSupersededTurnFoldAssistantIds(entries)]).toEqual([]);
      }
    });
  });
});
