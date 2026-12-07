import * as PlatformCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  LanGroupError,
  lanGroupJobId,
  ProviderInstanceId,
  ThreadId,
  type LanGroupAttachmentId,
  type LanGroupCommand,
  type LanGroupId,
  type LanGroupJob,
  type LanGroupMemberId,
  type LanGroupSnapshot,
  type LanGroupTaskChangeId,
  type LanGroupTaskId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { jobThreadId, LanGroupJobThreads } from "../../../lanGroup/ai/jobThreads.ts";
import { LanGroupClient } from "../../../lanGroup/ports/LanGroupClient.ts";
import { LanGroupUplink } from "../../../lanGroup/ports/LanGroupUplink.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as LanGroupHandlers from "./handlers.ts";
import { LanGroupToolkit } from "./tools.ts";

const GROUP = "group-export" as LanGroupId;
const LISI = "member-lisi" as LanGroupMemberId;
const JOB: LanGroupJob = {
  id: lanGroupJobId("task-code" as LanGroupTaskId, 0),
  groupId: GROUP,
  groupName: "导出改造小组",
  taskId: "task-code" as LanGroupTaskId,
  round: 0,
  ai: { type: "group-ai" },
  requestedBy: { memberId: "member-zhangsan" as LanGroupMemberId, name: "张三" },
  task: { title: "改导出代码", details: "", acceptanceCriteria: [], requirement: null },
  returnReason: null,
  baseBranch: null,
  offeredAt: "2026-12-04T01:00:00.000Z",
};
const JOB_THREAD = jobThreadId(JOB.id);

interface DelegateParams {
  readonly target:
    | { readonly type: "group-ai" }
    | { readonly type: "member-ai" | "member"; readonly member: string };
  readonly title: string;
  readonly acceptanceCriteria?: ReadonlyArray<string>;
  readonly afterParent: boolean;
  readonly attachmentIds?: ReadonlyArray<LanGroupAttachmentId>;
}

interface ProposeParams {
  readonly taskId: string;
  readonly change:
    | { readonly kind: "delete" }
    | {
        readonly kind: "update";
        readonly title?: string;
        readonly assignee?: DelegateParams["target"];
      };
  readonly reason: string;
}

const run = (threadId: ThreadId, options: { readonly failFirst?: boolean } = {}) => {
  const sent: Array<LanGroupCommand> = [];
  let failNext = options.failFirst === true;
  const snapshot = {
    members: [
      { id: LISI, name: "李四", ai: { status: "idle" } },
      { id: "member-xiaowang", name: "小王", ai: null },
    ],
  } as unknown as LanGroupSnapshot;
  const layerDependencies = Layer.mergeAll(
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("environment:lan"),
      requestNamespace: "provider:lan",
      thread: {
        threadId,
        providerSessionId: "provider:lan",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(["orchestration" as const]),
      issuedAt: 0,
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
    }),
    Layer.mock(LanGroupJobThreads)({
      runningJob: (id) => Effect.succeed(id === JOB_THREAD ? JOB : null),
    }),
    Layer.mock(LanGroupClient)({
      subscribe: () => Stream.make({ type: "snapshot" as const, snapshot }),
    }),
    Layer.mock(LanGroupUplink)({
      send: (_groupId, command) => {
        sent.push(command);
        if (failNext) {
          failNext = false;
          return Effect.fail(new LanGroupError({ message: "unreachable", code: "unreachable" }));
        }
        return Effect.succeed(
          command.type === "task-change.propose"
            ? { proposalId: "proposal-1" as LanGroupTaskChangeId }
            : { taskIds: ["task-new" as LanGroupTaskId] },
        );
      },
    }),
    PlatformCrypto.layer,
  );
  const layer = McpToolAccess.HandlersLayer.layer(LanGroupHandlers.layer).pipe(
    Layer.provideMerge(layerDependencies),
  );
  const call = (
    params: DelegateParams | ProposeParams,
    tool: "lan_group_delegate" | "lan_group_propose_task_change" = "lan_group_delegate",
  ) =>
    Effect.gen(function* () {
      const toolkit = yield* LanGroupToolkit;
      return yield* toolkit.handle(tool, params as never).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((parts): unknown => parts.at(-1)?.result),
      );
    }).pipe(Effect.provide(layer), Effect.orDie);
  return { sent, call };
};

it.effect("refuses to hand out work from a thread that is not working on a group task", () => {
  const { sent, call } = run(ThreadId.make("thread:someone-else"));
  return Effect.gen(function* () {
    expect(
      yield* call({ target: { type: "group-ai" }, title: "补测试", afterParent: false }),
    ).toMatchObject({ code: "invalid_request" });
    expect(sent).toEqual([]);
  });
});

const callIdOf = (command: LanGroupCommand | undefined) =>
  command !== undefined && "callId" in command ? command.callId : undefined;

it.effect("hands out a task by member name; a call tried again is one, a new call is new", () => {
  const { sent, call } = run(JOB_THREAD, { failFirst: true });
  return Effect.gen(function* () {
    const params = {
      target: { type: "member-ai" as const, member: "李四" },
      title: "补导出测试",
      acceptanceCriteria: ["三组测试都通过"],
      afterParent: true,
    };
    // The group could not be reached; the same call again goes under the same id.
    expect(yield* call(params)).toMatchObject({ code: "invalid_request" });
    expect(yield* call(params)).toEqual({ taskId: "task-new" });
    expect(sent[1]).toEqual(sent[0]);
    // Asking for the same once more, after it went through, is a separate hand-off.
    yield* call(params);
    expect(sent[0]).toMatchObject({
      type: "job.delegate",
      parentJobId: JOB.id,
      assignee: { type: "member-ai", memberId: LISI },
      title: "补导出测试",
      details: "",
      afterParent: true,
    });
    expect(sent[2]).toMatchObject({ type: "job.delegate", title: "补导出测试" });
    expect(callIdOf(sent[2])).not.toBe(callIdOf(sent[0]));
    // 小王 has no AI of their own; a file that is not the task's is not passed on.
    expect(
      yield* call({
        target: { type: "member-ai", member: "小王" },
        title: "x",
        afterParent: false,
      }),
    ).toMatchObject({ code: "invalid_request" });
    expect(
      yield* call({
        target: { type: "group-ai" },
        title: "x",
        afterParent: false,
        attachmentIds: ["file-elsewhere" as LanGroupAttachmentId],
      }),
    ).toMatchObject({ code: "invalid_request" });
    expect(sent).toHaveLength(3);
  });
});

it.effect(
  "proposes a task change only from a thread working on a group task, each call its own",
  () => {
    const propose = (threadId: ThreadId, params: ProposeParams) =>
      run(threadId).call(params, "lan_group_propose_task_change");
    const params: ProposeParams = {
      taskId: "task-tests",
      change: {
        kind: "update",
        title: "补导入测试",
        assignee: { type: "member-ai", member: "李四" },
      },
      reason: "导入也要测",
    };
    return Effect.gen(function* () {
      const elsewhere = run(ThreadId.make("thread:someone-else"));
      expect(yield* elsewhere.call(params, "lan_group_propose_task_change")).toMatchObject({
        code: "invalid_request",
      });
      expect(elsewhere.sent).toEqual([]);

      const { sent, call } = run(JOB_THREAD);
      expect(yield* call(params, "lan_group_propose_task_change")).toEqual({
        proposalId: "proposal-1",
      });
      yield* call(params, "lan_group_propose_task_change");
      expect(sent[0]).toMatchObject({
        type: "task-change.propose",
        parentJobId: JOB.id,
        taskId: "task-tests",
        change: {
          kind: "update",
          fields: { title: "补导入测试", assignee: { type: "member-ai", memberId: LISI } },
        },
        reason: "导入也要测",
      });
      // Proposing the same again, say after the first was declined, is a new proposal.
      expect(sent[1]).toMatchObject({ type: "task-change.propose", reason: "导入也要测" });
      expect(callIdOf(sent[1])).not.toBe(callIdOf(sent[0]));
      expect(
        yield* propose(JOB_THREAD, {
          taskId: "task-tests",
          change: { kind: "delete" },
          reason: "重复了",
        }),
      ).toEqual({ proposalId: "proposal-1" });
    });
  },
);
