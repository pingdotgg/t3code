import type {
  LanGroupCommand,
  LanGroupEvent,
  LanGroupId,
  LanGroupJobRequest,
  LanGroupMemberId,
  LanGroupPersonalAiAnswerInput,
  LanGroupPersonalAiState,
  LanGroupSnapshot,
  LanGroupStreamItem,
  LanGroupTask,
  LanGroupTaskId,
} from "@t3tools/contracts";
import { lanGroupJobId } from "@t3tools/contracts";

import type { LanGroupClient } from "../client/LanGroupClient";

export const GROUP = "group-export" as LanGroupId;
export const ZHANGSAN = "member-zhangsan" as LanGroupMemberId;
export const LISI = "member-lisi" as LanGroupMemberId;
export const XIAOWANG = "member-xiaowang" as LanGroupMemberId;
const AT = "2026-12-04T01:00:00.000Z";

export const groupTask = (fields: Partial<LanGroupTask> = {}): LanGroupTask => ({
  id: "task-tests" as LanGroupTaskId,
  groupId: GROUP,
  requirement: "导出支持 Excel",
  draftId: null,
  // oxlint-disable-next-line t3code/no-untranslated-copy -- test fixture data
  title: "补导出测试",
  details: "空数据、中文表头、金额格式",
  acceptanceCriteria: ["三组测试都通过"],
  kind: "work",
  assignee: { type: "member-ai", memberId: LISI },
  waitsOn: [],
  reviews: [],
  column: "doing",
  requestedBy: ZHANGSAN,
  round: 0,
  returnReason: null,
  progress: null,
  sourceMessageId: null,
  createdAt: AT,
  updatedAt: AT,
  completedAt: null,
  ...fields,
});

export const jobRequest = (fields: Partial<LanGroupJobRequest> = {}): LanGroupJobRequest => ({
  jobId: lanGroupJobId("task-tests" as LanGroupTaskId, 0),
  taskId: "task-tests" as LanGroupTaskId,
  requestId: "r-cmd",
  kind: "approval",
  // oxlint-disable-next-line t3code/no-untranslated-copy -- test fixture data
  title: "pnpm test --filter export",
  // oxlint-disable-next-line t3code/no-untranslated-copy -- test fixture data
  detail: "Run the export tests before pushing",
  questions: [],
  deciders: [LISI, ZHANGSAN],
  status: "pending",
  resolvedBy: null,
  reason: null,
  answers: {},
  createdAt: AT,
  updatedAt: AT,
  ...fields,
});

export const groupSnapshot = (fields: Partial<LanGroupSnapshot> = {}): LanGroupSnapshot => ({
  group: {
    id: GROUP,
    name: "导出改造小组",
    ownerMemberId: ZHANGSAN,
    createdAt: AT,
    groupAi: { projectLabel: null, directCommanders: [] },
  },
  me: ZHANGSAN,
  members: [
    {
      id: ZHANGSAN,
      name: "张三",
      role: "owner",
      client: "desktop",
      online: true,
      joinedAt: AT,
      ai: null,
    },
    {
      id: LISI,
      name: "李四",
      role: "member",
      client: "desktop",
      online: true,
      joinedAt: AT,
      ai: { status: "working" },
    },
    {
      id: XIAOWANG,
      name: "小王",
      role: "member",
      client: "desktop",
      online: true,
      joinedAt: AT,
      ai: null,
    },
  ],
  messages: [],
  tasks: [groupTask()],
  drafts: [],
  jobRequests: [jobRequest()],
  lastSeq: 1,
  readSeq: 1,
  inviteUrl: null,
  ...fields,
});

/** A client with one group whose snapshot the test sets, recording the commands sent. */
export function testLanGroupClient(
  snapshot: LanGroupSnapshot,
  personalAi: LanGroupPersonalAiState | null = null,
) {
  const commands: Array<LanGroupCommand> = [];
  /** What I answered for my own AI, on my machine. */
  const answered: Array<LanGroupPersonalAiAnswerInput> = [];
  const listeners = new Set<(item: LanGroupStreamItem) => void>();
  let seq = snapshot.lastSeq;
  const client: LanGroupClient = {
    kind: "fake",
    subscribeList: () => () => undefined,
    subscribeGroup: (_groupId, onItem) => {
      listeners.add(onItem);
      onItem({ type: "connection", state: "connected" });
      onItem({ type: "snapshot", snapshot });
      return () => listeners.delete(onItem);
    },
    command: async (_groupId, command) => {
      commands.push(command);
      return {};
    },
    create: async () => ({ groupId: GROUP }),
    join: async () => ({ groupId: GROUP }),
    leave: async () => undefined,
    subscribePersonalAi: (onValue) => {
      if (personalAi !== null) onValue(personalAi);
      return () => undefined;
    },
    updatePersonalAi: async () => personalAi!,
    decidePersonalAi: async () => undefined,
    answerPersonalAi: async (input) => {
      answered.push(input);
    },
  };
  /** The host publishes a change. */
  const emit = (event: LanGroupEvent) => {
    seq += 1;
    for (const listener of listeners) listener({ type: "event", envelope: { seq, event } });
  };
  /** The host publishes a request as it now stands. */
  const upsert = (request: LanGroupJobRequest) => emit({ type: "job-request.upserted", request });
  return { client, commands, answered, upsert, emit };
}
