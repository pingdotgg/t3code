import type {
  LanGroupId,
  LanGroupJobRequest,
  LanGroupMemberId,
  LanGroupSnapshot,
  LanGroupStreamItem,
  LanGroupTaskChangeProposal,
  LanGroupTaskChangeId,
  LanGroupTaskId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { createFakeLanGroupClient } from "./fakeClient";
import { applyLanGroupStreamItem, EMPTY_LAN_GROUP_VIEW, type LanGroupViewState } from "./reduce";

const GROUP = "group-export" as LanGroupId;
const ZHANGSAN = "member-zhangsan" as LanGroupMemberId;
const T3 = "task-tests" as LanGroupTaskId;

const request: LanGroupJobRequest = {
  jobId: "task-tests#0" as LanGroupJobRequest["jobId"],
  taskId: T3,
  requestId: "req-1",
  kind: "approval",
  title: "pnpm test",
  detail: "",
  questions: [],
  deciders: [ZHANGSAN],
  status: "pending",
  resolvedBy: null,
  reason: null,
  answers: {},
  createdAt: "2026-12-04T01:00:00.000Z",
  updatedAt: "2026-12-04T01:00:00.000Z",
};

const proposal: LanGroupTaskChangeProposal = {
  id: "change-1" as LanGroupTaskChangeId,
  jobId: "task-export#0" as LanGroupTaskChangeProposal["jobId"],
  proposedBy: { type: "group-ai" },
  taskId: T3,
  change: { kind: "update", fields: { title: "补导出和导入测试" } },
  before: {
    title: "补导出测试",
    details: "",
    acceptanceCriteria: [],
    assignee: { type: "group-ai" },
  },
  reason: "导入也要测",
  deciders: [ZHANGSAN],
  status: "pending",
  resolvedBy: null,
  declineReason: null,
  staleReason: null,
  createdAt: "2026-12-04T01:00:00.000Z",
  updatedAt: "2026-12-04T01:00:00.000Z",
};

/** The fake client as the screens see it: its group view after each change. */
function fakeGroup() {
  const client = createFakeLanGroupClient({ jobRequests: [request], taskChanges: [proposal] });
  let state: LanGroupViewState = EMPTY_LAN_GROUP_VIEW;
  client.subscribeGroup(GROUP, (item: LanGroupStreamItem) => {
    state = applyLanGroupStreamItem(state, item);
  });
  const send = (command: Parameters<typeof client.command>[1]) => client.command(GROUP, command);
  return { client, send, view: (): LanGroupSnapshot => state.snapshot! };
}

describe("the fake LAN group client", () => {
  it("keeps uploaded files to show, and sends them with a message or a new task", async () => {
    const { client, send, view } = fakeGroup();
    const { attachmentId } = await send({
      type: "attachment.upload",
      name: "shot.png",
      mimeType: "image/png",
      base64: "iVBORw0K",
      purpose: "message",
    });
    expect(client.fileUrl?.(attachmentId!)).toBe("data:image/png;base64,iVBORw0K");
    expect(client.fileUrl?.("not-uploaded")).toBeNull();
    await send({
      type: "message.send",
      text: "看图",
      mentions: [],
      replyTo: null,
      attachmentIds: [attachmentId!],
    });
    expect(
      view()
        .messages.at(-1)
        ?.attachments?.map((file) => file.name),
    ).toEqual(["shot.png"]);

    const { taskIds } = await send({
      type: "task.create",
      title: "Check the sheet",
      details: "",
      acceptanceCriteria: ["Opens in Excel"],
      assignee: { type: "group-ai" },
      waitsOn: [T3],
      attachmentIds: [attachmentId!],
    });
    const made = view().tasks.find((task) => task.id === taskIds?.[0]);
    expect(made).toMatchObject({ column: "todo", waitsOn: [T3], requestedBy: ZHANGSAN });
    expect(made?.attachments?.[0]?.id).toBe(attachmentId);
  });

  it("echoes the group AI settings, and edits, retries and removes tasks", async () => {
    const { send, view } = fakeGroup();
    const model = { instanceId: "codex", model: "gpt-5" } as never;
    await send({
      type: "group.update",
      groupAiModel: model,
      groupAiTrustedDispatchers: [ZHANGSAN],
      groupAiRequesterMayApprove: false,
    });
    expect(view().group.groupAi).toMatchObject({
      modelSelection: model,
      trustedDispatchers: [ZHANGSAN],
      requesterMayApprove: false,
    });

    await send({ type: "task.update", taskId: T3, details: "也测导入" });
    expect(view().tasks.find((task) => task.id === T3)?.details).toBe("也测导入");
    await send({ type: "task.retry", taskId: T3, expectedRound: 0 });
    expect(view().tasks.find((task) => task.id === T3)).toMatchObject({
      round: 1,
      roundKind: "retry",
      column: "todo",
      progress: { round: 1, stage: "offered" },
    });
    await send({ type: "task.remove", taskId: T3 });
    expect(view().tasks.find((task) => task.id === T3)?.archivedAt).not.toBeNull();
  });

  it("settles AI requests and proposed task changes", async () => {
    const { send, view } = fakeGroup();
    await send({
      type: "job-request.answer",
      jobId: request.jobId,
      requestId: request.requestId,
      decision: "decline",
      reason: "先别跑",
      answers: {},
    });
    expect(view().jobRequests).toEqual([
      expect.objectContaining({ status: "declined", resolvedBy: ZHANGSAN, reason: "先别跑" }),
    ]);
    await send({ type: "task-change.answer", proposalId: proposal.id, decision: "approve" });
    expect(view().taskChanges?.[0]).toMatchObject({ status: "approved", resolvedBy: ZHANGSAN });
    expect(view().tasks.find((task) => task.id === T3)?.title).toBe("补导出和导入测试");
  });
});
