import { describe, expect, it } from "vite-plus/test";

import {
  findTerminalTurnFoldAssistantIndex,
  selectRetainedTurnFoldAssistantIds,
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
      turnItemFoldReplyEntry({ type: "reasoning" }),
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
      expect(retained(answer, turnItemFoldReplyEntry({ type: "reasoning" }))).toEqual(["answer"]);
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
    it("keeps the answer across plain or linked progress notes and short sign-offs", () => {
      const link = `[report](https://example.org/${"project/".repeat(50)}results)`;
      const before = (text: string, earlier: TurnFoldReplyEntry = answer) => [
        ...selectRetainedTurnFoldAssistantIds([
          earlier,
          watch,
          { kind: "assistant", id: "final", text },
        ]),
      ];
      expect(before(`Checks passed. See the ${link}.`)).toEqual(["answer"]);
      expect(before(`!${link}`)).toEqual([]);
      expect(before(`[![preview](image.png)](${"path/".repeat(60)}report)`)).toEqual([]);
      expect(before("`" + link + "`")).toEqual([]);
      const note = { ...answer, id: "note", text: `Checks passed. See the ${link}.` };
      expect(retained(answer, note)).toEqual(["answer"]);
      const summary = `${answer.text} See the ${link}.`;
      expect(before(summary, note)).toEqual([]);
      expect(before(summary, { ...answer, text: summary })).toEqual([]);
      const question = {
        ...answer,
        text: `I checked the ${link}. Should I roll back the release?`,
      };
      expect(retained(question, watch)).toEqual(["answer"]);
      expect(retained({ ...note, text: `I'm checking the ${link}.` })).toEqual([]);
      expect(retained({ ...note, text: `## Findings\n\nChecks passed. See the ${link}.` })).toEqual(
        ["note"],
      );

      const report = { ...answer, text: "The checks are complete. ".repeat(20) };
      const edit = { kind: "work" } as const;
      for (const reference of ["report", link]) {
        const progress = {
          ...note,
          text: `I'm checking the pending test results against the ${reference} before I close out the run. The unit tests are complete and the browser checks are still waiting on the last background task.`,
        };
        expect(retained(report, progress)).toEqual(["answer"]);
        expect(retained(report, edit, progress)).toEqual(["answer"]);
        expect(retained(report, edit, progress, { kind: "wake" })).toEqual(["answer"]);
        expect(retained(report, edit, progress, edit)).toEqual([]);
        expect(retained(report, { ...progress, text: `${progress.text}\n\n## Findings` })).toEqual([
          "note",
        ]);
      }
    });
    it("keeps a long answer when one tool call separates them", () => {
      const longAnswer = { ...answer, text: `## Findings\n\n- ${answer.text}\n- ${answer.text}` };
      const edit = { kind: "work" } as const;
      const notice = turnItemFoldReplyEntry({ type: "notification" });
      const linked = (length: number) => ({
        ...answer,
        text: `[${"x".repeat(length)}](https://example.org/report)`,
      });
      expect(retained(longAnswer, edit, notice)).toEqual(["answer"]);
      expect(retained(linked(399), edit)).toEqual([]);
      expect(retained(linked(400), edit)).toEqual(["answer"]);
      // Server paging sees a long reply as this placeholder and must agree.
      expect(retained({ ...answer, text: "x".repeat(400) }, edit)).toEqual(["answer"]);
      expect(retained(longAnswer, edit, notice, edit)).toEqual([]);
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
});
