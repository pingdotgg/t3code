import type {
  LanGroupId,
  LanGroupMemberId,
  LanGroupSnapshot,
  LanGroupTask,
  LanGroupTaskProgress,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { createFakeLanGroupClient } from "../client/fakeClient";
import { canDecideDraft, draftRows, memberEventLine, progressCardView } from "./cards.logic";

/** The prototype group, as the fake client serves it to 张三, its owner. */
function fakeSnapshot(): LanGroupSnapshot {
  let snapshot: LanGroupSnapshot | null = null;
  createFakeLanGroupClient().subscribeGroup("group-export" as LanGroupId, (item) => {
    if (item.type === "snapshot") snapshot = item.snapshot;
  })();
  if (snapshot === null) throw new Error("The fake client sent no snapshot.");
  return snapshot;
}

const taskOf = (snapshot: LanGroupSnapshot, id: string) => {
  const found = snapshot.tasks.find((task) => task.id === id);
  if (found === undefined) throw new Error(`No task ${id}`);
  return found;
};

const progress = (fields: Partial<LanGroupTaskProgress>): LanGroupTaskProgress => ({
  round: 0,
  stage: "started",
  prUrl: null,
  prTitle: null,
  checks: "none",
  branch: null,
  summary: null,
  screenshots: [],
  updatedAt: "2026-12-04T01:00:00.000Z",
  ...fields,
});

describe("progressCardView", () => {
  it("follows the task's current round from start to review", () => {
    const snapshot = fakeSnapshot();
    expect(progressCardView(taskOf(snapshot, "task-tests"))).toMatchObject({
      status: "pr-opened",
      stepsReached: 2,
      prUrl: "https://example.invalid/pull/43",
      checks: "pending",
    });
    const done = progressCardView(taskOf(snapshot, "task-export"));
    expect(done).toMatchObject({ status: "done", stepsReached: 3, checks: "passing" });
    expect(done.summary).toContain("Excel");

    const base: LanGroupTask = taskOf(snapshot, "task-tests");
    const at = (fields: Partial<LanGroupTask>) => progressCardView({ ...base, ...fields });
    expect(at({ progress: null, column: "todo" })).toMatchObject({
      status: "waiting",
      stepsReached: 0,
    });
    for (const stage of ["waiting-approval", "declined", "failed"] as const) {
      expect(at({ progress: progress({ stage }) }).status).toBe(stage);
    }
    expect(
      at({ progress: progress({ stage: "awaiting-review", summary: "Ready" }) }),
    ).toMatchObject({ status: "awaiting-review", stepsReached: 3, summary: "Ready" });
  });

  it("shows a returned task as sent back until its next round reports, keeping its pull request", () => {
    const base = taskOf(fakeSnapshot(), "task-tests");
    const returned = {
      ...base,
      round: 1,
      returnReason: "金额要两位小数",
      column: "doing" as const,
    };
    expect(progressCardView(returned)).toMatchObject({
      status: "returned",
      round: 1,
      returnReason: "金额要两位小数",
      prUrl: "https://example.invalid/pull/43",
      summary: null,
    });
    expect(
      progressCardView({ ...returned, progress: progress({ round: 1, stage: "started" }) }).status,
    ).toBe("started");
  });
});

describe("draft cards", () => {
  it("numbers the tasks and names what each waits for", () => {
    const snapshot = fakeSnapshot();
    const draft = snapshot.drafts.find((entry) => entry.id === "draft-csv-samples")!;
    expect(draftRows(draft).map((row) => [row.number, row.task.title, row.after])).toEqual([
      [1, "收集近三个月的导出样本", []],
      [2, "对比新旧格式差异", [1]],
    ]);
  });

  it("lets only the owner decide, and only while the draft is pending", () => {
    const snapshot = fakeSnapshot();
    const pending = snapshot.drafts.find((entry) => entry.status === "pending")!;
    const confirmed = snapshot.drafts.find((entry) => entry.status === "confirmed")!;
    expect(canDecideDraft(snapshot, pending)).toBe(true);
    expect(canDecideDraft(snapshot, confirmed)).toBe(false);
    expect(canDecideDraft({ ...snapshot, me: "member-lisi" as LanGroupMemberId }, pending)).toBe(
      false,
    );
  });
});

it("names who joined or left, from the host's line once they are gone", () => {
  const snapshot = fakeSnapshot();
  const xiaowang = "member-xiaowang" as LanGroupMemberId;
  const joined = { type: "member-event", event: "joined", memberId: xiaowang } as const;
  expect(memberEventLine(snapshot, joined)).toEqual({ name: "小王" });

  const left = { ...joined, event: "left" } as const;
  const gone = { ...snapshot, members: snapshot.members.filter((m) => m.id !== xiaowang) };
  expect(memberEventLine(gone, left)).toBeNull();
  const withLine = {
    ...gone,
    messages: [{ ...gone.messages[0]!, text: "小王离开了群", card: left }],
  };
  expect(memberEventLine(withLine, left)).toEqual({ text: "小王离开了群" });
});
