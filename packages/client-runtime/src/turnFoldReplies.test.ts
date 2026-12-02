import { describe, expect, it } from "vite-plus/test";

import {
  isAssistantReplyBlank,
  selectRetainedTurnFoldAssistantIds,
  selectTerminalAssistantEntryId,
  type TurnFoldReplyEntry,
} from "./turnFoldReplies.ts";

describe("turnFoldReplies", () => {
  it("picks the last non-blank assistant message over a trailing blank reply", () => {
    const entries: TurnFoldReplyEntry[] = [
      { kind: "assistant", id: "m1", text: "Found two duplicate PRs." },
      { kind: "tool" },
      { kind: "assistant", id: "m2", text: "   \n" },
    ];
    expect(selectTerminalAssistantEntryId(entries)).toBe("m1");
    expect(isAssistantReplyBlank({ text: "  " })).toBe(true);
    expect(isAssistantReplyBlank({ text: "", hasAttachments: true })).toBe(false);
    expect(isAssistantReplyBlank({ text: "", streaming: true })).toBe(false);
  });

  it("falls back to the last blank message when every assistant message is blank", () => {
    const entries: TurnFoldReplyEntry[] = [
      { kind: "assistant", id: "m1", text: "" },
      { kind: "assistant", id: "m2", text: "  " },
    ];
    expect(selectTerminalAssistantEntryId(entries)).toBe("m2");
  });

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
    expect([...selectRetainedTurnFoldAssistantIds(entries, "final")]).toEqual(["context"]);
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
    expect([...selectRetainedTurnFoldAssistantIds(pauseSteer, "m2")]).toEqual(["m1"]);

    const noisySteer: TurnFoldReplyEntry[] = [
      { kind: "assistant", id: "m1", text: "Checking the files now." },
      { kind: "steer" },
      { kind: "assistant", id: "m2", text: "Updated." },
    ];
    expect([...selectRetainedTurnFoldAssistantIds(noisySteer, "m2")]).toEqual([]);
  });

  it("keeps an overshadowed substantive answer before a thin wrap-up", () => {
    const review =
      "### Verdict: Approve\n\nScore: 9.5 / 10\n\nClean minimal fix solving libatomic packaging across install paths without leaking LD_LIBRARY_PATH.";
    const backRef: TurnFoldReplyEntry[] = [
      { kind: "assistant", id: "review", text: review },
      { kind: "assistant", id: "mid", text: "The review above stands unchanged." },
      {
        kind: "assistant",
        id: "wrap",
        text: "All background tasks cleaned up. The review above is complete (Approve, 9.5 / 10).",
      },
    ];
    expect([...selectRetainedTurnFoldAssistantIds(backRef, "wrap")]).toEqual(["review"]);

    const trailingWatch: TurnFoldReplyEntry[] = [
      {
        kind: "assistant",
        id: "summary",
        text: "Closed #25391, #24213, and #16016 as fixed, plus #16252 since it no longer occurs, each with a reason comment; #25623 was already closed, and #25632 is now updated with main merged in at 0a511f7.",
      },
      { kind: "tool", toolName: "mcp__t3-code__watch_pull_request" },
      {
        kind: "assistant",
        id: "wrap",
        text: "Watching #25632. I'll continue when Sol's review arrives.",
      },
    ];
    expect([...selectRetainedTurnFoldAssistantIds(trailingWatch, "wrap")]).toEqual(["summary"]);
  });

  it("does not unfold explicit commentary, WIP narration, or drafts before a full final answer", () => {
    const explicitCommentary: TurnFoldReplyEntry[] = [
      {
        kind: "assistant",
        id: "c1",
        phase: "commentary",
        text: "### Draft findings\n\n- Finding 1 with lots of detail about the build failure and rollback steps.\n- Finding 2 covering memory usage.",
      },
      { kind: "tool" },
      { kind: "assistant", id: "final", text: "Done." },
    ];
    expect([...selectRetainedTurnFoldAssistantIds(explicitCommentary, "final")]).toEqual([]);

    const fullFinal: TurnFoldReplyEntry[] = [
      {
        kind: "assistant",
        id: "draft",
        text: "### Draft review\n\n" + "Detailed draft findings. ".repeat(20),
      },
      { kind: "tool" },
      {
        kind: "assistant",
        id: "final",
        text: "### Final review\n\n" + "Complete final review covering every finding. ".repeat(20),
      },
    ];
    expect([...selectRetainedTurnFoldAssistantIds(fullFinal, "final")]).toEqual([]);

    const narrationOnly: TurnFoldReplyEntry[] = [
      {
        kind: "assistant",
        id: "n1",
        text: "Let me check the changed files, run the unit tests, inspect the logs, and verify whether any leftover build artifacts remain in the worktree before wrapping up.",
      },
      { kind: "tool" },
      { kind: "assistant", id: "final", text: "All tests pass." },
    ];
    expect([...selectRetainedTurnFoldAssistantIds(narrationOnly, "final")]).toEqual([]);

    const midWorkReviewTriage: TurnFoldReplyEntry[] = [
      {
        kind: "assistant",
        id: "triage",
        text: "Opus scored round 2 at 8.5/10. Taking both findings:\n\n- **Mobile web:** keep the collapsed controls row.\n- **Focus:** return focus to the effort chip after closing.",
      },
      { kind: "tool" },
      {
        kind: "assistant",
        id: "final",
        text: "Both fixes are in and checks pass. Waiting on round 3.",
      },
    ];
    expect([...selectRetainedTurnFoldAssistantIds(midWorkReviewTriage, "final")]).toEqual([]);

    const narrationBeforeGenericAbove: TurnFoldReplyEntry[] = [
      {
        kind: "assistant",
        id: "n1",
        text: "I will now check the changed files, update the folding guard, and run the targeted tests before pushing.",
      },
      { kind: "tool", toolName: "Bash" },
      { kind: "tool", toolName: "Edit" },
      { kind: "assistant", id: "final", text: "Pushed the changes above." },
    ];
    expect([...selectRetainedTurnFoldAssistantIds(narrationBeforeGenericAbove, "final")]).toEqual(
      [],
    );

    const planBeforeDelegation: TurnFoldReplyEntry[] = [
      {
        kind: "assistant",
        id: "plan",
        text: "Round 2 scope covers the fold guard in client-runtime, the web and mobile timeline mappers, and the ACP closing-segment narration filter before we open the pull request for review.",
      },
      { kind: "tool", toolName: "mcp__t3-code__delegate_task" },
      { kind: "tool", toolName: "mcp__t3-code__delegate_task" },
      { kind: "assistant", id: "final", text: "Both reviewers approved. No changes needed." },
    ];
    expect([...selectRetainedTurnFoldAssistantIds(planBeforeDelegation, "final")]).toEqual([]);

    const planBeforeSubagent: TurnFoldReplyEntry[] = [
      {
        kind: "assistant",
        id: "plan",
        text: "Round 2 scope covers the fold guard in client-runtime, the web and mobile timeline mappers, and the ACP closing-segment narration filter before we open the pull request for review.",
      },
      { kind: "tool" },
      { kind: "tool" },
      { kind: "assistant", id: "final", text: "Both reviewers approved. No changes needed." },
    ];
    expect([...selectRetainedTurnFoldAssistantIds(planBeforeSubagent, "final")]).toEqual([]);

    const gerundNarrationBeforeWatch: TurnFoldReplyEntry[] = [
      {
        kind: "assistant",
        id: "n2",
        text: "I'm checking the review bots, required checks, and branch merge state across the open pull request before starting the watcher so nothing gets missed while CI finishes running.",
      },
      { kind: "tool", toolName: "mcp__t3-code__watch_pull_request" },
      { kind: "assistant", id: "final", text: "Watching the PR." },
    ];
    expect([...selectRetainedTurnFoldAssistantIds(gerundNarrationBeforeWatch, "final")]).toEqual(
      [],
    );

    const closingLetMeKnow: TurnFoldReplyEntry[] = [
      {
        kind: "assistant",
        id: "closing",
        text: "Let me know if you want changes to the fold rules. Closed #25391, #24213, and #16016 as fixed, plus #16252 since it no longer occurs, and updated #25632 with main merged in at 0a511f7.",
      },
      { kind: "tool", toolName: "mcp__t3-code__link_pull_requests" },
      { kind: "assistant", id: "final", text: "Watching #25632." },
    ];
    expect([...selectRetainedTurnFoldAssistantIds(closingLetMeKnow, "final")]).toEqual(["closing"]);

    const longReviewStartingWithLooking: TurnFoldReplyEntry[] = [
      {
        kind: "assistant",
        id: "review",
        text:
          "Looking at the diff, here are the findings:\n\n- **Finding 1:** The narration guard dropped long structured reviews that open with a gerund.\n- **Finding 2:** " +
          "Detailed explanation of the affected call paths across web and mobile. ".repeat(5),
      },
      { kind: "tool", toolName: "Bash" },
      { kind: "assistant", id: "final", text: "Done, see review above." },
    ];
    expect([...selectRetainedTurnFoldAssistantIds(longReviewStartingWithLooking, "final")]).toEqual(
      ["review"],
    );
  });
});
