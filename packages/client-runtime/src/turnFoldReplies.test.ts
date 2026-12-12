import { describe, expect, it } from "vite-plus/test";

import {
  findTerminalTurnFoldAssistantIndex,
  selectRetainedTurnFoldAssistantIds,
  selectTurnFoldSteerAnswerIds,
  turnItemFoldReplyEntry,
  type TurnFoldReplyEntry,
} from "./turnFoldReplies.ts";

describe("turnFoldReplies", () => {
  it("maps non-work informational items to null and real work items to work", () => {
    const entry = (item: object) => turnItemFoldReplyEntry(item as never);
    expect(entry({ type: "reasoning" })).toEqual({ kind: "reasoning" });
    expect(entry({ type: "secret_request" })).toEqual({ kind: "interactive-pause" });
    for (const type of ["checkpoint", "notification", "system_notice", "todo_list"] as const) {
      expect(entry({ type }), type).toBeNull();
    }
    expect(entry({ type: "command_execution" })).toEqual({ kind: "work", toolName: undefined });
    expect(entry({ type: "dynamic_tool", toolName: "watch_pull_request" })).toEqual({
      kind: "work",
      toolName: "watch_pull_request",
    });
    expect(entry({ type: "a_future_item_type" })?.kind).toBe("work");
    expect(turnItemFoldReplyEntry(undefined)?.kind).toBe("work");
  });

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

    it("measures visible text length when inline Markdown links inflate raw length", () => {
      const longAnswer: TurnFoldReplyEntry = {
        kind: "assistant",
        id: "answer",
        text: `${answer.text}\n\n- Verified all migration checks, unit tests, and server/client parity assertions cleanly.\n- Confirmed the rebased branch passes lint and typecheck with zero warnings.\n- Do you want me to proceed with deploying the updated configuration?`,
      };
      // Real background-wakeup shape: visible text is <= 260 chars, raw Markdown is > 260 chars.
      const linkFollowUp =
        "Quick update: the full [verify.sh](/home/developer/workspace/organization-repo/scripts/verify.sh) check just finished cleanly too — all 108 checks passed with zero warnings, and the generated manifest matches the committed digest. Ready whenever you answer the question above.";
      expect(linkFollowUp.length).toBeGreaterThan(260);
      expect([
        ...selectRetainedTurnFoldAssistantIds([
          longAnswer,
          { kind: "reasoning" },
          { kind: "assistant", id: "final", text: linkFollowUp },
        ]),
      ]).toEqual(["answer"]);

      // Multiple long file/PR links pushing raw length past 400 still classify as thin.
      const multiLinkFollowUp =
        "Watching [#51049](https://github.com/pingdotgg/t3code/pull/51049) — checked [turnFoldReplies.ts:56](/Users/developer/projects/upstream-t3code-workspace/packages/shared/src/turnFoldReplies.ts:56), [ProjectionStore.ts:2701](/Users/developer/projects/upstream-t3code-workspace/apps/server/src/orchestration-v2/ProjectionStore.ts:2701), and [Spec (v2).md](</Users/developer/projects/My Docs/Spec (v2).md>).";
      expect(multiLinkFollowUp.length).toBeGreaterThan(400);
      expect([
        ...selectRetainedTurnFoldAssistantIds([
          longAnswer,
          watch,
          { kind: "assistant", id: "final", text: multiLinkFollowUp },
        ]),
      ]).toEqual(["answer"]);

      // Earlier structured answer whose Markdown link drops visible length below 180 still stays visible.
      const linkedQuestionAnswer: TurnFoldReplyEntry = {
        kind: "assistant",
        id: "linked-answer",
        text: "Patched [verify.sh](/workspace/project/packages/deployment/scripts/verification/verify.sh).\n\n- All tests pass locally.\n- The staging check still fails on permissions.\n\nShould I grant access or revert the patch?",
      };
      expect(linkedQuestionAnswer.text.length).toBeGreaterThanOrEqual(180);
      expect([
        ...selectRetainedTurnFoldAssistantIds([
          linkedQuestionAnswer,
          { kind: "reasoning" },
          { kind: "assistant", id: "final", text: "The background check completed." },
        ]),
      ]).toEqual(["linked-answer"]);

      // Negative regressions: real work, genuinely long follow-ups, images, clickable images, code spans, and narration.
      expect([
        ...selectRetainedTurnFoldAssistantIds([
          longAnswer,
          { kind: "work" },
          { kind: "assistant", id: "final", text: linkFollowUp },
        ]),
      ]).toEqual([]);

      const genuinelyLongFollowUp =
        "Quick update: the full check finished cleanly too and all suites passed with zero warnings across every package, every migration fixture matched the committed schema checksum, every client cache projection stayed in sync, and the rollout checklist is now completely verified.";
      expect(genuinelyLongFollowUp.length).toBeGreaterThan(260);
      expect([
        ...selectRetainedTurnFoldAssistantIds([
          longAnswer,
          { kind: "reasoning" },
          { kind: "assistant", id: "final", text: genuinelyLongFollowUp },
        ]),
      ]).toEqual([]);

      const imageFollowUp = `Captured the final rendered state in ![before-after-capture.png](/Users/developer/projects/upstream-t3code-workspace/artifacts/screenshots/before-after-capture-full-page-verification.png) — everything matches the expected layout and spacing across desktop and mobile viewports now.`;
      expect(imageFollowUp.length).toBeGreaterThan(260);
      expect([
        ...selectRetainedTurnFoldAssistantIds([
          longAnswer,
          { kind: "reasoning" },
          { kind: "assistant", id: "final", text: imageFollowUp },
        ]),
      ]).toEqual([]);

      const clickableImageFollowUp =
        "Final chart: [![CI timing chart](./artifacts/timings.png)](https://storage.example.com/organizations/upstream-t3code/builds/2026/12/08/run-9876543210/artifacts/ci-timing-chart-full-resolution-comparison-report-with-p95-and-p99-latency-breakdown-across-all-packages.png)";
      expect(clickableImageFollowUp.length).toBeGreaterThan(260);
      expect([
        ...selectRetainedTurnFoldAssistantIds([
          longAnswer,
          { kind: "reasoning" },
          { kind: "assistant", id: "final", text: clickableImageFollowUp },
        ]),
      ]).toEqual([]);

      const literalCodeLinkFollowUp =
        "Use `[verify.sh](/home/developer/workspace/organization-repo/scripts/verify.sh)` when linking scripts so every markdown check stays consistent — all 108 checks passed with zero warnings, and the generated manifest matches the committed digest. Ready whenever you confirm.";
      expect(literalCodeLinkFollowUp.length).toBeGreaterThan(260);
      expect([
        ...selectRetainedTurnFoldAssistantIds([
          longAnswer,
          { kind: "reasoning" },
          { kind: "assistant", id: "final", text: literalCodeLinkFollowUp },
        ]),
      ]).toEqual([]);

      // Interim narration inflated by links must still fold before a steer or thin sign-off.
      const linkedNarration =
        "Let me check [turnFoldReplies.ts](/Users/developer/projects/upstream-t3code-workspace/packages/shared/src/turnFoldReplies.ts), [ProjectionStore.ts](/Users/developer/projects/upstream-t3code-workspace/apps/server/src/orchestration-v2/ProjectionStore.ts), and [threadFeed.ts](/Users/developer/projects/upstream-t3code-workspace/packages/client-runtime/src/work-log/threadFeed.ts) now.";
      expect(linkedNarration.length).toBeGreaterThan(320);
      expect([
        ...selectRetainedTurnFoldAssistantIds([
          { kind: "assistant", id: "narration", text: linkedNarration },
          { kind: "steer" },
          { kind: "assistant", id: "final", text: "Done." },
        ]),
      ]).toEqual([]);
      expect([
        ...selectRetainedTurnFoldAssistantIds([
          { kind: "assistant", id: "narration", text: linkedNarration },
          watch,
          { kind: "assistant", id: "final", text: "Watching #25632." },
        ]),
      ]).toEqual([]);
      // A short interim progress note inflated by file links must not hide the substantive question before it.
      expect([
        ...selectRetainedTurnFoldAssistantIds([
          longAnswer,
          { kind: "assistant", id: "narration", text: linkedNarration },
          { kind: "assistant", id: "final", text: "Done." },
        ]),
      ]).toEqual(["answer"]);
      expect([
        ...selectRetainedTurnFoldAssistantIds([
          longAnswer,
          { kind: "work" },
          { kind: "assistant", id: "narration", text: linkedNarration },
          { kind: "assistant", id: "final", text: "Done." },
        ]),
      ]).toEqual([]);

      // Replies exceeding the raw link-classification cap (2000) fail isThinReply for SQL parity.
      const hugeLinkFollowUp = `Updated ${Array.from({ length: 20 }, (_, i) => `[f${i}.ts](/Users/developer/projects/upstream-t3code-workspace/packages/very-long-package-name/src/file-${i}.ts)`).join(", ")}.`;
      expect(hugeLinkFollowUp.length).toBeGreaterThan(2000);
      expect([
        ...selectRetainedTurnFoldAssistantIds([
          longAnswer,
          watch,
          { kind: "assistant", id: "final", text: hugeLinkFollowUp },
        ]),
      ]).toEqual([]);
    });
  });
});
