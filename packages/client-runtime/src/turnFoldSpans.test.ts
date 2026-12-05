import { RunId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  deriveResponseSpanFolds,
  formatSpanFoldLabel,
  notificationBreaksResponseSpan,
  type SpanFoldEntryInput,
} from "./turnFoldSpans.ts";

const at = (seconds: number) => {
  const totalSeconds = Math.floor(seconds);
  const hours = String(Math.floor(totalSeconds / 3600)).padStart(2, "0");
  const minutes = String(Math.floor((totalSeconds % 3600) / 60)).padStart(2, "0");
  const secs = String(totalSeconds % 60).padStart(2, "0");
  return `2026-12-02T${hours}:${minutes}:${secs}.000Z`;
};

const prompt = (id: string, seconds: number, runId: RunId | null = null): SpanFoldEntryInput => ({
  id,
  runId,
  createdAt: at(seconds),
  endedAt: at(seconds),
  kind: "prompt",
});

const steer = (id: string, seconds: number, runId: RunId | null): SpanFoldEntryInput => ({
  id,
  runId,
  createdAt: at(seconds),
  endedAt: at(seconds),
  kind: "steer",
});

const work = (
  id: string,
  runId: RunId,
  seconds: number,
  extra?: Partial<SpanFoldEntryInput>,
): SpanFoldEntryInput => ({
  id,
  runId,
  createdAt: at(seconds),
  endedAt: at(seconds),
  kind: "other",
  ...extra,
});

const wake = (
  id: string,
  runId: RunId,
  seconds: number,
  extra?: Partial<SpanFoldEntryInput>,
): SpanFoldEntryInput => ({
  id,
  runId,
  createdAt: at(seconds),
  endedAt: at(seconds),
  kind: "wake",
  ...extra,
});

const breakWake = (id: string, runId: RunId, seconds: number): SpanFoldEntryInput => ({
  id,
  runId,
  createdAt: at(seconds),
  endedAt: at(seconds),
  kind: "break-wake",
});

const reply = (
  id: string,
  runId: RunId,
  seconds: number,
  text: string,
  assistant?: Partial<NonNullable<SpanFoldEntryInput["assistant"]>>,
  extra?: Partial<SpanFoldEntryInput>,
): SpanFoldEntryInput => ({
  id,
  runId,
  createdAt: at(seconds),
  endedAt: at(seconds),
  kind: "assistant",
  assistant: { text, ...assistant },
  ...extra,
});

describe("turnFoldSpans", () => {
  it("produces no span fold for a single-run turn or separate runs without a wake", () => {
    const r1 = RunId.make("run-1");
    const r2 = RunId.make("run-2");
    expect(
      deriveResponseSpanFolds({
        entries: [
          prompt("u1", 0, r1),
          work("w1", r1, 5),
          reply("a1", r1, 15, "Done with the change."),
        ],
      }).size,
    ).toBe(0);
    expect(
      deriveResponseSpanFolds({
        entries: [
          prompt("u1", 0, r1),
          work("w1", r1, 5),
          reply("a1", r1, 15, "First run."),
          work("w2", r2, 20),
          reply("a2", r2, 25, "Second run without wake."),
        ],
      }).size,
    ).toBe(0);
  });

  it("collapses multi-run subagent and PR-watch chains into one span fold", () => {
    const r6 = RunId.make("run-6");
    const r7 = RunId.make("run-7");
    const r8 = RunId.make("run-8");
    const finalReport =
      "### Ready to merge\n\n- **PR:** #47146\n- **Checks:** all 38/38 green and Macroscope approved.";
    const folds = deriveResponseSpanFolds({
      entries: [
        prompt("u1", 0, r6),
        work("w6", r6, 30),
        reply("a6", r6, 119, "Waiting on Claude Fable 5.2 confirmation."),
        wake("n7", r7, 200),
        work("w7", r7, 250),
        reply("a7", r7, 430, "Opened #47146 and watching CI and review bots."),
        wake("n8", r8, 600),
        work("w8", r8, 630),
        reply("a8", r8, 662, finalReport),
      ],
    });

    expect(folds.size).toBe(1);
    const fold = folds.get("w6");
    expect(fold).toBeDefined();
    expect(fold?.runId).toBe(RunId.make("span:run-8"));
    expect(fold?.stepCount).toBe(3);
    expect(fold?.live).toBe(false);
    expect(fold?.label).toBe("Worked for 11m 2s · 3 steps");
    expect(fold?.answerEntryId).toBe("a8");
    expect([...(fold?.retainedEntryIds ?? [])]).toEqual([]);
    expect([...(fold?.hiddenEntryIds ?? [])]).toEqual(["w6", "a6", "n7", "w7", "a7", "n8", "w8"]);
  });

  it("retains an earlier substantive report when the final wake reply is thin", () => {
    const r1 = RunId.make("run-1");
    const r2 = RunId.make("run-2");
    const report =
      "# Merge spree complete: all 7 PRs are merged\n\nEvery pull request passed required checks and was merged cleanly into main in dependency order without leaving stale worktrees behind.";
    const folds = deriveResponseSpanFolds({
      entries: [
        prompt("u1", 0, r1),
        work("w1", r1, 10),
        reply("a1", r1, 60, report, { phase: "final_answer" }),
        wake("n2", r2, 120),
        work("w2", r2, 125),
        reply("a2", r2, 130, "No action needed. #23983 already merged at 54f284d."),
      ],
    });

    const fold = folds.get("w1");
    expect(fold?.answerEntryId).toBe("a2");
    expect([...(fold?.retainedEntryIds ?? [])]).toEqual(["a1"]);
    expect(fold?.hiddenEntryIds.has("a1")).toBe(false);
    expect(fold?.hiddenEntryIds.has("a2")).toBe(false);
    expect(fold?.hiddenEntryIds.has("n2")).toBe(true);
  });

  it("collapses intermediate Codex final_answer updates when a substantive final answer arrives", () => {
    const r1 = RunId.make("run-1");
    const r2 = RunId.make("run-2");
    const folds = deriveResponseSpanFolds({
      entries: [
        prompt("u1", 0, r1),
        work("w1", r1, 5),
        reply(
          "a1",
          r1,
          20,
          "All five council members are working in separate worktrees on the design brief.",
          { phase: "final_answer" },
        ),
        wake("n2", r2, 60),
        work("w2", r2, 70),
        reply(
          "a2",
          r2,
          120,
          "### Council complete\n\nAll five proposals landed cleanly and the winning design is ready for review.",
          { phase: "final_answer" },
        ),
      ],
    });

    const fold = folds.get("w1");
    expect(fold?.hiddenEntryIds.has("a1")).toBe(true);
    expect(fold?.hiddenEntryIds.has("a2")).toBe(false);
  });

  it("never retains an explicit commentary or short interim narration reply", () => {
    const r1 = RunId.make("run-1");
    const r2 = RunId.make("run-2");
    const folds = deriveResponseSpanFolds({
      entries: [
        prompt("u1", 0, r1),
        reply(
          "a1",
          r1,
          20,
          "Let me check the changed files, run the unit tests, inspect the logs, and verify whether any leftover build artifacts remain in the worktree before wrapping up.",
        ),
        wake("n2", r2, 60),
        reply("a2", r2, 70, "All checks passed."),
      ],
    });

    const fold = folds.get("a1");
    expect([...(fold?.retainedEntryIds ?? [])]).toEqual([]);
    expect(fold?.hiddenEntryIds.has("a1")).toBe(true);
  });

  it("falls back to the last non-blank reply when the trailing wake run is blank", () => {
    const r1 = RunId.make("run-1");
    const r2 = RunId.make("run-2");
    const folds = deriveResponseSpanFolds({
      entries: [
        prompt("u1", 0, r1),
        work("w1", r1, 5),
        reply("a1", r1, 20, "The fix is ready and Sol approved it."),
        wake("n2", r2, 60),
        reply("a2", r2, 65, "   "),
      ],
    });

    const fold = folds.get("w1");
    expect(fold?.answerEntryId).toBe("a1");
    expect(fold?.hiddenEntryIds.has("a1")).toBe(false);
    expect(fold?.hiddenEntryIds.has("a2")).toBe(true);
  });

  it("breaks spans on system and background command wakes so late notices never hide finished answers", () => {
    const r1 = RunId.make("run-1");
    const r2 = RunId.make("run-2");
    const r3 = RunId.make("run-3");
    const folds = deriveResponseSpanFolds({
      entries: [
        prompt("u1", 0, r1),
        work("w1", r1, 10),
        reply("a1", r1, 30, "Waiting on Fable."),
        wake("n2", r2, 60),
        work("w2", r2, 70),
        reply("a2", r2, 90, "### PR #26874 is ready to merge\n\nEverything passed."),
        breakWake("n3", r3, 7290),
        reply(
          "a3",
          r3,
          7295,
          "Correction: the web dev server hit its 2-hour background limit and stopped. Both ports are free and the branch is unchanged.",
        ),
      ],
    });

    expect(folds.size).toBe(1);
    const fold = folds.get("w1");
    expect(fold?.runId).toBe(RunId.make("span:run-2"));
    expect(fold?.answerEntryId).toBe("a2");
    expect(fold?.hiddenEntryIds.has("a2")).toBe(false);
    expect(fold?.hiddenEntryIds.has("n3")).toBe(false);
    expect(fold?.hiddenEntryIds.has("a3")).toBe(false);
    expect(
      notificationBreaksResponseSpan({
        source: { kind: "command" },
      } as never),
    ).toBe(true);
    expect(
      notificationBreaksResponseSpan({
        source: { kind: "system" },
      } as never),
    ).toBe(true);
    expect(
      notificationBreaksResponseSpan({
        source: { kind: "delegated_task", taskIds: [] },
      } as never),
    ).toBe(false);
    expect(
      notificationBreaksResponseSpan({
        source: { kind: "monitor" },
      } as never),
    ).toBe(false);
  });

  it("keeps live runs unabsorbed and labels earlier settled runs without a timer", () => {
    const r1 = RunId.make("run-1");
    const r2 = RunId.make("run-2");
    const r3 = RunId.make("run-3");
    const folds = deriveResponseSpanFolds({
      entries: [
        prompt("u1", 0, r1),
        work("w1", r1, 10),
        reply("a1", r1, 30, "Waiting on round 1."),
        wake("n2", r2, 60),
        work("w2", r2, 70),
        reply("a2", r2, 90, "Opened #47146 and watching CI."),
        wake("n3", r3, 120, { runUnfoldable: true }),
        work("w3", r3, 125, { runUnfoldable: true }),
      ],
      threadHasLiveRun: true,
    });

    const fold = folds.get("w1");
    expect(fold?.runId).toBe(RunId.make("span:run-2"));
    expect(fold?.live).toBe(true);
    expect(fold?.label).toBe("2 earlier steps");
    expect(fold?.answerEntryId).toBe("a2");
    expect(fold?.hiddenEntryIds.has("a2")).toBe(false);
    expect(fold?.hiddenEntryIds.has("n3")).toBe(false);
    expect(fold?.hiddenEntryIds.has("w3")).toBe(false);
  });

  it("keeps failed mid-chain runs unabsorbed and splits around them", () => {
    const r1 = RunId.make("run-1");
    const r2 = RunId.make("run-2");
    const r3 = RunId.make("run-3");
    const r4 = RunId.make("run-4");
    const r5 = RunId.make("run-5");
    const folds = deriveResponseSpanFolds({
      entries: [
        prompt("u1", 0, r1),
        work("w1", r1, 5),
        reply("a1", r1, 10, "Step 1"),
        wake("n2", r2, 20),
        reply("a2", r2, 30, "Step 2"),
        wake("n3", r3, 40, { runFailed: true }),
        work("err3", r3, 45, { runFailed: true }),
        wake("n4", r4, 60),
        reply("a4", r4, 70, "Step 4"),
        wake("n5", r5, 80),
        reply("a5", r5, 90, "Step 5 final"),
      ],
    });

    expect([...folds.keys()]).toEqual(["w1", "n4"]);
    expect(folds.get("w1")?.stepCount).toBe(2);
    expect(folds.get("n4")?.stepCount).toBe(2);
  });

  it("preserves pinned entries, question context, latest compaction, and splits at steers", () => {
    const r1 = RunId.make("run-1");
    const r2 = RunId.make("run-2");
    const r3 = RunId.make("run-3");
    const folds = deriveResponseSpanFolds({
      entries: [
        prompt("u1", 0, r1),
        work("c1", r1, 5, { kind: "compaction" }),
        reply("qctx", r1, 10, "The pin icon is on the hover button.", { questionContext: true }),
        work("qa", r1, 15, { kind: "pinned" }),
        wake("n2", r2, 30),
        work("c2", r2, 35, { kind: "compaction" }),
        work("render", r2, 40, { kind: "pinned" }),
        reply("a2", r2, 50, "Pre-steer update."),
        steer("s1", 55, r2),
        work("w2b", r2, 60),
        reply("a2b", r2, 70, "Waiting on round 3."),
        wake("n3", r3, 80),
        reply("a3", r3, 90, "Final post-steer answer."),
      ],
    });

    const preSteer = folds.get("c1");
    expect(preSteer?.runId).toBe(RunId.make("span:run-2:steer:s1"));
    expect(preSteer?.hiddenEntryIds.has("c1")).toBe(true);
    expect(preSteer?.hiddenEntryIds.has("c2")).toBe(false);
    expect(preSteer?.hiddenEntryIds.has("qctx")).toBe(false);
    expect(preSteer?.hiddenEntryIds.has("qa")).toBe(false);
    expect(preSteer?.hiddenEntryIds.has("render")).toBe(false);
    expect(preSteer?.hiddenEntryIds.has("a2")).toBe(false);

    const postSteer = folds.get("w2b");
    expect(postSteer?.runId).toBe(RunId.make("span:run-3"));
    expect(postSteer?.hiddenEntryIds.has("a2b")).toBe(true);
    expect(postSteer?.hiddenEntryIds.has("a3")).toBe(false);
  });

  it("does not fold bare wake notifications with no response runs, and keeps trailing unhandled wakes visible", () => {
    const bare = deriveResponseSpanFolds({
      entries: [wake("n1", RunId.make("runless:n1"), 10), wake("n2", RunId.make("runless:n2"), 20)],
    });
    expect(bare.size).toBe(0);

    const r1 = RunId.make("run-1");
    const r2 = RunId.make("run-2");
    const withTrailingWake = deriveResponseSpanFolds({
      entries: [
        prompt("u1", 0, r1),
        reply("a1", r1, 10, "Waiting on worker 1."),
        wake("n2", r2, 20),
        reply("a2", r2, 30, "Finished worker 1 report."),
        wake("n3", RunId.make("runless:n3"), 40),
      ],
    });
    const fold = withTrailingWake.get("a1");
    expect(fold?.stepCount).toBe(2);
    expect(fold?.hiddenEntryIds.has("n2")).toBe(true);
    expect(fold?.hiddenEntryIds.has("a2")).toBe(false);
    expect(fold?.hiddenEntryIds.has("n3")).toBe(false);
    expect(fold?.entryIds.has("n3")).toBe(false);
  });

  it("retains an earlier run's within-run rescued report when a trailing wake is thin", () => {
    const r1 = RunId.make("run-1");
    const r2 = RunId.make("run-2");
    const report =
      "Opened #47146 with the span-fold implementation, verified all 342 unit and browser tests, checked two-level expansion and Zen mode in the live app, and confirmed every reply-retention trap case across web and mobile.";
    const staleNote =
      "Investigated the timeline folding helpers across web and mobile and drafted a rough outline of the changes we might try first before running any checks.";
    const folds = deriveResponseSpanFolds({
      entries: [
        prompt("u1", 0, r1),
        reply("stale", r1, 10, staleNote, { retainedWithinRun: false }),
        work("w1", r1, 20),
        reply("report", r1, 40, report, { retainedWithinRun: true }),
        work("watch", r1, 45),
        reply("signoff", r1, 50, "Watching CI."),
        wake("n2", r2, 120),
        reply("a2", r2, 125, "Already merged."),
      ],
    });
    const fold = folds.get("stale");
    expect(fold?.answerEntryId).toBe("a2");
    expect([...(fold?.retainedEntryIds ?? [])]).toEqual(["report"]);
    expect(fold?.hiddenEntryIds.has("report")).toBe(false);
    expect(fold?.hiddenEntryIds.has("stale")).toBe(true);
    expect(fold?.hiddenEntryIds.has("signoff")).toBe(true);
  });

  it("keeps a previous span settled when a new user prompt starts a live run with no output yet", () => {
    const r1 = RunId.make("run-1");
    const r2 = RunId.make("run-2");
    const r3 = RunId.make("run-3");
    const folds = deriveResponseSpanFolds({
      threadHasLiveRun: true,
      entries: [
        prompt("u1", 0, r1),
        work("w1", r1, 10),
        reply("a1", r1, 30, "Waiting on worker."),
        wake("n2", r2, 60),
        reply("a2", r2, 90, "All checks passed and PR is ready."),
        prompt("u2", 120, r3),
      ],
    });
    const fold = folds.get("w1");
    expect(fold?.live).toBe(false);
    expect(fold?.label).toBe("Worked for 1m 30s · 2 steps");
  });

  it("prefers the last non-commentary reply over trailing commentary in the final settled run", () => {
    const r1 = RunId.make("run-1");
    const r2 = RunId.make("run-2");
    const report =
      "### Full report\n\nAll tests passed, the PR is updated, and every review finding is resolved cleanly.";
    const folds = deriveResponseSpanFolds({
      entries: [
        prompt("u1", 0, r1),
        reply("a1", r1, 10, "Waiting on worker."),
        wake("n2", r2, 30),
        reply("report", r2, 50, report, { phase: "final_answer" }),
        reply("trail", r2, 55, "Closing background cleanup tasks and tidying the workspace.", {
          phase: "commentary",
        }),
      ],
    });
    const fold = folds.get("a1");
    expect(fold?.answerEntryId).toBe("report");
    expect(fold?.hiddenEntryIds.has("report")).toBe(false);
    expect(fold?.hiddenEntryIds.has("trail")).toBe(true);

    const commentaryOnly = deriveResponseSpanFolds({
      entries: [
        prompt("u1", 0, r1),
        reply("c1", r1, 10, "Checking round 1.", { phase: "commentary" }),
        wake("n2", r2, 20),
        reply("c2", r2, 30, "Checked round 2.", { phase: "commentary" }),
      ],
    });
    expect(commentaryOnly.get("c1")?.answerEntryId).toBe("c2");
  });

  it("formats span fold labels for settled, durationless, and live states", () => {
    expect(formatSpanFoldLabel({ stepCount: 9, duration: "36m 2s", live: false })).toBe(
      "Worked for 36m 2s · 9 steps",
    );
    expect(formatSpanFoldLabel({ stepCount: 2, duration: null, live: false })).toBe(
      "Worked · 2 steps",
    );
    expect(formatSpanFoldLabel({ stepCount: 5, duration: "10m", live: true })).toBe(
      "5 earlier steps",
    );
  });
});
