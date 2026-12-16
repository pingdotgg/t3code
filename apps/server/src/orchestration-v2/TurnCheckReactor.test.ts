import { describe, expect, it } from "vite-plus/test";

import {
  TURN_CHECK_MAX_RETRIES,
  turnCheckAction,
  turnCheckApplies,
  turnCheckMessage,
} from "./TurnCheckReactor.ts";

const topLevel = {
  archivedAt: null,
  deletedAt: null,
  settledOverride: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "t" },
  workflowRun: undefined,
} as unknown as Parameters<typeof turnCheckApplies>[1];

describe("turnCheckApplies", () => {
  it("checks only completed runs of live top-level threads with nothing else running", () => {
    expect(turnCheckApplies({ status: "completed" }, topLevel, false)).toBe(true);
    for (const status of [
      "interrupted",
      "cancelled",
      "failed",
      "waiting",
      "rolled_back",
    ] as const) {
      expect(turnCheckApplies({ status }, topLevel, false)).toBe(false);
    }
    expect(turnCheckApplies({ status: "completed" }, topLevel, true)).toBe(false);
    expect(
      turnCheckApplies({ status: "completed" }, { ...topLevel, settledOverride: "settled" }, false),
    ).toBe(false);
    expect(
      turnCheckApplies(
        { status: "completed" },
        { ...topLevel, lineage: { ...topLevel.lineage, relationshipToParent: "subagent" } },
        false,
      ),
    ).toBe(false);
    expect(
      turnCheckApplies(
        { status: "completed" },
        { ...topLevel, lineage: { ...topLevel.lineage, sideChat: true } },
        false,
      ),
    ).toBe(false);
  });
});

describe("turnCheckAction", () => {
  it("resets on a pass", () => {
    expect(turnCheckAction({ exitCode: 0, failures: 2 })).toEqual({ type: "reset" });
  });

  it("reports a failure until the cap, then stops", () => {
    expect(turnCheckAction({ exitCode: 1, failures: 0 })).toEqual({ type: "report", failures: 1 });
    expect(turnCheckAction({ exitCode: 1, failures: 1 })).toEqual({ type: "report", failures: 2 });
    expect(turnCheckAction({ exitCode: 1, failures: TURN_CHECK_MAX_RETRIES })).toEqual({
      type: "ignore",
    });
  });

  it("ignores a skipped or unfinished check", () => {
    expect(turnCheckAction({ exitCode: null, failures: 0 })).toEqual({ type: "ignore" });
    expect(turnCheckAction({ exitCode: 1, skipped: true, failures: 0 })).toEqual({
      type: "ignore",
    });
  });
});

describe("turnCheckMessage", () => {
  it("quotes the check and its last output", () => {
    expect(
      turnCheckMessage({ name: "Lint", command: "vp lint", exitCode: 2, lines: ["a", "b"] }),
    ).toBe(
      'The done check "Lint" (`vp lint`) failed with exit code 2 after your last turn. Last output:\n```\na\nb\n```\nFix the cause, then end your turn.',
    );
  });
});
