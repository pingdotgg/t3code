import * as PlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import {
  type LanGroupCommand,
  type LanGroupId,
  type LanGroupMemberId,
  type LanGroupPersonalAiState,
  LanGroupRequestId,
  type LanGroupSnapshot,
  type LanGroupStreamItem,
  type LanGroupTask,
  type LanGroupTaskId,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ThreadFolders from "../threadFolders/ThreadFolderService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { LanGroupPort, LanGroupPortOptions } from "./host/GroupPort.ts";
import { LanGroupHostStore } from "./host/HostStore.ts";
import * as LanGroup from "./layer.ts";
import { LanGroupPersonalAi } from "./ports/LanGroupAi.ts";
import { LanGroupBus } from "./ports/LanGroupBus.ts";
import { LanGroupClient } from "./ports/LanGroupClient.ts";

/**
 * Two T3 servers in one process, 张三 hosting and 李四 joined over the real TLS group port, each
 * with the host, board and AI lines as ./layer.ts assembles them and a database of its own. Only
 * what lies outside the feature is fake: the model, threads and their events, projects.
 */

const GROUP_NAME = "导出改造小组";
const REQUIREMENT = "导出支持 Excel";
const RETURN_REASON = "金额要保留两位小数";

/** What the model answers when 张三 asks the group AI to split the work. */
const MODEL_ANSWER = JSON.stringify({
  reply: "拆好了：群 AI 改代码，李四的 AI 补测试，李四验收。请群主确认。",
  draft: {
    title: REQUIREMENT,
    tasks: [
      {
        ref: "code",
        title: "改导出代码",
        details: "导出按钮多一个 Excel 选项",
        acceptanceCriteria: ["能导出 .xlsx"],
        kind: "work",
        assignee: "group-ai",
        waitsOn: [],
        reviews: [],
      },
      {
        ref: "tests",
        title: "补导出测试",
        details: "空数据、中文表头、金额格式",
        acceptanceCriteria: ["三组测试都通过"],
        kind: "work",
        assignee: "member-ai:李四",
        waitsOn: ["code"],
        reviews: [],
      },
      {
        ref: "check",
        title: "验收导出",
        details: "",
        acceptanceCriteria: [],
        kind: "review",
        assignee: "member:李四",
        waitsOn: ["tests"],
        reviews: ["tests"],
      },
    ],
  },
});

interface FakeRun {
  readonly id: string;
  readonly ordinal: number;
  status: string;
  readonly userMessageId: string;
}

interface FakeShell {
  readonly id: string;
  readonly projectId: string;
  readonly branch: string;
  linkedPullRequest: { readonly url: string } | null;
  pullRequests: ReadonlyArray<unknown>;
  readonly deletedAt: null;
  readonly archivedAt: null;
}

/** One machine's world outside the feature: its project, its threads and their events. */
const makeMachine = Effect.fn("test.makeMachine")(function* (input: {
  readonly name: string;
  readonly projectId: ProjectId;
  readonly projectTitle: string;
  /** The branch the AI's thread works on. */
  readonly branch: string;
}) {
  return {
    ...input,
    launches: [] as Array<ThreadLaunch.ThreadLaunchInput>,
    followUps: [] as Array<ThreadManagement.ThreadManagementSendInput>,
    threadsByCommand: new Map<string, string>(),
    shells: new Map<string, FakeShell>(),
    runs: new Map<string, Array<FakeRun>>(),
    replies: new Map<string, string>(),
    prompts: [] as Array<string>,
    domainEvents: yield* PubSub.unbounded<OrchestrationV2DomainEvent>(),
  };
});
type Machine = Effect.Success<ReturnType<typeof makeMachine>>;

const layerOutside = (machine: Machine) => {
  const project = {
    id: machine.projectId,
    title: machine.projectTitle,
    workspaceRoot: `C:/work/${machine.name}/export`,
  };
  const projectOf = (projectId: ProjectId) =>
    Effect.succeed(projectId === machine.projectId ? Option.some(project as never) : Option.none());
  return Layer.mergeAll(
    Layer.mock(TextGeneration.TextGeneration)({
      generateTranscriptionPostProcessing: (input) =>
        Effect.sync(() => {
          machine.prompts.push(input.prompt);
          return { transcription: MODEL_ANSWER };
        }),
    }),
    ServerSettings.ServerSettingsService.layerTest({
      defaultModelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
    Layer.mock(GitVcsDriver.GitVcsDriver)({
      resolvePrimaryRemoteName: () => Effect.succeed("origin"),
      resolveDefaultBranchName: () => Effect.succeed("main"),
    }),
    Layer.mock(ProjectStore.ProjectStoreV2)({ get: projectOf }),
    Layer.mock(ProjectService.ProjectService)({ getById: projectOf }),
    Layer.mock(ThreadLaunch.ThreadLaunchService)({
      // Like the launch receipt: the same command finds the thread it already made.
      launch: (input) =>
        Effect.sync(() => {
          machine.launches.push(input);
          const existing = machine.threadsByCommand.get(input.commandId);
          if (existing !== undefined) {
            return { threadId: ThreadId.make(existing), resumed: true } as never;
          }
          const threadId = `${machine.name}-thread-${machine.threadsByCommand.size + 1}`;
          machine.threadsByCommand.set(input.commandId, threadId);
          machine.shells.set(threadId, {
            id: threadId,
            projectId: input.projectId,
            branch: machine.branch,
            linkedPullRequest: null,
            pullRequests: [],
            deletedAt: null,
            archivedAt: null,
          });
          machine.runs.set(threadId, [
            {
              id: `${threadId}-run-1`,
              ordinal: 1,
              status: "running",
              userMessageId: input.initialMessage?.messageId ?? "",
            },
          ]);
          return { threadId: ThreadId.make(threadId), resumed: false } as never;
        }),
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: (threadId) =>
        Effect.sync(() => (machine.shells.get(threadId) ?? null) as never),
      getThreadRecords: (threadId, _fields, filter) =>
        Effect.sync(() => {
          const runs = machine.runs.get(threadId) ?? [];
          const messages = runs.flatMap((run) => {
            const reply = machine.replies.get(run.id);
            const wanted =
              filter?.messageRunIds === undefined ||
              filter.messageRunIds.some((runId) => runId === run.id);
            return reply === undefined || !wanted
              ? []
              : [
                  {
                    id: `${run.id}-reply`,
                    runId: run.id,
                    role: "assistant",
                    text: reply,
                    createdAt: DateTime.nowUnsafe(),
                  },
                ];
          });
          return {
            thread: machine.shells.get(threadId),
            runs,
            messages,
            runtimeRequests: [],
            turnItems: [],
          } as never;
        }),
      sendToThread: (input) =>
        Effect.sync(() => {
          machine.followUps.push(input);
          const runs = machine.runs.get(input.threadId) ?? [];
          const run: FakeRun = {
            id: `${input.threadId}-run-${runs.length + 1}`,
            ordinal: runs.length + 1,
            status: "running",
            userMessageId: input.messageId,
          };
          machine.runs.set(input.threadId, [...runs, run]);
          return { run } as never;
        }),
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({
      streamDomainEvents: Stream.fromPubSub(machine.domainEvents),
    }),
    Layer.mock(ThreadFolders.ThreadFolderService)({
      list: () => Effect.succeed({ folders: [] }),
      mutate: () => Effect.succeed({ folders: [] }),
    }),
  );
};

/** One T3 server's LAN group services as ./layer.ts assembles them, with its own database. */
const layerNode = (machine: Machine, database: string) =>
  LanGroup.layer.pipe(
    Layer.provide(Layer.succeed(LanGroupPortOptions, { port: 0, advertiseHost: "127.0.0.1" })),
    Layer.provide(layerOutside(machine)),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: database })),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: `t3-lan-e2e-${machine.name}-` }),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, PlatformCrypto.layer)),
    Layer.fresh,
  );

const buildNode = Effect.fn("test.buildNode")(function* (machine: Machine, database = ":memory:") {
  const context = yield* Layer.build(layerNode(machine, database));
  return {
    client: Context.get(context, LanGroupClient),
    bus: Context.get(context, LanGroupBus),
    personalAi: Context.get(context, LanGroupPersonalAi),
    port: Context.get(context, LanGroupPort),
    store: Context.get(context, LanGroupHostStore),
  };
});
type Node = Effect.Success<ReturnType<typeof buildNode>>;

let requestCounter = 0;
const send = (node: Node, groupId: LanGroupId, command: LanGroupCommand) =>
  node.client.command({
    groupId,
    requestId: LanGroupRequestId.make(`e2e-${(requestCounter += 1)}`),
    command,
  });

let eventCounter = 0;
/** A domain event of one of the machine's threads, as the orchestrator streams it. */
const threadEvent = (machine: Machine, type: string, threadId: string) =>
  PubSub.publish(machine.domainEvents, {
    type,
    threadId,
    payload: {},
    id: `event-${(eventCounter += 1)}`,
    occurredAt: DateTime.nowUnsafe(),
  } as unknown as OrchestrationV2DomainEvent);

/** The AI in the thread opens a pull request, and its checks report. */
const openPullRequest = (
  machine: Machine,
  threadId: string,
  pr: { readonly number: number; readonly title: string; readonly checks: string },
) =>
  Effect.suspend(() => {
    const shell = machine.shells.get(threadId)!;
    const url = `https://github.com/acme/export/pull/${pr.number}`;
    shell.linkedPullRequest = { url };
    shell.pullRequests = [
      {
        host: "github.com",
        repository: "acme/export",
        number: pr.number,
        url,
        source: "agent",
        linkedAt: DateTime.formatIso(DateTime.nowUnsafe()),
        snapshot: { state: "open", title: pr.title, checksState: pr.checks },
        stack: null,
      },
    ];
    return threadEvent(machine, "thread.pull-request-link-updated", threadId);
  });

/** The thread's newest run ends with this reply. */
const finishRun = (machine: Machine, threadId: string, reply: string) =>
  Effect.suspend(() => {
    const run = machine.runs.get(threadId)!.at(-1)!;
    run.status = "completed";
    machine.replies.set(run.id, reply);
    return threadEvent(machine, "run.updated", threadId);
  });

const collect = Effect.fn("test.collect")(function* <A, E>(stream: Stream.Stream<A, E>) {
  const queue = yield* Queue.unbounded<A>();
  yield* stream.pipe(
    Stream.runForEach((item) => Queue.offer(queue, item)),
    Effect.forkScoped,
  );
  return queue;
});

const TIMEOUT = Duration.seconds(20);

const within =
  (label: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration: TIMEOUT,
        orElse: () => Effect.die(new Error(`timed out waiting for ${label}`)),
      }),
    );

const waitFor = <A>(queue: Queue.Queue<A>, label: string, predicate: (item: A) => boolean) =>
  Effect.gen(function* () {
    while (true) {
      const item = yield* Queue.take(queue);
      if (predicate(item)) return item;
    }
  }).pipe(within(label));

/** The first value of `stream` that `select` finds something in. */
const firstFound = <T, A, E>(
  stream: Stream.Stream<T, E>,
  label: string,
  select: (value: T) => A | undefined,
) =>
  stream.pipe(
    Stream.map(select),
    Stream.filter((found): found is A => found !== undefined),
    Stream.runHead,
    Effect.map((head) => Option.getOrThrow(head)),
    within(label),
  );

type SnapshotItem = Extract<LanGroupStreamItem, { readonly type: "snapshot" }>;

/** What the person at this machine sees of the group right now. */
const viewOf = (node: Node, groupId: LanGroupId) =>
  node.client.subscribe({ groupId }).pipe(
    Stream.filter((item): item is SnapshotItem => item.type === "snapshot"),
    Stream.runHead,
    Effect.map((head) => Option.getOrThrow(head).snapshot),
  );

/** What this machine shows of the group each time it changes, until `select` finds something. */
const untilView = <A>(
  node: Node,
  groupId: LanGroupId,
  label: string,
  select: (view: LanGroupSnapshot) => A | undefined,
) =>
  firstFound(
    node.client.subscribe({ groupId }).pipe(Stream.mapEffect(() => viewOf(node, groupId))),
    label,
    select,
  );

const taskIn = (view: LanGroupSnapshot, taskId: LanGroupTaskId) => {
  const task = view.tasks.find((entry) => entry.id === taskId);
  assert(task !== undefined, `task ${taskId} is on the board`);
  return task;
};

/** The task as the machine shows it, once it satisfies `predicate`. */
const untilTask = (
  node: Node,
  groupId: LanGroupId,
  taskId: LanGroupTaskId,
  label: string,
  predicate: (task: LanGroupTask) => boolean,
) =>
  untilView(node, groupId, label, (view) => {
    const task = taskIn(view, taskId);
    return predicate(task) ? task : undefined;
  });

/** 李四's personal AI page, each time it changes, until `select` finds something. */
const untilPersonal = <A>(
  node: Node,
  label: string,
  select: (state: LanGroupPersonalAiState) => A | undefined,
) => firstFound(node.personalAi.subscribe(), label, select);

const progressCards = (view: LanGroupSnapshot) =>
  view.messages.flatMap((message) =>
    message.card?.type === "task-progress" ? [[message.author, message.card.taskId]] : [],
  );

const memberJoined = (groupId: LanGroupId, node: Node) =>
  viewOf(node, groupId).pipe(Effect.map((view) => view.me));

const zhangsanOnList = (groupId: LanGroupId, owner: LanGroupMemberId) => ({
  groupId,
  memberId: owner,
  name: "张三",
  groupName: GROUP_NAME,
});

it.live("张三 and 李四 split, build, return and pass Excel export on two machines", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const zhang = yield* makeMachine({
        name: "zhangsan",
        projectId: ProjectId.make("project-export-zhangsan"),
        projectTitle: "数据导出服务",
        branch: "t3code/export-excel",
      });
      const li = yield* makeMachine({
        name: "lisi",
        projectId: ProjectId.make("project-export-lisi"),
        projectTitle: "数据导出服务（李四）",
        branch: "t3code/export-tests",
      });
      const host = yield* buildNode(zhang);
      const member = yield* buildNode(li);

      // 1. 张三 creates the group; 李四 joins with the invite link, pinned to its certificate.
      const { groupId } = yield* host.client.create({ name: GROUP_NAME, ownerName: "张三" });
      const invite = yield* host.port.inviteUrl(groupId);
      assert(invite !== null);
      expect((yield* member.client.join({ inviteUrl: invite, name: "李四" })).groupId).toBe(
        groupId,
      );
      const memberItems = yield* collect(member.client.subscribe({ groupId }));
      yield* waitFor(
        memberItems,
        "李四's link to connect",
        (item) => item.type === "connection" && item.state === "connected",
      );
      const owner = yield* host.bus.ownerMemberId(groupId);
      const lisi = yield* memberJoined(groupId, member);
      const hostSees = yield* untilView(host, groupId, "李四 online on 张三's screen", (view) =>
        view.members.some((m) => m.id === lisi && m.online) ? view : undefined,
      );
      expect(hostSees.members.map((m) => [m.name, m.role, m.ai])).toEqual([
        ["张三", "owner", null],
        ["李四", "member", { status: "idle" }],
      ]);
      const memberSees = yield* viewOf(member, groupId);
      expect(memberSees.group.name).toBe(GROUP_NAME);
      expect(memberSees.members.map((m) => [m.id, m.name])).toEqual([
        [owner, "张三"],
        [lisi, "李四"],
      ]);

      // 2. 李四 offers his AI in his project, taking 张三's requests without asking; the group AI
      // works in 张三's project.
      yield* member.personalAi.update({
        enabled: true,
        projectId: li.projectId,
        autoAcceptFrom: [zhangsanOnList(groupId, owner)],
      });
      yield* send(host, groupId, { type: "group.update", groupAiProjectId: zhang.projectId });

      // 3. 张三 asks the group AI to split the work: a draft card, and nothing starts.
      const asked = yield* send(host, groupId, {
        type: "message.send",
        text: `@群AI 把${REQUIREMENT}拆成任务`,
        mentions: [{ type: "group-ai" }],
        replyTo: null,
      });
      const drafted = yield* untilView(host, groupId, "the draft card", (view) =>
        view.messages.some((message) => message.card?.type === "task-draft") ? view : undefined,
      );
      const draft = drafted.drafts[0]!;
      expect(draft).toMatchObject({
        title: REQUIREMENT,
        status: "pending",
        requestedBy: owner,
        sourceMessageId: asked.messageId,
      });
      expect(
        draft.tasks.map((task) => [task.ref, task.kind, task.assignee, task.waitsOn, task.reviews]),
      ).toEqual([
        ["code", "work", { type: "group-ai" }, [], []],
        ["tests", "work", { type: "member-ai", memberId: lisi }, ["code"], []],
        ["check", "review", { type: "member", memberId: lisi }, ["tests"], ["tests"]],
      ]);
      expect(drafted.messages.find((message) => message.card?.type === "task-draft")).toMatchObject(
        {
          author: { type: "group-ai" },
          replyTo: asked.messageId,
          card: { type: "task-draft", draftId: draft.id },
        },
      );
      expect(zhang.prompts).toHaveLength(1);
      expect(zhang.prompts[0]).toContain(`李四 (id: ${lisi}, has their own AI)`);
      yield* untilView(member, groupId, "the draft card on 李四's screen", (view) =>
        view.messages.some(
          (message) => message.card?.type === "task-draft" && message.card.draftId === draft.id,
        )
          ? true
          : undefined,
      );
      expect(drafted.tasks).toEqual([]);
      expect([zhang.launches.length, li.launches.length]).toEqual([0, 0]);

      // 4. 张三 confirms; the group AI starts on his machine, the owner being always allowed.
      yield* send(host, groupId, { type: "draft.confirm", draftId: draft.id });
      const board = yield* viewOf(host, groupId);
      const byTitle = (title: string) => {
        const task = board.tasks.find((entry) => entry.title === title);
        assert(task !== undefined, title);
        return task;
      };
      const code = byTitle("改导出代码");
      const tests = byTitle("补导出测试");
      const check = byTitle("验收导出");
      expect([tests.waitsOn, check.waitsOn, check.reviews]).toEqual([
        [code.id],
        [tests.id],
        [tests.id],
      ]);
      expect([tests.column, check.column]).toEqual(["todo", "todo"]);

      // The thread reports it started only once it was launched.
      yield* untilTask(host, groupId, code.id, "the code task started", (task) => {
        return task.column === "doing" && task.progress?.stage === "started";
      });
      const codeCommand = `command:lan-group-job:${code.id}#0`;
      expect(zhang.launches).toHaveLength(1);
      expect(zhang.launches[0]).toMatchObject({
        commandId: codeCommand,
        projectId: zhang.projectId,
        title: "改导出代码",
        workspaceStrategy: { type: "worktree", baseRef: "main", startFromOrigin: true },
      });
      expect(zhang.launches[0]?.initialMessage?.text).toContain("能导出 .xlsx");
      expect(progressCards(yield* viewOf(host, groupId))).toEqual([
        [{ type: "group-ai" }, code.id],
      ]);
      const codeThread = zhang.threadsByCommand.get(codeCommand)!;

      yield* openPullRequest(zhang, codeThread, {
        number: 41,
        title: REQUIREMENT,
        checks: "passing",
      });
      const opened = yield* untilTask(
        host,
        groupId,
        code.id,
        "the group AI's pull request",
        (task) => task.progress?.stage === "pr-opened",
      );
      expect(opened.progress).toMatchObject({
        round: 0,
        prUrl: "https://github.com/acme/export/pull/41",
        prTitle: REQUIREMENT,
        checks: "passing",
        branch: "t3code/export-excel",
      });

      yield* finishRun(zhang, codeThread, "导出已支持 Excel。");
      // No review covers the code task, so it is done, and the test task is let go.
      const codeDone = yield* untilTask(
        host,
        groupId,
        code.id,
        "the code task done",
        (task) => task.column === "done",
      );
      expect(codeDone.progress).toMatchObject({
        stage: "awaiting-review",
        summary: "导出已支持 Excel。",
        checks: "passing",
      });

      // 5. 李四's AI gets the job over the TLS link, takes it (张三 asked), and starts once from
      // the group AI's branch.
      yield* untilTask(
        host,
        groupId,
        tests.id,
        "the test task started",
        (task) => task.column === "doing",
      );
      const testsCommand = `command:lan-group-job:${tests.id}#0`;
      expect(li.launches).toHaveLength(1);
      expect(li.launches[0]).toMatchObject({
        commandId: testsCommand,
        projectId: li.projectId,
        title: "补导出测试",
        workspaceStrategy: {
          type: "worktree",
          baseRef: "t3code/export-excel",
          startFromOrigin: true,
        },
      });
      const testsThread = li.threadsByCommand.get(testsCommand)!;
      const firstRound = yield* untilPersonal(member, "the job on 李四's AI page", (state) =>
        state.requests.length > 0 ? state.requests : undefined,
      );
      expect(firstRound).toHaveLength(1);
      expect(firstRound[0]).toMatchObject({
        status: "running",
        threadId: testsThread,
        job: { taskId: tests.id, round: 0, requestedBy: { memberId: owner, name: "张三" } },
      });
      assert(firstRound[0]?.decidedAt !== null);
      yield* untilView(host, groupId, "李四's AI shown working", (view) =>
        view.members.find((m) => m.id === lisi)?.ai?.status === "working" ? true : undefined,
      );

      // The same offer arriving again starts nothing.
      const repeated = yield* host.bus.publish(
        groupId,
        { type: "job.offered", job: firstRound[0]!.job },
        { to: lisi },
      );
      yield* waitFor(
        memberItems,
        "the repeated offer on 李四's machine",
        (item) => item.type === "event" && item.envelope.seq === repeated,
      );
      const afterRepeat = yield* untilPersonal(member, "李四's AI page", (state) => state);
      expect(afterRepeat.requests).toHaveLength(1);
      expect(li.launches).toHaveLength(1);

      yield* finishRun(li, testsThread, "三组测试都加好了。");
      const inReview = yield* untilTask(
        host,
        groupId,
        tests.id,
        "the test task in review",
        (task) => task.column === "review",
      );
      expect(inReview.progress).toMatchObject({
        round: 0,
        stage: "awaiting-review",
        summary: "三组测试都加好了。",
        branch: "t3code/export-tests",
      });
      expect(taskIn(yield* viewOf(host, groupId), check.id).column).toBe("review");
      yield* untilTask(
        member,
        groupId,
        check.id,
        "the review ready on 李四's screen",
        (task) => task.column === "review",
      );

      // 6. 李四 returns it: round 1 goes back to his AI as a follow-up in the same thread, asked
      // for by 李四 himself.
      yield* send(member, groupId, {
        type: "review.return",
        taskId: check.id,
        reason: RETURN_REASON,
      });
      const sentBack = yield* waitFor(
        memberItems,
        "the returned test task",
        (item) =>
          item.type === "event" &&
          item.envelope.event.type === "task.upserted" &&
          item.envelope.event.task.id === tests.id &&
          item.envelope.event.task.round === 1,
      );
      assert(sentBack.type === "event" && sentBack.envelope.event.type === "task.upserted");
      expect(sentBack.envelope.event.task).toMatchObject({
        column: "todo",
        round: 1,
        returnReason: RETURN_REASON,
      });

      const secondRound = yield* untilPersonal(
        member,
        "round 1 running on 李四's machine",
        (state) =>
          state.requests.find((entry) => entry.job.round === 1 && entry.status === "running"),
      );
      expect(secondRound).toMatchObject({
        threadId: testsThread,
        job: {
          taskId: tests.id,
          returnReason: RETURN_REASON,
          requestedBy: { memberId: lisi, name: "李四" },
        },
      });
      expect(li.followUps).toHaveLength(1);
      expect(li.followUps[0]).toMatchObject({
        threadId: testsThread,
        commandId: `command:lan-group-job:${tests.id}#1`,
      });
      expect(li.followUps[0]?.text).toContain(RETURN_REASON);
      expect(li.launches).toHaveLength(1);
      yield* untilTask(
        host,
        groupId,
        tests.id,
        "round 1 started",
        (task) => task.round === 1 && task.column === "doing",
      );

      yield* finishRun(li, testsThread, "金额改成保留两位小数了。");
      const reviewedAgain = yield* untilTask(
        host,
        groupId,
        tests.id,
        "round 1 in review",
        (task) => task.column === "review",
      );
      expect(reviewedAgain.progress).toMatchObject({
        round: 1,
        stage: "awaiting-review",
        summary: "金额改成保留两位小数了。",
      });
      expect(taskIn(yield* viewOf(host, groupId), check.id).column).toBe("review");

      // 7. 李四 passes it: everything is done, and each AI task kept its one progress card.
      yield* send(member, groupId, { type: "review.pass", taskId: check.id });
      const finished = yield* viewOf(host, groupId);
      expect(finished.tasks.map((task) => [task.title, task.column])).toEqual([
        ["改导出代码", "done"],
        ["补导出测试", "done"],
        ["验收导出", "done"],
      ]);
      expect(progressCards(finished)).toEqual([
        [{ type: "group-ai" }, code.id],
        [{ type: "member-ai", memberId: lisi }, tests.id],
      ]);
      expect([zhang.launches.length, li.launches.length, li.followUps.length]).toEqual([1, 1, 1]);
      // No AI message woke the group AI again.
      expect(zhang.prompts).toHaveLength(1);
      const lisiSees = yield* untilView(
        member,
        groupId,
        "everything done on 李四's screen",
        (view) => (view.tasks.every((task) => task.column === "done") ? view : undefined),
      );
      expect(progressCards(lisiSees)).toEqual(progressCards(finished));
    }),
  ),
);

it.live("李四's machine, off when his AI got a job, gets the offer again on reconnecting", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const database = path.join(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-lan-e2e-" }),
        "lisi.sqlite",
      );
      const zhang = yield* makeMachine({
        name: "zhangsan",
        projectId: ProjectId.make("project-export-zhangsan"),
        projectTitle: "数据导出服务",
        branch: "t3code/export-excel",
      });
      const li = yield* makeMachine({
        name: "lisi",
        projectId: ProjectId.make("project-export-lisi"),
        projectTitle: "数据导出服务（李四）",
        branch: "t3code/export-tests",
      });
      const host = yield* buildNode(zhang);
      const { groupId } = yield* host.client.create({ name: GROUP_NAME, ownerName: "张三" });
      const owner = yield* host.bus.ownerMemberId(groupId);
      const invite = yield* host.port.inviteUrl(groupId);
      assert(invite !== null);

      const firstBoot = yield* Scope.make();
      const before = yield* buildNode(li, database).pipe(Scope.provide(firstBoot));
      yield* before.client.join({ inviteUrl: invite, name: "李四" });
      yield* before.personalAi.update({
        enabled: true,
        projectId: li.projectId,
        autoAcceptFrom: [zhangsanOnList(groupId, owner)],
      });
      const lisi = yield* memberJoined(groupId, before);
      // 李四's machine goes to sleep.
      yield* Scope.close(firstBoot, Exit.void);

      const hostEvents = yield* collect(Stream.fromPubSub(host.store.hub));
      yield* send(host, groupId, {
        type: "message.send",
        text: "@李四的 AI 补导出测试",
        mentions: [{ type: "member-ai", memberId: lisi }],
        replyTo: null,
      });
      yield* waitFor(
        hostEvents,
        "the job offered to 李四's AI",
        (item) => item.event.type === "job.offered" && item.to === lisi,
      );
      const task = (yield* viewOf(host, groupId)).tasks[0]!;
      expect(task).toMatchObject({
        title: "补导出测试",
        assignee: { type: "member-ai", memberId: lisi },
        requestedBy: owner,
        column: "todo",
      });
      expect(li.launches).toHaveLength(0);

      // It wakes: its first view is a fresh snapshot, which carries no job offers, so only the
      // host's resend on its new event connection brings the job.
      const after = yield* buildNode(li, database);
      yield* untilTask(
        host,
        groupId,
        task.id,
        "the task started after reconnecting",
        (entry) => entry.column === "doing",
      );
      expect(li.launches.map((launch) => launch.commandId)).toEqual([
        `command:lan-group-job:${task.id}#0`,
      ]);
      const state = yield* untilPersonal(after, "李四's AI page", (current) => current);
      expect(state.requests.map((request) => [request.job.taskId, request.status])).toEqual([
        [task.id, "running"],
      ]);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
