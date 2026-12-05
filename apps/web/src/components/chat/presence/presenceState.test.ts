import { describe, expect, it } from "vite-plus/test";

import {
  awaitingCount,
  derivePresenceState,
  presenceSummaryText,
  type PresenceInput,
} from "./presenceState";

const working = (overrides: Partial<PresenceInput> = {}): PresenceInput => ({
  status: "working",
  editedFileCount: 3,
  worktreeLabel: "t3/feature",
  turnNumber: 2,
  approvalCount: 0,
  userInputCount: 0,
  interruptible: true,
  ...overrides,
});

describe("derivePresenceState", () => {
  it("maps an active turn to working with scope, turn and interrupt", () => {
    expect(derivePresenceState(working())).toEqual({
      kind: "working",
      editedFileCount: 3,
      worktreeLabel: "t3/feature",
      turnNumber: 2,
      canInterrupt: true,
    });
  });

  it("drops an interrupt action when the run is not interruptible", () => {
    const state = derivePresenceState(working({ interruptible: false }));
    expect(state).toMatchObject({ kind: "working", canInterrupt: false });
  });

  it("trims an empty worktree label to null and keeps a blank optional detail out", () => {
    const state = derivePresenceState(working({ worktreeLabel: "  " }));
    expect(state).toMatchObject({ kind: "working", worktreeLabel: null });
  });

  it("maps pending approvals to waiting with a jump action", () => {
    const state = derivePresenceState(working({ approvalCount: 2 }));
    expect(state).toEqual({
      kind: "waiting",
      approvalCount: 2,
      userInputCount: 0,
      awaitingTotal: 2,
      canJump: true,
    });
  });

  it("counts questions alongside approvals", () => {
    const state = derivePresenceState(working({ approvalCount: 1, userInputCount: 2 }));
    expect(state).toMatchObject({
      kind: "waiting",
      approvalCount: 1,
      userInputCount: 2,
      awaitingTotal: 3,
    });
  });

  it("does not claim waiting when nothing is pending", () => {
    expect(derivePresenceState(working({ status: "waiting" }))).toEqual({ kind: "idle" });
    expect(derivePresenceState(working({ status: "idle" }))).toEqual({ kind: "idle" });
  });

  it("clamps malformed counts and turn numbers instead of emitting negative or fractional values", () => {
    const state = derivePresenceState(
      working({
        editedFileCount: -4.7,
        turnNumber: 0,
        approvalCount: Number.NaN,
        userInputCount: 1.9,
      }),
    );
    expect(state).toEqual({
      kind: "waiting",
      approvalCount: 0,
      userInputCount: 1,
      awaitingTotal: 1,
      canJump: true,
    });
    expect(derivePresenceState(working({ editedFileCount: -1, turnNumber: 0 }))).toMatchObject({
      kind: "working",
      editedFileCount: 0,
      turnNumber: 1,
    });
  });

  it("keeps a null turn number when no turn has started", () => {
    expect(derivePresenceState(working({ turnNumber: null }))).toMatchObject({
      kind: "working",
      turnNumber: null,
    });
  });
});

describe("awaitingCount", () => {
  it("adds normalized approval and question counts", () => {
    expect(awaitingCount(working({ approvalCount: 2, userInputCount: 3 }))).toBe(5);
    expect(awaitingCount(working({ approvalCount: -1, userInputCount: Number.NaN }))).toBe(0);
  });
});

describe("presenceSummaryText", () => {
  it("reads as the working, waiting and idle lines", () => {
    expect(presenceSummaryText(derivePresenceState(working()))).toBe(
      "Working · editing 3 files in worktree t3/feature · turn 2",
    );
    const singular = presenceSummaryText(derivePresenceState(working({ editedFileCount: 1 })));
    expect(singular).toContain("editing 1 file in worktree");
    expect(singular).not.toContain("1 files");
    expect(
      presenceSummaryText(derivePresenceState(working({ approvalCount: 2, userInputCount: 1 }))),
    ).toBe("Waiting on you · 2 approvals · 1 question");
    expect(presenceSummaryText(derivePresenceState(working({ status: "idle" })))).toBe("Idle");
  });
});
