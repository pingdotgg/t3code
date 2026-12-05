import { describe, expect, it } from "vite-plus/test";

import type { WorkLogEntry } from "../../../session-logic";
import {
  checkOutcome,
  entriesForRun,
  isVerificationCommand,
  normalizeGoal,
  summarizeEvidence,
} from "./evidenceLogic";

const AT = "2026-12-03T00:00:00.000Z";

function work(id: string, fields: Partial<WorkLogEntry> = {}): WorkLogEntry {
  return { id, createdAt: AT, label: id, tone: "tool", ...fields };
}

function command(
  id: string,
  input: string,
  fields: {
    readonly exitCode?: number;
    readonly status?: WorkLogEntry["toolLifecycleStatus"];
    readonly outputIndicatesFailure?: boolean;
    readonly runId?: string;
  } = {},
): WorkLogEntry {
  const status = fields.status ?? "completed";
  return work(id, {
    itemType: "command_execution",
    command: input,
    rawCommand: input,
    toolLifecycleStatus: status,
    runId: fields.runId as NonNullable<WorkLogEntry["runId"]>,
    structuredPayload: {
      type: "command_execution",
      input,
      status,
      ...(fields.exitCode === undefined ? {} : { exitCode: fields.exitCode }),
      ...(fields.outputIndicatesFailure === undefined
        ? {}
        : { outputIndicatesFailure: fields.outputIndicatesFailure }),
    } as unknown as NonNullable<WorkLogEntry["structuredPayload"]>,
  });
}

function fileChange(
  id: string,
  paths: readonly string[],
  changes: ReadonlyArray<{ readonly path: string; readonly operation: string }> = [],
): WorkLogEntry {
  return work(id, {
    itemType: "file_change",
    changedFiles: paths,
    structuredPayload: {
      type: "file_change",
      fileName: paths[0] ?? "unknown",
      changes: changes.map((change) => ({ ...change, path: change.path })),
    } as unknown as NonNullable<WorkLogEntry["structuredPayload"]>,
  });
}

describe("isVerificationCommand", () => {
  it("recognizes explicit test and check commands", () => {
    for (const input of ["pnpm test", "cargo clippy -- -D warnings", "just loc-check", "npm run typecheck", "pytest -q"]) {
      expect(isVerificationCommand(input)).toBe(true);
    }
  });

  it("does not mistake ordinary commands for checks", () => {
    for (const input of ["git status", "git checkout main", "pnpm install", "ls -la"]) {
      expect(isVerificationCommand(input)).toBe(false);
    }
  });
});

describe("checkOutcome", () => {
  it("maps a zero exit code to passed and a non-zero exit code to failed", () => {
    expect(checkOutcome(command("ok", "pnpm test", { exitCode: 0 }))).toBe("passed");
    expect(checkOutcome(command("bad", "pnpm test", { exitCode: 1 }))).toBe("failed");
  });

  it("maps failure signals without an exit code", () => {
    expect(checkOutcome(command("output", "pnpm test", { outputIndicatesFailure: true }))).toBe(
      "failed",
    );
    expect(checkOutcome(command("stopped", "pnpm test", { status: "stopped", exitCode: 0 }))).toBe(
      "failed",
    );
  });

  it("leaves unfinished checks unknown instead of calling them passed", () => {
    expect(checkOutcome(command("running", "pnpm test", { status: "inProgress" }))).toBe("unknown");
  });
});

describe("summarizeEvidence", () => {
  it("summarizes a turn with recorded evidence", () => {
    const summary = summarizeEvidence(
      [
        command("check-1", "pnpm test", { exitCode: 0 }),
        command("cmd-2", "git status", { exitCode: 0 }),
        fileChange(
          "edit-1",
          ["src/a.ts", "src/b.ts"],
          [
            { path: "src/a.ts", operation: "update" },
            { path: "src/b.ts", operation: "add" },
          ],
        ),
      ],
      { status: "complete", objective: "Ship E9", sourceId: "goal:thread" },
    );

    expect(summary.checks).toEqual([
      { sourceId: "check-1", command: "pnpm test", outcome: "passed", isVerification: true },
      { sourceId: "cmd-2", command: "git status", outcome: "passed", isVerification: false },
    ]);
    expect(summary.files).toEqual([
      { path: "src/a.ts", sourceIds: ["edit-1"], operation: "update" },
      { path: "src/b.ts", sourceIds: ["edit-1"], operation: "add" },
    ]);
    expect(summary.goal).toEqual({
      status: "complete",
      objective: "Ship E9",
      sourceId: "goal:thread",
    });
    expect(summary.looksDoneButIsnt).toBe(false);
  });

  it("nudges when files changed but no test or check command was recorded", () => {
    const summary = summarizeEvidence([
      fileChange("edit-1", ["src/a.ts"]),
      command("cmd-2", "git status", { exitCode: 0 }),
    ]);

    expect(summary.files).toEqual([{ path: "src/a.ts", sourceIds: ["edit-1"] }]);
    expect(summary.checks).toHaveLength(1);
    expect(summary.checks[0]?.isVerification).toBe(false);
    expect(summary.goal).toBeNull();
    expect(summary.looksDoneButIsnt).toBe(true);
  });

  it("does not nudge an empty turn or a turn without edits", () => {
    expect(summarizeEvidence([]).looksDoneButIsnt).toBe(false);
    expect(summarizeEvidence([command("check-1", "pnpm test", { exitCode: 0 })]).looksDoneButIsnt).toBe(
      false,
    );
  });

  it("deduplicates paths and keeps every activity-log source", () => {
    const summary = summarizeEvidence([
      fileChange("edit-1", ["src/a.ts"]),
      fileChange("edit-2", ["src/a.ts", "src/b.ts"]),
    ]);

    expect(summary.files).toEqual([
      { path: "src/a.ts", sourceIds: ["edit-1", "edit-2"] },
      { path: "src/b.ts", sourceIds: ["edit-2"] },
    ]);
  });
});

describe("normalizeGoal", () => {
  it("keeps known statuses and marks unknown statuses without inventing a number", () => {
    expect(normalizeGoal({ status: "blocked" })).toEqual({ status: "blocked", sourceId: "goal" });
    expect(normalizeGoal({ status: "something_new" })).toEqual({
      status: "unknown",
      sourceId: "goal",
    });
    expect(normalizeGoal(null)).toBeNull();
  });
});

describe("entriesForRun", () => {
  it("scopes the activity log to one turn", () => {
    const entries = [
      command("a", "pnpm test", { runId: "run-1" }),
      command("b", "pnpm test", { runId: "run-2" }),
    ];
    expect(entriesForRun(entries, "run-1").map((entry) => entry.id)).toEqual(["a"]);
    expect(entriesForRun(entries, null)).toHaveLength(2);
  });
});
