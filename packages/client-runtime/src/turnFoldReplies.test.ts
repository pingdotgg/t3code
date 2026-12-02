import { describe, expect, it } from "vite-plus/test";

import { selectRetainedTurnFoldAssistantIds, type TurnFoldReplyEntry } from "./turnFoldReplies.ts";

describe("turnFoldReplies", () => {
  it("keeps the assistant context immediately before an answered question", () => {
    const entries: TurnFoldReplyEntry[] = [
      { kind: "assistant", id: "early", text: "Checking the codebase." },
      { kind: "tool" },
      {
        kind: "assistant",
        id: "context",
        text: "The pin icon is just the hover button on the highlighted row.",
      },
      { kind: "reasoning" },
      { kind: "tool", toolName: "AskUserQuestion" },
      { kind: "question-answer" },
      { kind: "tool" },
      { kind: "assistant", id: "final", text: "Sol round 2 is running." },
    ];
    expect([...selectRetainedTurnFoldAssistantIds(entries)]).toEqual(["context"]);
  });

  it("keeps the assistant message right before a steer after an interactive pause or direct reply", () => {
    const pauseSteer: TurnFoldReplyEntry[] = [
      {
        kind: "assistant",
        id: "m1",
        text: "Please create the Cloudflare API token with the link and paste it below.",
      },
      { kind: "tool", toolName: "mcp__t3-code__request_secret" },
      { kind: "interactive-pause" },
      { kind: "steer" },
      { kind: "tool" },
      { kind: "assistant", id: "m2", text: "DNS is live over HTTPS." },
    ];
    expect([...selectRetainedTurnFoldAssistantIds(pauseSteer)]).toEqual(["m1"]);

    const noisySteer: TurnFoldReplyEntry[] = [
      { kind: "assistant", id: "m1", text: "Checking the files now." },
      { kind: "steer" },
      { kind: "assistant", id: "m2", text: "Updated." },
    ];
    expect([...selectRetainedTurnFoldAssistantIds(noisySteer)]).toEqual([]);
  });

  describe("a short sign-off after an answer", () => {
    const answer = {
      kind: "assistant",
      id: "answer",
      text: "Closed #25391, #24213, and #16016 as fixed, plus #16252 since it no longer occurs, each with a reason comment; #25623 was already closed, and #25632 is now updated with main merged in at 0a511f7.",
    } as const;
    const watch = { kind: "tool", toolName: "mcp__t3-code__watch_pull_request" } as const;
    const retained = (...entries: TurnFoldReplyEntry[]) => [
      ...selectRetainedTurnFoldAssistantIds([
        ...entries,
        { kind: "assistant", id: "final", text: "Watching #25632." },
      ]),
    ];

    it("keeps the answer when only housekeeping separates them", () => {
      expect(retained(answer, watch)).toEqual(["answer"]);
      expect(retained(answer, { kind: "reasoning" }, { kind: "other" })).toEqual(["answer"]);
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

    it("leaves the answer folded when the sign-off is not what hid it", () => {
      const cases: Record<string, TurnFoldReplyEntry[]> = {
        "real work ran in between": [answer, { kind: "tool" }],
        "a delegation ran in between": [
          answer,
          { kind: "tool", toolName: "mcp__t3-code__delegate_task" },
        ],
        "too many housekeeping tools ran in between": [answer, watch, watch, watch, watch, watch],
        "the provider tagged it as commentary": [{ ...answer, phase: "commentary" }, watch],
        "it is a progress note": [
          {
            ...answer,
            text: `Let me check the changed files, run the unit tests, and read the logs. ${answer.text}`,
          },
          watch,
        ],
        "it is not much longer than the sign-off": [{ ...answer, text: "Pushed the fix." }, watch],
      };
      for (const [name, entries] of Object.entries(cases)) {
        expect(retained(...entries), name).toEqual([]);
      }
    });

    it("keeps nothing extra when the last reply is a full answer", () => {
      expect([
        ...selectRetainedTurnFoldAssistantIds([
          answer,
          watch,
          { kind: "assistant", id: "final", text: `### Final review\n\n${answer.text}` },
        ]),
      ]).toEqual([]);
    });
  });
});
