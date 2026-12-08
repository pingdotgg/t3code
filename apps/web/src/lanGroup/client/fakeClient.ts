import type {
  LanGroupActor,
  LanGroupAttachment,
  LanGroupAttachmentId,
  LanGroupCommand,
  LanGroupCommandResult,
  LanGroupDraft,
  LanGroupDraftId,
  LanGroupEvent,
  LanGroupId,
  LanGroupListResult,
  LanGroupMember,
  LanGroupMemberId,
  LanGroupMessage,
  LanGroupMessageId,
  LanGroupPersonalAiState,
  LanGroupSnapshot,
  LanGroupStreamItem,
  LanGroupTask,
  LanGroupTaskId,
  LanGroupJobId,
} from "@t3tools/contracts";

import type { LanGroupClient } from "./LanGroupClient";

/* oxlint-disable t3code/no-untranslated-copy -- sample chat content from the prototypes, not interface copy */

/**
 * In-memory data from the prototypes (prototype-v2): the group 导出改造小组 working on
 * 导出支持 Excel. Turn it on with `?lanGroupFake=1` (or localStorage `t3.lanGroup.fake` = "1");
 * pick who you are with `t3.lanGroup.fakeAs` = zhangsan | lisi | xiaowang. Owned by the
 * contract; a line that needs other data builds it in its own directory.
 */

const GROUP = "group-export" as LanGroupId;
const ZHANGSAN = "member-zhangsan" as LanGroupMemberId;
const LISI = "member-lisi" as LanGroupMemberId;
const XIAOWANG = "member-xiaowang" as LanGroupMemberId;

const at = (minute: number) => new Date(Date.UTC(2026, 11, 4, 1, minute)).toISOString();

const members: LanGroupMember[] = [
  {
    id: ZHANGSAN,
    name: "张三",
    role: "owner",
    client: "desktop",
    online: true,
    joinedAt: at(0),
    ai: null,
  },
  {
    id: LISI,
    name: "李四",
    role: "member",
    client: "desktop",
    online: true,
    joinedAt: at(1),
    ai: { status: "working" },
  },
  {
    id: XIAOWANG,
    name: "小王",
    role: "member",
    client: "browser",
    online: false,
    joinedAt: at(2),
    ai: null,
  },
];

const task = (
  partial: Pick<LanGroupTask, "id" | "title" | "kind" | "assignee" | "column"> &
    Partial<LanGroupTask>,
): LanGroupTask => ({
  groupId: GROUP,
  requirement: "导出支持 Excel",
  draftId: "draft-excel" as LanGroupDraftId,
  details: "",
  acceptanceCriteria: [],
  waitsOn: [],
  reviews: [],
  requestedBy: ZHANGSAN,
  round: 0,
  returnReason: null,
  progress: null,
  sourceMessageId: null,
  createdAt: at(10),
  updatedAt: at(40),
  completedAt: null,
  ...partial,
});

const T1 = "task-fields" as LanGroupTaskId;
const T2 = "task-export" as LanGroupTaskId;
const T3 = "task-tests" as LanGroupTaskId;
const T4 = "task-review" as LanGroupTaskId;

const tasks: LanGroupTask[] = [
  task({
    id: T1,
    title: "确认导出字段",
    details: "订单号、客户名称、实付金额、下单时间，按这个顺序。",
    kind: "work",
    assignee: { type: "member", memberId: XIAOWANG },
    column: "done",
    completedAt: at(20),
  }),
  task({
    id: T2,
    title: "改导出代码",
    details: "新增 .xlsx 导出，保留旧的 CSV 导出。",
    acceptanceCriteria: ["下载的 .xlsx 文件能用 Excel 打开", "表头依次为订单号、金额、下单时间"],
    kind: "work",
    assignee: { type: "group-ai" },
    waitsOn: [T1],
    column: "done",
    completedAt: at(36),
    progress: {
      round: 0,
      stage: "awaiting-review",
      prUrl: "https://example.invalid/pull/42",
      prTitle: "增加 Excel 导出",
      checks: "passing",
      branch: "lan/export-excel",
      summary: "加入了 Excel 导出，金额保留两位小数，旧的 CSV 导出不变。",
      screenshots: [],
      updatedAt: at(36),
    },
  }),
  task({
    id: T3,
    title: "补导出测试",
    details: "为 .xlsx 导出补齐空数据、中文表头、金额格式三组测试。",
    acceptanceCriteria: ["三组测试都通过"],
    kind: "work",
    assignee: { type: "member-ai", memberId: LISI },
    waitsOn: [T2],
    column: "doing",
    progress: {
      round: 0,
      stage: "pr-opened",
      prUrl: "https://example.invalid/pull/43",
      prTitle: "补导出测试",
      checks: "pending",
      branch: "lan/export-excel-tests",
      summary: null,
      screenshots: [],
      updatedAt: at(41),
    },
  }),
  task({
    id: T4,
    title: "验收 Excel 导出",
    details: "核对文件、字段和金额格式。",
    acceptanceCriteria: [
      "下载的 .xlsx 文件能用 Excel 打开",
      "表头依次为订单号、金额、下单时间",
      "金额保留两位小数，空数据只导出表头",
    ],
    kind: "review",
    assignee: { type: "member", memberId: LISI },
    waitsOn: [T3],
    reviews: [T3],
    column: "todo",
  }),
];

const drafts: LanGroupDraft[] = [
  {
    id: "draft-excel" as LanGroupDraftId,
    title: "导出支持 Excel",
    requestedBy: ZHANGSAN,
    sourceMessageId: "msg-3" as LanGroupMessageId,
    status: "confirmed",
    createdAt: at(10),
    tasks: [],
  },
  {
    id: "draft-csv-samples" as LanGroupDraftId,
    title: "整理财务部历史 CSV 样本",
    requestedBy: LISI,
    sourceMessageId: "msg-7" as LanGroupMessageId,
    status: "pending",
    createdAt: at(44),
    tasks: [
      {
        ref: "collect",
        title: "收集近三个月的导出样本",
        details: "",
        acceptanceCriteria: [],
        kind: "work",
        assignee: { type: "member", memberId: XIAOWANG },
        waitsOn: [],
        reviews: [],
      },
      {
        ref: "compare",
        title: "对比新旧格式差异",
        details: "",
        acceptanceCriteria: ["列出所有不一致的字段"],
        kind: "work",
        assignee: { type: "group-ai" },
        waitsOn: ["collect"],
        reviews: [],
      },
    ],
  },
];

const message = (
  seq: number,
  author: LanGroupActor,
  text: string,
  extra: Partial<LanGroupMessage> = {},
): LanGroupMessage => ({
  id: `msg-${seq}` as LanGroupMessageId,
  seq,
  author,
  text,
  mentions: [],
  replyTo: null,
  card: null,
  createdAt: at(seq * 4),
  updatedAt: at(seq * 4),
  ...extra,
});

const messages: LanGroupMessage[] = [
  message(1, { type: "member", memberId: ZHANGSAN }, "导出要支持 Excel，财务月底要用。", {
    mentions: [],
  }),
  message(
    2,
    { type: "member", memberId: XIAOWANG },
    "字段按订单号、客户名称、实付金额、下单时间排列。",
  ),
  message(3, { type: "member", memberId: ZHANGSAN }, "@群AI 把这件事拆成任务", {
    mentions: [{ type: "group-ai" }],
  }),
  message(4, { type: "group-ai" }, "拆好了，请群主确认。", {
    card: { type: "task-draft", draftId: "draft-excel" as LanGroupDraftId },
  }),
  message(5, { type: "group-ai" }, "", { card: { type: "task-progress", taskId: T2 } }),
  message(6, { type: "member-ai", memberId: LISI }, "", {
    card: { type: "task-progress", taskId: T3 },
  }),
  message(7, { type: "member", memberId: LISI }, "@群AI 把整理历史 CSV 样本也拆一下", {
    mentions: [{ type: "group-ai" }],
  }),
  message(8, { type: "group-ai" }, "拆好了，请群主确认。", {
    card: { type: "task-draft", draftId: "draft-csv-samples" as LanGroupDraftId },
  }),
  message(
    9,
    { type: "member", memberId: LISI },
    "@张三 导出字段按这三列可以吗？订单号、金额、下单时间。",
    {
      mentions: [{ type: "member", memberId: ZHANGSAN }],
    },
  ),
];

function readFakeMe(): LanGroupMemberId {
  const who =
    typeof localStorage === "undefined" ? null : localStorage.getItem("t3.lanGroup.fakeAs");
  if (who === "lisi") return LISI;
  if (who === "xiaowang") return XIAOWANG;
  return ZHANGSAN;
}

export function isLanGroupFakeEnabled(): boolean {
  if (typeof window === "undefined") return false;
  if (new URLSearchParams(window.location.search).get("lanGroupFake") === "1") return true;
  return typeof localStorage !== "undefined" && localStorage.getItem("t3.lanGroup.fake") === "1";
}

/** `extra`: AI requests and proposed task changes a test starts with; the demo data has none. */
export function createFakeLanGroupClient(
  extra: Pick<LanGroupSnapshot, "jobRequests" | "taskChanges"> = {},
): LanGroupClient {
  const me = readFakeMe();
  let seq = messages.length;
  let state: LanGroupSnapshot = {
    group: {
      id: GROUP,
      name: "导出改造小组",
      ownerMemberId: ZHANGSAN,
      createdAt: at(0),
      groupAi: { projectLabel: "数据导出服务", directCommanders: [LISI] },
    },
    me,
    members,
    messages,
    tasks,
    drafts,
    ...extra,
    lastSeq: seq,
    readSeq: 6,
    inviteUrl:
      me === ZHANGSAN
        ? `https://192.168.1.24:3774/lan-group/join#code=demo&fp=${"0".repeat(64)}`
        : null,
  };
  const groupListeners = new Set<(item: LanGroupStreamItem) => void>();
  const listListeners = new Set<(value: LanGroupListResult) => void>();
  let personalAi: LanGroupPersonalAiState = {
    settings: {
      enabled: true,
      projectId: null,
      autoAcceptFrom: [
        { groupId: GROUP, memberId: XIAOWANG, name: "小王", groupName: "导出改造小组" },
      ],
    },
    knownMembers: [
      { groupId: GROUP, memberId: ZHANGSAN, name: "张三", groupName: "导出改造小组" },
      { groupId: GROUP, memberId: XIAOWANG, name: "小王", groupName: "导出改造小组" },
    ],
    requests: [
      {
        job: {
          id: "task-tests#0" as LanGroupJobId,
          groupId: GROUP,
          groupName: "导出改造小组",
          taskId: T3,
          round: 0,
          ai: { type: "member-ai", memberId: LISI },
          requestedBy: { memberId: ZHANGSAN, name: "张三" },
          task: {
            title: "补导出测试",
            details: "为 .xlsx 导出补齐空数据、中文表头、金额格式三组测试。",
            acceptanceCriteria: ["三组测试都通过"],
            requirement: "导出支持 Excel",
          },
          returnReason: null,
          baseBranch: "lan/export-excel",
          offeredAt: at(37),
        },
        status: "pending",
        threadId: null,
        decidedAt: null,
      },
    ],
  };
  const personalListeners = new Set<(value: LanGroupPersonalAiState) => void>();

  const listValue = (): LanGroupListResult => {
    const others = state.messages.filter(
      (m) => m.seq > state.readSeq && !(m.author.type === "member" && m.author.memberId === me),
    );
    return {
      groups: [
        {
          groupId: GROUP,
          name: state.group.name,
          role: me === ZHANGSAN ? "owner" : "member",
          connection: "connected",
          unread: others.length,
          mentions: others.filter((m) =>
            m.mentions.some((x) => x.type === "member" && x.memberId === me),
          ).length,
        },
      ],
      pendingAiRequests: personalAi.requests.filter((r) => r.status === "pending").length,
    };
  };

  const emit = (event: LanGroupEvent) => {
    seq += 1;
    const item: LanGroupStreamItem = { type: "event", envelope: { seq, event } };
    // Keep the stored snapshot current for later subscribers.
    state = { ...state, lastSeq: seq };
    switch (event.type) {
      case "message.upserted":
        state = {
          ...state,
          messages: [...state.messages.filter((m) => m.id !== event.message.id), event.message],
        };
        break;
      case "task.upserted":
        state = {
          ...state,
          tasks: [...state.tasks.filter((t) => t.id !== event.task.id), event.task],
        };
        break;
      case "draft.upserted":
        state = {
          ...state,
          drafts: [...state.drafts.filter((d) => d.id !== event.draft.id), event.draft],
        };
        break;
      case "read.updated":
        state = { ...state, readSeq: event.readSeq };
        break;
      case "group.updated":
        state = { ...state, group: event.group };
        break;
      case "member.removed":
        state = { ...state, members: state.members.filter((m) => m.id !== event.memberId) };
        break;
      case "job-request.upserted": {
        const key = (r: { readonly jobId: string; readonly requestId: string }) =>
          `${r.jobId}/${r.requestId}`;
        state = {
          ...state,
          jobRequests: [
            ...(state.jobRequests ?? []).filter((r) => key(r) !== key(event.request)),
            event.request,
          ],
        };
        break;
      }
      case "task-change.upserted":
        state = {
          ...state,
          taskChanges: [
            ...(state.taskChanges ?? []).filter((p) => p.id !== event.proposal.id),
            event.proposal,
          ],
        };
        break;
      default:
        break;
    }
    for (const listener of groupListeners) listener(item);
    for (const listener of listListeners) listener(listValue());
  };

  const now = () => new Date().toISOString();
  // A field left undefined, as in a task edit, stays as it is.
  const updateTask = (
    id: LanGroupTaskId,
    patch: { readonly [K in keyof LanGroupTask]?: LanGroupTask[K] | undefined },
  ) => {
    const current = state.tasks.find((t) => t.id === id);
    const fields = Object.fromEntries(
      Object.entries(patch).filter(([, value]) => value !== undefined),
    ) as Partial<LanGroupTask>;
    if (current) emit({ type: "task.upserted", task: { ...current, ...fields, updatedAt: now() } });
  };

  // Uploaded files, shown from data URLs since nothing stores them.
  const files = new Map<
    string,
    { readonly attachment: LanGroupAttachment; readonly url: string }
  >();
  const filesOf = (ids: ReadonlyArray<string> | undefined) =>
    (ids ?? []).flatMap((id) => files.get(id)?.attachment ?? []);
  let created = 0;
  const addTask = (fields: Omit<Parameters<typeof task>[0], "id" | "column">) => {
    created += 1;
    const id = `task-local-${created}` as LanGroupTaskId;
    const madeAt = now();
    emit({
      type: "task.upserted",
      task: task({
        id,
        column: "todo",
        requirement: null,
        draftId: null,
        requestedBy: me,
        createdAt: madeAt,
        updatedAt: madeAt,
        ...fields,
      }),
    });
    return id;
  };

  const command = async (command: LanGroupCommand): Promise<LanGroupCommandResult> => {
    switch (command.type) {
      case "message.send": {
        const attachments = filesOf(command.attachmentIds);
        const next: LanGroupMessage = {
          id: `msg-local-${seq + 1}` as LanGroupMessageId,
          seq: seq + 1,
          author: { type: "member", memberId: me },
          text: command.text,
          mentions: command.mentions,
          replyTo: command.replyTo,
          card: null,
          ...(attachments.length === 0 ? {} : { attachments }),
          ...(command.mentionSpans === undefined ? {} : { mentionSpans: command.mentionSpans }),
          createdAt: now(),
          updatedAt: now(),
        };
        emit({ type: "message.upserted", message: next });
        if (command.workPlan !== undefined) {
          const taskIds: Array<LanGroupTaskId> = [];
          for (const step of command.workPlan.steps) {
            const previous = taskIds.at(-1);
            taskIds.push(
              addTask({
                ...step,
                kind: "work",
                waitsOn:
                  command.workPlan.mode === "sequential" && previous !== undefined
                    ? [previous]
                    : [],
                sourceMessageId: next.id,
                attachments,
              }),
            );
          }
          return { messageId: next.id, taskIds };
        }
        if (command.mentions.some((m) => m.type === "group-ai")) {
          setTimeout(() => {
            emit({
              type: "message.upserted",
              message: {
                ...next,
                id: `msg-local-${seq + 1}` as LanGroupMessageId,
                seq: seq + 1,
                author: { type: "group-ai" },
                text: "收到。这是演示数据里的回复。",
                mentions: [],
                replyTo: next.id,
              },
            });
          }, 800);
        }
        return { messageId: next.id };
      }
      case "read.mark":
        emit({ type: "read.updated", readSeq: command.seq });
        return {};
      case "draft.confirm":
      case "draft.discard": {
        const draft = state.drafts.find((d) => d.id === command.draftId);
        if (draft === undefined) return {};
        emit({
          type: "draft.upserted",
          draft: { ...draft, status: command.type === "draft.confirm" ? "confirmed" : "discarded" },
        });
        if (command.type === "draft.confirm") {
          const ids = new Map(
            draft.tasks.map((t) => [t.ref, `task-${draft.id}-${t.ref}` as LanGroupTaskId]),
          );
          for (const t of draft.tasks) {
            emit({
              type: "task.upserted",
              task: task({
                id: ids.get(t.ref)!,
                title: t.title,
                details: t.details,
                acceptanceCriteria: t.acceptanceCriteria,
                kind: t.kind,
                assignee: t.assignee,
                column: "todo",
                requirement: draft.title,
                draftId: draft.id,
                waitsOn: t.waitsOn.flatMap((ref) => ids.get(ref) ?? []),
                reviews: t.reviews.flatMap((ref) => ids.get(ref) ?? []),
                requestedBy: draft.requestedBy,
              }),
            });
          }
        }
        return {};
      }
      case "task.complete":
        updateTask(command.taskId, { column: "done", completedAt: now() });
        return {};
      case "review.pass": {
        const review = state.tasks.find((t) => t.id === command.taskId);
        updateTask(command.taskId, { column: "done", completedAt: now() });
        for (const id of review?.reviews ?? [])
          updateTask(id, { column: "done", completedAt: now() });
        return {};
      }
      case "review.return": {
        // As the host does it: the AI's work starts its next round from todo with the reason,
        // and the review waits in todo until that round is done.
        const review = state.tasks.find((t) => t.id === command.taskId);
        for (const id of review?.reviews ?? []) {
          const reviewed = state.tasks.find((t) => t.id === id);
          if (reviewed === undefined || reviewed.assignee.type === "member") continue;
          updateTask(id, {
            column: "todo",
            round: reviewed.round + 1,
            returnReason: command.reason,
            completedAt: null,
            progress: reviewed.progress && {
              ...reviewed.progress,
              round: reviewed.round + 1,
              stage: "offered",
              updatedAt: now(),
            },
          });
        }
        updateTask(command.taskId, { column: "todo" });
        return {};
      }
      case "group.update": {
        const groupAi = state.group.groupAi;
        emit({
          type: "group.updated",
          group: {
            ...state.group,
            name: command.name ?? state.group.name,
            groupAi: {
              ...groupAi,
              directCommanders: command.directCommanders ?? groupAi.directCommanders,
              modelSelection:
                command.groupAiModel === undefined ? groupAi.modelSelection : command.groupAiModel,
              trustedDispatchers: command.groupAiTrustedDispatchers ?? groupAi.trustedDispatchers,
              requesterMayApprove:
                command.groupAiRequesterMayApprove ?? groupAi.requesterMayApprove,
            },
          },
        });
        return {};
      }
      case "attachment.upload": {
        const id = `file-local-${files.size + 1}` as LanGroupAttachmentId;
        files.set(id, {
          attachment: {
            id,
            name: command.name,
            mimeType: command.mimeType,
            bytes: Math.floor((command.base64.length * 3) / 4),
          },
          url: `data:${command.mimeType};base64,${command.base64}`,
        });
        return { attachmentId: id };
      }
      case "task.create":
        return {
          taskIds: [
            addTask({
              title: command.title,
              details: command.details,
              acceptanceCriteria: command.acceptanceCriteria,
              kind: "work",
              assignee: command.assignee,
              waitsOn: command.waitsOn,
              attachments: filesOf(command.attachmentIds),
            }),
          ],
        };
      case "task.update": {
        const { type: _type, taskId, ...fields } = command;
        updateTask(taskId, {
          ...fields,
          ...(fields.assignee?.type === "member" ? { handedOnBy: null } : {}),
        });
        return {};
      }
      case "task.delete":
      case "task.remove":
        updateTask(command.taskId, { archivedAt: now() });
        return {};
      case "task.assignToMyAi":
      case "task.handToAi":
        updateTask(command.taskId, {
          assignee:
            command.type === "task.handToAi" ? command.ai : { type: "member-ai", memberId: me },
          aiModel: command.aiModel,
          roundKind: "first",
          handedOnBy: me,
        });
        return {};
      case "task.retry": {
        const current = state.tasks.find((t) => t.id === command.taskId);
        if (current === undefined) return {};
        const round = current.round + 1;
        updateTask(command.taskId, {
          column: "todo",
          round,
          roundKind: "retry",
          progress: current.progress && {
            ...current.progress,
            round,
            stage: "offered",
            accepted: false,
            updatedAt: now(),
          },
        });
        return {};
      }
      case "job-request.answer": {
        const request = state.jobRequests?.find(
          (r) => r.jobId === command.jobId && r.requestId === command.requestId,
        );
        if (request === undefined) return {};
        emit({
          type: "job-request.upserted",
          request: {
            ...request,
            status:
              command.decision === "approve"
                ? "approved"
                : command.decision === "decline"
                  ? "declined"
                  : "answered",
            resolvedBy: me,
            reason: command.decision === "decline" ? command.reason : null,
            answers: command.decision === "answer" ? command.answers : {},
            updatedAt: now(),
          },
        });
        return {};
      }
      case "task-change.answer": {
        const proposal = state.taskChanges?.find((p) => p.id === command.proposalId);
        if (proposal === undefined) return {};
        if (command.decision === "approve") {
          updateTask(
            proposal.taskId,
            proposal.change.kind === "delete" ? { archivedAt: now() } : proposal.change.fields,
          );
        }
        emit({
          type: "task-change.upserted",
          proposal: {
            ...proposal,
            status: command.decision === "approve" ? "approved" : "declined",
            resolvedBy: me,
            declineReason: command.decision === "decline" ? (command.reason ?? null) : null,
            updatedAt: now(),
          },
        });
        return {};
      }
      case "invite.renew":
        return { inviteUrl: state.inviteUrl ?? "" };
      case "member.remove":
        emit({ type: "member.removed", memberId: command.memberId });
        return {};
      default:
        return {};
    }
  };

  return {
    kind: "fake",
    subscribeList(onValue) {
      listListeners.add(onValue);
      onValue(listValue());
      return () => listListeners.delete(onValue);
    },
    subscribeGroup(_groupId, onItem) {
      groupListeners.add(onItem);
      onItem({ type: "snapshot", snapshot: state });
      onItem({ type: "connection", state: "connected" });
      return () => groupListeners.delete(onItem);
    },
    command: (_groupId, next) => command(next),
    fileUrl: (attachmentId) => files.get(attachmentId)?.url ?? null,
    create: async () => ({ groupId: GROUP }),
    join: async () => ({ groupId: GROUP }),
    leave: async () => undefined,
    subscribePersonalAi(onValue) {
      personalListeners.add(onValue);
      onValue(personalAi);
      return () => personalListeners.delete(onValue);
    },
    updatePersonalAi: async (settings) => {
      personalAi = { ...personalAi, settings };
      for (const listener of personalListeners) listener(personalAi);
      return personalAi;
    },
    // The demo has no AI threads: settling one's own AI's request is settling it in the group.
    answerPersonalAi: async ({ jobId, requestId, decision, reason, answers }) => {
      await command({ type: "job-request.answer", jobId, requestId, decision, reason, answers });
    },
    decidePersonalAi: async (input) => {
      personalAi = {
        ...personalAi,
        requests: personalAi.requests.map((request) =>
          request.job.id === input.jobId
            ? {
                ...request,
                status: input.decision === "accept" ? "running" : "declined",
                decidedAt: now(),
              }
            : request,
        ),
      };
      for (const listener of personalListeners) listener(personalAi);
      for (const listener of listListeners) listener(listValue());
    },
  };
}
