import { describe, expect, it } from "vite-plus/test";

import {
  findTerminalTurnFoldAssistantIndex,
  selectRetainedTurnFoldAssistantIds,
  selectSupersededTurnFoldUpdateIds,
  selectTurnFoldSteerAnswerIds,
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

  it("folds a brief background update only once a newer reply replaces it", () => {
    const wake = { kind: "background-wake" } as const;
    const reply = (id: string, text = "Waiting on one more review."): TurnFoldReplyEntry => ({
      kind: "assistant",
      id,
      text,
    });
    const retained = (...entries: TurnFoldReplyEntry[]) => [
      ...selectRetainedTurnFoldAssistantIds(
        entries,
        undefined,
        selectSupersededTurnFoldUpdateIds(entries),
      ),
    ];
    const answer = reply("answer", "Do not deploy.");
    const update = reply("update");
    const final = reply("final", "Both reviews approved.");
    expect(retained(answer, wake, update, wake, final)).toEqual(["answer"]);
    // Findings and screenshots stay, even when a tool call ends their run.
    const report = reply("report", "x".repeat(400));
    const shot = reply("shot", "![After](/tmp/after.png)");
    expect(retained(answer, wake, report, { kind: "work" }, wake, shot, wake, final)).toEqual([
      "answer",
      "report",
      "shot",
    ]);
    // Nothing replaced it: the next wake never replied, or the user steered after reading it.
    expect(retained(answer, wake, update, wake)).toEqual(["answer", "update"]);
    const steer = { kind: "steer" } as const;
    const progress = reply("progress", "Checking the logs now.");
    expect(retained(answer, wake, update, wake, progress, { kind: "work" }, steer, final)).toEqual([
      "answer",
      "update",
    ]);
    // A steer turns the wake run into an answer to the user, even if another notice lands first.
    expect(retained(answer, wake, steer, wake, reply("steered"), wake, final)).toEqual([
      "answer",
      "steered",
    ]);
    // So does answering a question.
    const qa = { kind: "question-answer" } as const;
    expect(retained(answer, wake, update, qa, reply("decided"), wake, final)).toEqual([
      "answer",
      "update",
      "decided",
    ]);
    // A short progress note neither takes the answer's place nor outlives a steer.
    const note = { ...progress, phase: "commentary" } as const;
    expect(retained(answer, note, wake, final)).toEqual(["answer"]);
    const work = { kind: "work" } as const;
    expect(retained(progress, work, steer, work, wake, final)).toEqual([]);
    expect(retained(progress, work, qa, work, wake, final)).toEqual([]);
    // Long replies stay either way.
    const longNote: TurnFoldReplyEntry = {
      kind: "assistant",
      id: "long-note",
      text: "x".repeat(400),
      phase: "commentary",
    };
    expect(retained(answer, longNote, wake, final)).toEqual(["answer", "long-note"]);
    expect(retained(report, work, steer, work, wake, final)).toEqual(["report"]);
    // The prompt's run said nothing, so the first update is its answer.
    expect(retained({ kind: "work" }, wake, update, wake, final)).toEqual(["update"]);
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
    it("leaves large intermediate replies deferred across consecutive commands", () => {
      const command = { kind: "work" } as const;
      const replies = Array.from({ length: 4 }, (_, i) => ({
        ...answer,
        id: String(i),
        text: "x".repeat(1024),
      }));
      expect(retained(...replies, command, command)).toEqual([]);
    });
    it("keeps a detailed answer across a read, edit and build status without a wake", () => {
      const status = "Build succeeded. ".padEnd(443, "x");
      const keep = (text: string, update = status, count = 3) =>
        selectRetainedTurnFoldAssistantIds([
          { ...answer, text },
          { kind: "work", toolName: "Read" },
          ...Array.from({ length: count - 1 }, () => ({ kind: "work" as const })),
          { kind: "assistant", id: "status", text: update },
        ]).has("answer");

      const detailed = "Detailed findings. ".padEnd(2731, "x");
      expect(keep(detailed)).toBe(true);
      const withWake: TurnFoldReplyEntry[] = [
        { ...answer, text: detailed },
        { kind: "work", toolName: "Read" },
        { kind: "work" },
        { kind: "work" },
        { ...answer, id: "status", text: status },
        { kind: "wake" },
        { ...answer, id: "done", text: "Build finished." },
      ];
      expect(selectRetainedTurnFoldAssistantIds(withWake).has("answer")).toBe(true);
      expect(keep("x".repeat(1024))).toBe(true); // Paged history placeholder.
      expect(keep(detailed, "Done.")).toBe(true);
      expect(keep(detailed, status, 4)).toBe(false);
      expect(keep(detailed, "## Revised findings")).toBe(false);
      expect(keep(detailed, "First paragraph.\n\nSecond paragraph.")).toBe(false);
      expect(keep(detailed, "x".repeat(513))).toBe(false);
      expect(keep("x".repeat(1023))).toBe(false);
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
