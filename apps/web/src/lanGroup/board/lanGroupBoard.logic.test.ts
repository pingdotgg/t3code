import type {
  LanGroupId,
  LanGroupMember,
  LanGroupMemberId,
  LanGroupTask,
  LanGroupTaskId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  assigneeView,
  attachmentUrl,
  canReturnReview,
  firstLine,
  indexTasks,
  myTaskAction,
  pendingWaitTitles,
  pullRequestNumber,
  sharedRequirement,
  taskNumbers,
  tasksByColumn,
  waitTitles,
} from "./lanGroupBoard.logic";

const ZHANGSAN = "member-zhangsan" as LanGroupMemberId;
const LISI = "member-lisi" as LanGroupMemberId;
const XIAOWANG = "member-xiaowang" as LanGroupMemberId;

const members: Array<LanGroupMember> = [
  [ZHANGSAN, "张三"],
  [LISI, "李四"],
  [XIAOWANG, "小王"],
].map(([id, name]) => ({
  id: id as LanGroupMemberId,
  name: name as string,
  role: id === ZHANGSAN ? "owner" : "member",
  client: "desktop",
  online: true,
  joinedAt: "2026-12-04T01:00:00.000Z",
  ai: null,
}));

const task = (
  partial: Pick<LanGroupTask, "id" | "title" | "kind" | "assignee" | "column"> &
    Partial<LanGroupTask>,
): LanGroupTask => ({
  groupId: "group-export" as LanGroupId,
  requirement: "导出支持 Excel",
  draftId: null,
  details: "",
  acceptanceCriteria: [],
  waitsOn: [],
  reviews: [],
  requestedBy: ZHANGSAN,
  round: 0,
  returnReason: null,
  progress: null,
  sourceMessageId: null,
  createdAt: "2026-12-04T01:10:00.000Z",
  updatedAt: "2026-12-04T01:40:00.000Z",
  completedAt: null,
  ...partial,
});

const T1 = "task-fields" as LanGroupTaskId;
const T2 = "task-export" as LanGroupTaskId;
const T3 = "task-tests" as LanGroupTaskId;
const T4 = "task-review" as LanGroupTaskId;

/** Prototype 02: fields and export done, tests under way, the review waiting in todo. */
const board02: Array<LanGroupTask> = [
  task({
    id: T1,
    title: "确认导出字段",
    details: "\n订单号、金额、下单时间\n按这个顺序",
    kind: "work",
    assignee: { type: "member", memberId: XIAOWANG },
    column: "done",
  }),
  task({
    id: T2,
    title: "改导出代码",
    kind: "work",
    assignee: { type: "group-ai" },
    waitsOn: [T1],
    column: "done",
  }),
  task({
    id: T3,
    title: "补导出测试",
    kind: "work",
    assignee: { type: "member-ai", memberId: LISI },
    waitsOn: [T2],
    column: "doing",
  }),
  task({
    id: T4,
    title: "验收 Excel 导出",
    kind: "review",
    assignee: { type: "member", memberId: LISI },
    waitsOn: [T3],
    reviews: [T3],
    column: "todo",
  }),
];

/** Prototype 03: the tests wait for review, and so does the review itself. */
const board03 = board02.map((entry) =>
  entry.id === T3 || entry.id === T4 ? { ...entry, column: "review" as const } : entry,
);

describe("group board view", () => {
  it("lays tasks out in the four columns, numbered in board order", () => {
    const columns = tasksByColumn(board02);
    expect(columns.todo.map((entry) => entry.id)).toEqual([T4]);
    expect(columns.doing.map((entry) => entry.id)).toEqual([T3]);
    expect(columns.review).toEqual([]);
    expect(columns.done.map((entry) => entry.id)).toEqual([T1, T2]);
    expect(taskNumbers(board02).get(T4)).toBe(4);
    expect(sharedRequirement(board02)).toBe("导出支持 Excel");
    expect(
      sharedRequirement([
        ...board02,
        task({ ...board02[0]!, id: "x" as LanGroupTaskId, requirement: null }),
      ]),
    ).toBeNull();
  });

  it("names who a task is for, and what it waits on", () => {
    const byId = indexTasks(board02);
    expect(assigneeView(board02[2]!.assignee, members, ZHANGSAN)).toEqual({
      kind: "member-ai",
      name: "李四",
      isMe: false,
    });
    expect(assigneeView({ type: "group-ai" }, members, ZHANGSAN)).toEqual({ kind: "group-ai" });
    expect(
      assigneeView({ type: "member", memberId: "member-gone" as LanGroupMemberId }, members, LISI),
    ).toEqual({ kind: "person", name: null, isMe: false });
    expect(waitTitles(board02[3]!, byId)).toEqual(["补导出测试"]);
    expect(waitTitles(board02[0]!, byId)).toEqual([]);
    expect(firstLine(board02[0]!.details)).toBe("订单号、金额、下单时间");
    expect(firstLine("  \n ")).toBeNull();
  });

  it("offers the reviewer pass and return only once the work waits for review", () => {
    expect(myTaskAction(board02[3]!, LISI, indexTasks(board02))).toBeNull();
    expect(pendingWaitTitles(board02[3]!, indexTasks(board02))).toEqual(["补导出测试"]);
    const byId = indexTasks(board03);
    expect(myTaskAction(board03[3]!, LISI, byId)).toBe("review");
    expect(myTaskAction(board03[3]!, ZHANGSAN, byId)).toBeNull();
    expect(pendingWaitTitles(board03[3]!, byId)).toEqual([]);
    expect(canReturnReview(board03[3]!, byId)).toBe(true);
    const personReview = task({ ...board03[3]!, reviews: [T1], waitsOn: [T1] });
    expect(canReturnReview(personReview, byId)).toBe(false);
  });

  it("lets a person complete their own task once its waits are done", () => {
    const own = task({
      id: "task-own" as LanGroupTaskId,
      title: "核对样本",
      kind: "work",
      assignee: { type: "member", memberId: XIAOWANG },
      waitsOn: [T3],
      column: "todo",
    });
    expect(myTaskAction(own, XIAOWANG, indexTasks([...board02, own]))).toBeNull();
    const after = board02.map((entry) =>
      entry.id === T3 ? { ...entry, column: "done" as const } : entry,
    );
    expect(myTaskAction(own, XIAOWANG, indexTasks([...after, own]))).toBe("complete");
    expect(myTaskAction(own, LISI, indexTasks([...after, own]))).toBeNull();
    expect(myTaskAction(board02[2]!, LISI, indexTasks(board02))).toBeNull();
    expect(myTaskAction(board02[0]!, XIAOWANG, indexTasks(board02))).toBeNull();
  });

  it("loads screenshots only where the group's files are reachable", () => {
    expect(attachmentUrl("att 1", true)).toBe("/lan-group/v1/attachments/att%201");
    expect(attachmentUrl("att-1", false)).toBeNull();
  });

  it("reads a pull request's number from its link", () => {
    expect(pullRequestNumber("https://github.com/acme/app/pull/42")).toBe("#42");
    expect(pullRequestNumber("https://gitlab.example/acme/app/-/merge_requests/7")).toBe("#7");
    expect(pullRequestNumber("https://example.invalid/branches")).toBeNull();
  });
});
