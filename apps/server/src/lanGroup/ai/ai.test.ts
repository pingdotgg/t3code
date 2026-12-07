import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  LanGroupError,
  lanGroupJobId,
  ProjectId,
  ThreadId,
  type LanGroupCommand,
  type LanGroupDraft,
  type LanGroupDraftId,
  type LanGroupEvent,
  type LanGroupId,
  type LanGroupInfo,
  type LanGroupJob,
  type LanGroupJobReport,
  type LanGroupMember,
  type LanGroupMemberId,
  type LanGroupMessage,
  type LanGroupMessageId,
  type LanGroupTask,
  type LanGroupTaskId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import type * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import { LanGroupJobs } from "../ports/LanGroupAi.ts";
import { LanGroupBoard } from "../ports/LanGroupBoard.ts";
import { LanGroupBus } from "../ports/LanGroupBus.ts";
import { LanGroupUplink } from "../ports/LanGroupUplink.ts";
import * as Background from "./background.ts";
import { makeChat } from "./chat.ts";
import { makeExecutor } from "./executor.ts";
import { makeOffers } from "./offers.ts";
import { LanGroupAiThreadDefaults } from "./threadDefaults.ts";

const GROUP = "group-export" as LanGroupId;
const OWNER = "member-zhangsan" as LanGroupMemberId;
const LISI = "member-lisi" as LanGroupMemberId;
const XIAOWANG = "member-xiaowang" as LanGroupMemberId;
const PROJECT = ProjectId.make("project-export");
const AT = "2026-12-04T01:00:00.000Z";

const member = (id: LanGroupMemberId, name: string, ai: boolean): LanGroupMember => ({
  id,
  name,
  role: id === OWNER ? "owner" : "member",
  client: "desktop",
  online: true,
  joinedAt: AT,
  ai: ai ? { status: "idle" } : null,
});

const task = (
  id: string,
  fields: Partial<LanGroupTask> & Pick<LanGroupTask, "assignee">,
): LanGroupTask => ({
  id: id as LanGroupTaskId,
  groupId: GROUP,
  requirement: "Excel export",
  draftId: null,
  title: `Task ${id}`,
  details: "",
  acceptanceCriteria: [],
  kind: "work",
  waitsOn: [],
  reviews: [],
  column: "todo",
  requestedBy: OWNER,
  round: 0,
  returnReason: null,
  progress: null,
  sourceMessageId: null,
  createdAt: AT,
  updatedAt: AT,
  completedAt: null,
  ...fields,
});

const jobFor = (fields: Partial<LanGroupJob> = {}): LanGroupJob => ({
  id: lanGroupJobId("task-tests" as LanGroupTaskId, fields.round ?? 0),
  groupId: GROUP,
  groupName: "导出改造小组",
  taskId: "task-tests" as LanGroupTaskId,
  round: 0,
  ai: { type: "member-ai", memberId: LISI },
  requestedBy: { memberId: OWNER, name: "张三" },
  task: {
    title: "补导出测试",
    details: "空数据、中文表头、金额格式",
    acceptanceCriteria: ["三组测试都通过"],
    requirement: "导出支持 Excel",
  },
  returnReason: null,
  baseBranch: "lan/export-excel",
  offeredAt: AT,
  ...fields,
});

const message = (
  author: LanGroupMessage["author"],
  text: string,
  mentions: LanGroupMessage["mentions"],
): LanGroupMessage => ({
  id: `msg-${text.length}` as LanGroupMessageId,
  seq: 1,
  author,
  text,
  mentions,
  replyTo: null,
  card: null,
  createdAt: AT,
  updatedAt: AT,
});

interface FakeRun {
  readonly id: string;
  readonly ordinal: number;
  status: string;
  readonly userMessageId: string;
  readonly manualContinuationOfRunId?: string;
}

/** The ports and orchestration services the AI line uses, as in-memory fakes. */
function makeWorld() {
  const world = {
    hosted: false,
    groupAiProject: null as ProjectId | null,
    group: {
      id: GROUP,
      name: "导出改造小组",
      ownerMemberId: OWNER,
      createdAt: AT,
      groupAi: { projectLabel: "数据导出服务", directCommanders: [] },
    } as LanGroupInfo,
    members: [
      member(OWNER, "张三", false),
      member(LISI, "李四", true),
      member(XIAOWANG, "小王", false),
    ],
    tasks: new Map<string, LanGroupTask>(),
    /** Who asked for a task's current round, as the board recorded it. */
    roundRequesters: new Map<string, LanGroupMemberId>(),
    drafts: [] as Array<LanGroupDraft>,
    posted: [] as Array<LanGroupMessage>,
    published: [] as Array<{
      readonly event: LanGroupEvent;
      readonly to: LanGroupMemberId | undefined;
    }>,
    sent: [] as Array<LanGroupCommand>,
    applied: [] as Array<LanGroupTask["progress"]>,
    launches: [] as Array<ThreadLaunch.ThreadLaunchInput>,
    followUps: [] as Array<ThreadManagement.ThreadManagementSendInput>,
    shells: new Map<string, Record<string, unknown>>(),
    runs: new Map<string, Array<FakeRun>>(),
    replies: new Map<string, string>(),
    prompts: [] as Array<string>,
    /** The images each prompt came with. */
    promptImages: [] as Array<ReadonlyArray<{ readonly name: string; readonly mimeType: string }>>,
    /** The host's stored messages, which the group AI reads as history. */
    history: [] as Array<LanGroupMessage>,
    files: new Map<string, Uint8Array>(),
    modelAnswer: "",
    /** The host cannot be reached: every command to it fails. */
    hostDown: false,
    /** Launches hang after creating their thread, as if the server stopped right there. */
    launchHangs: null as Deferred.Deferred<void> | null,
    threadsByCommand: new Map<string, string>(),
  };
  const reports = () =>
    world.sent.flatMap((command) => (command.type === "job.report" ? [command.report] : []));

  const layer = Layer.mergeAll(
    Layer.mock(LanGroupBus)({
      isHosted: () => Effect.succeed(world.hosted),
      getGroup: () => Effect.sync(() => world.group),
      getGroupAiProjectId: () => Effect.sync(() => world.groupAiProject),
      listMembers: () => Effect.sync(() => world.members),
      ownerMemberId: () => Effect.succeed(OWNER),
      publish: (_groupId, event, options) =>
        Effect.sync(() => world.published.push({ event, to: options?.to })),
      postMessage: (_groupId, input) =>
        Effect.sync(() => {
          const posted: LanGroupMessage = {
            id: `posted-${world.posted.length + 1}` as LanGroupMessageId,
            seq: world.posted.length + 10,
            author: input.author,
            text: input.text,
            mentions: input.mentions ?? [],
            replyTo: input.replyTo ?? null,
            card: input.card ?? null,
            createdAt: AT,
            updatedAt: AT,
          };
          world.posted.push(posted);
          return posted;
        }),
      readMessages: (_groupId, uptoSeq) =>
        Effect.sync(() => world.history.filter((entry) => entry.seq <= uptoSeq)),
      readAttachment: (_groupId, attachmentId) => {
        const data = world.files.get(attachmentId);
        return data === undefined
          ? Effect.fail(new LanGroupError({ message: "No such attachment.", code: "not-found" }))
          : Effect.succeed({
              attachment: {
                id: attachmentId,
                name: `${attachmentId}.png`,
                mimeType: "image/png",
                bytes: data.byteLength,
              },
              data,
            });
      },
      findMessageByCard: (_groupId, card) =>
        Effect.sync(
          () =>
            world.posted.find((entry) => JSON.stringify(entry.card) === JSON.stringify(card)) ??
            null,
        ),
    }),
    Layer.mock(LanGroupBoard)({
      snapshot: () =>
        Effect.sync(() => ({ tasks: [...world.tasks.values()], drafts: world.drafts })),
      readyAiTasks: () =>
        Effect.sync(() =>
          [...world.tasks.values()].filter(
            (entry) => entry.column === "todo" && entry.assignee.type !== "member",
          ),
        ),
      roundRequester: (_groupId, taskId) =>
        Effect.sync(() => world.roundRequesters.get(taskId) ?? null),
      getTask: (_groupId, taskId) => {
        const found = world.tasks.get(taskId);
        return found === undefined
          ? Effect.fail(new LanGroupError({ message: "no task", code: "not-found" }))
          : Effect.succeed(found);
      },
      createDraft: (_groupId, input) =>
        Effect.sync(() => {
          const draft: LanGroupDraft = {
            id: `draft-${world.drafts.length + 1}` as LanGroupDraftId,
            title: input.title,
            requestedBy: input.requestedBy,
            sourceMessageId: input.sourceMessageId,
            tasks: input.tasks,
            status: "pending",
            createdAt: AT,
          };
          world.drafts.push(draft);
          return draft;
        }),
      createTask: (_groupId, input) =>
        Effect.sync(() => {
          const created = task(`task-${world.tasks.size + 1}`, {
            title: input.title,
            details: input.details,
            assignee: input.assignee,
            requestedBy: input.requestedBy,
            sourceMessageId: input.sourceMessageId,
          });
          world.tasks.set(created.id, created);
          return created;
        }),
      applyProgress: (_groupId, taskId, progress) =>
        Effect.sync(() => {
          const updated = { ...world.tasks.get(taskId)!, progress };
          world.tasks.set(taskId, updated);
          world.applied.push(progress);
          return updated;
        }),
    }),
    Layer.mock(LanGroupUplink)({
      send: (_groupId, command) =>
        world.hostDown
          ? Effect.fail(new LanGroupError({ message: "offline", code: "unreachable" }))
          : Effect.sync(() => (world.sent.push(command), {})),
    }),
    Layer.mock(ThreadLaunchService.ThreadLaunchService)({
      launch: (input) =>
        Effect.gen(function* () {
          world.launches.push(input);
          // Like the launch receipt: the same command finds the thread it already made.
          const existing = world.threadsByCommand.get(input.commandId);
          if (existing !== undefined) {
            return {
              threadId: ThreadId.make(existing),
              projection: { runs: world.runs.get(existing) },
              resumed: true,
            } as never;
          }
          const threadId = `thread-${world.threadsByCommand.size + 1}`;
          world.threadsByCommand.set(input.commandId, threadId);
          world.shells.set(threadId, {
            id: threadId,
            projectId: input.projectId,
            branch: "lan/export-tests",
            linkedPullRequest: null,
            pullRequests: [],
            deletedAt: null,
            archivedAt: null,
          });
          world.runs.set(threadId, [
            {
              id: `${threadId}-run-1`,
              ordinal: 1,
              status: "running",
              userMessageId: input.initialMessage?.messageId ?? "",
            },
          ]);
          if (world.launchHangs !== null) {
            yield* Deferred.succeed(world.launchHangs, undefined);
            return yield* Effect.never;
          }
          return {
            threadId: ThreadId.make(threadId),
            projection: { runs: world.runs.get(threadId) },
            resumed: false,
          } as never;
        }),
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: (threadId) =>
        Effect.sync(() => (world.shells.get(threadId) ?? null) as never),
      getThreadRecords: (threadId, _fields, filter) =>
        Effect.sync(() => {
          const runs = world.runs.get(threadId) ?? [];
          const messages = runs.flatMap((run) => {
            const reply = world.replies.get(run.id);
            return reply === undefined ||
              (filter?.messageRunIds !== undefined &&
                !filter.messageRunIds.includes(run.id as never))
              ? []
              : [
                  {
                    id: `${run.id}-reply`,
                    runId: run.id,
                    role: "assistant",
                    text: reply,
                    createdAt: DateTime.makeUnsafe(AT),
                  },
                ];
          });
          return { thread: world.shells.get(threadId), runs, messages } as never;
        }),
      sendToThread: (input) =>
        Effect.sync(() => {
          world.followUps.push(input);
          const runs = world.runs.get(input.threadId) ?? [];
          const run: FakeRun = {
            id: `${input.threadId}-run-${runs.length + 1}`,
            ordinal: runs.length + 1,
            status: "queued",
            userMessageId: input.messageId,
          };
          world.runs.set(input.threadId, [...runs, run]);
          return { run } as never;
        }),
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
    Layer.mock(TextGeneration.TextGeneration)({
      generateTranscriptionPostProcessing: (input) =>
        Effect.sync(() => {
          world.prompts.push(input.prompt);
          world.promptImages.push(
            (input.attachments ?? []).map(({ name, mimeType }) => ({ name, mimeType })),
          );
          return { transcription: world.modelAnswer };
        }),
    }),
    Layer.mock(ServerSettings.ServerSettingsService)({
      getSettings: Effect.succeed({ textGenerationModelSelection: {} } as never),
    }),
    Layer.mock(LanGroupAiThreadDefaults)({
      forProject: (_projectId, baseBranch) =>
        Effect.succeed({
          modelSelection: { instanceId: "codex", model: "gpt" } as never,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: {
            type: "worktree",
            baseRef: baseBranch ?? "main",
            startFromOrigin: true,
          },
        }),
    }),
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-lan-ai-" }).pipe(
      Layer.provide(NodeServices.layer),
    ),
    NodeServices.layer,
  );
  return { world, reports, layer };
}

/** The AI line as layer.ts wires it, in the current scope, with the domain event handler. */
const buildAi = Effect.gen(function* () {
  const background = Context.get(
    yield* Layer.build(Background.layer),
    Background.LanGroupAiBackground,
  );
  return yield* Effect.gen(function* () {
    const executor = yield* makeExecutor;
    const offers = yield* makeOffers(executor);
    const jobs = LanGroupJobs.of({
      offerReady: offers.offerReady,
      resendPending: offers.resendPending,
      handleCommand: offers.handleCommand,
      receive: executor.receive,
    });
    const chat = yield* makeChat.pipe(Effect.provideService(LanGroupJobs, jobs));
    return {
      jobs,
      chat,
      personal: executor.personalAi,
      onDomainEvent: executor.onDomainEvent,
      drain: background.drain,
    };
  }).pipe(Effect.provideService(Background.LanGroupAiBackground, background));
});

const run = <A, E>(
  body: (
    setup: ReturnType<typeof makeWorld>,
  ) => Effect.Effect<A, E, Scope.Scope | Effect.Services<typeof buildAi>>,
) => {
  const setup = makeWorld();
  return Effect.scoped(body(setup)).pipe(
    Effect.provide(Layer.merge(setup.layer, SqlitePersistence.layerMemory)),
  );
};

const stateOf = (ai: Effect.Success<typeof buildAi>) =>
  ai.personal.subscribe().pipe(
    Stream.runHead,
    Effect.map((head) => (head._tag === "Some" ? head.value : null)),
  );

const event = (type: string, threadId: string, payload: unknown = {}) =>
  ({
    type,
    threadId,
    payload,
    id: "event",
    occurredAt: DateTime.makeUnsafe(AT),
  }) as unknown as OrchestrationV2DomainEvent;

it.effect("asks before working for someone not on my list, and a decline starts nothing", () =>
  run(({ world, reports }) =>
    Effect.gen(function* () {
      const ai = yield* buildAi;
      yield* ai.personal.update({ enabled: true, projectId: PROJECT, autoAcceptFrom: [] });
      const job = jobFor();
      yield* ai.jobs.receive(GROUP, { type: "job.offered", job });
      yield* ai.drain;
      assert.strictEqual((yield* stateOf(ai))?.requests[0]?.status, "pending");
      assert.deepStrictEqual(
        reports().map((report) => report.stage),
        ["waiting-approval"],
      );

      yield* ai.personal.decide({ jobId: job.id, decision: "decline" });
      yield* ai.drain;
      assert.deepStrictEqual(world.sent.at(-2), {
        type: "job.decide",
        jobId: job.id,
        decision: "decline",
      });
      assert.strictEqual(reports().at(-1)?.stage, "declined");
      assert.strictEqual((yield* stateOf(ai))?.requests[0]?.status, "declined");
      assert.strictEqual(world.launches.length, 0);
    }),
  ),
);

it.effect("starts a job once however often it is offered, and follows it after a restart", () =>
  run(({ world, reports }) =>
    Effect.gen(function* () {
      const job = jobFor();
      const firstRun = yield* Scope.make();
      const first = yield* buildAi.pipe(Scope.provide(firstRun));
      yield* first.personal.update({ enabled: true, projectId: PROJECT, autoAcceptFrom: [] });
      yield* first.jobs.receive(GROUP, { type: "job.offered", job });
      yield* first.drain;
      yield* first.personal.decide({ jobId: job.id, decision: "accept" });
      yield* first.jobs.receive(GROUP, { type: "job.offered", job });
      yield* first.drain;
      assert.strictEqual(world.launches.length, 1);
      const launch = world.launches[0]!;
      assert.strictEqual(launch.commandId, `command:lan-group-job:${job.id}`);
      assert.strictEqual(launch.projectId, PROJECT);
      assert.deepStrictEqual(launch.workspaceStrategy, {
        type: "worktree",
        baseRef: "lan/export-excel",
        startFromOrigin: true,
      });
      for (const part of ["补导出测试", "三组测试都通过", "push the branch", "pull request"]) {
        assert.include(launch.initialMessage?.text, part);
      }
      assert.strictEqual(reports().at(-1)?.stage, "started");
      assert.deepStrictEqual(world.sent.at(-1), {
        type: "ai.presence",
        offered: true,
        status: "working",
      });
      yield* Scope.close(firstRun, Exit.void);

      // The round finished while this machine was down; the restart reports it and starts nothing.
      world.runs.get("thread-1")![0]!.status = "completed";
      world.replies.set("thread-1-run-1", "Added the three test groups.");
      const second = yield* buildAi;
      yield* second.drain;
      yield* second.jobs.receive(GROUP, { type: "job.offered", job });
      yield* second.drain;
      assert.strictEqual(world.launches.length, 1);
      assert.deepStrictEqual(reports().at(-1), {
        jobId: job.id,
        stage: "awaiting-review",
        prUrl: null,
        prTitle: null,
        checks: "none",
        branch: "lan/export-tests",
        summary: "Added the three test groups.",
        seq: 3,
      } satisfies LanGroupJobReport);
      assert.strictEqual((yield* stateOf(second))?.requests[0]?.status, "awaiting-review");
    }),
  ),
);

it.effect("starts at once for people on my list and reports the pull request as it goes", () =>
  run(({ world, reports }) =>
    Effect.gen(function* () {
      const ai = yield* buildAi;
      yield* ai.personal.update({
        enabled: true,
        projectId: PROJECT,
        autoAcceptFrom: [
          { groupId: GROUP, memberId: OWNER, name: "张三", groupName: "导出改造小组" },
        ],
      });
      const job = jobFor();
      yield* ai.jobs.receive(GROUP, { type: "job.offered", job });
      yield* ai.drain;
      assert.strictEqual(world.launches.length, 1);
      assert.deepStrictEqual(
        reports().map((report) => report.stage),
        ["started"],
      );

      const shell = world.shells.get("thread-1")!;
      const link = (checksState: string) => ({
        host: "github.com",
        repository: "acme/app",
        number: 43,
        url: "https://github.com/acme/app/pull/43",
        source: "agent",
        linkedAt: AT,
        snapshot: { state: "open", title: "补导出测试", checksState },
        stack: null,
      });
      shell.pullRequests = [link("pending")];
      yield* ai.onDomainEvent(event("thread.pull-request-link-updated", "thread-1"));
      yield* ai.drain;
      assert.deepStrictEqual(reports().at(-1), {
        jobId: job.id,
        stage: "pr-opened",
        prUrl: "https://github.com/acme/app/pull/43",
        prTitle: "补导出测试",
        checks: "pending",
        branch: "lan/export-tests",
        summary: null,
        seq: 2,
      });

      shell.pullRequests = [link("passing")];
      yield* ai.onDomainEvent(event("thread.pull-request-synced", "thread-1"));
      // Events of other threads and runs still under way change nothing.
      yield* ai.onDomainEvent(event("thread.pull-request-synced", "thread-elsewhere"));
      yield* ai.onDomainEvent(event("run.updated", "thread-1", { status: "running" }));
      yield* ai.drain;
      assert.strictEqual(reports().at(-1)?.checks, "passing");
      const sentBefore = reports().length;

      world.runs.get("thread-1")![0]!.status = "completed";
      world.replies.set("thread-1-run-1", "  三组测试都加好了。  ");
      yield* ai.onDomainEvent(event("run.updated", "thread-1", { status: "completed" }));
      yield* ai.drain;
      assert.strictEqual(reports().length, sentBefore + 1);
      assert.deepStrictEqual(reports().at(-1), {
        jobId: job.id,
        stage: "awaiting-review",
        prUrl: "https://github.com/acme/app/pull/43",
        prTitle: "补导出测试",
        checks: "passing",
        branch: "lan/export-tests",
        summary: "三组测试都加好了。",
        seq: 4,
      });
      assert.deepStrictEqual(world.sent.at(-1), {
        type: "ai.presence",
        offered: true,
        status: "idle",
      });
    }),
  ),
);

it.effect("continues a returned task in the thread of its last round", () =>
  run(({ world, reports }) =>
    Effect.gen(function* () {
      const ai = yield* buildAi;
      yield* ai.personal.update({
        enabled: true,
        projectId: PROJECT,
        autoAcceptFrom: [
          { groupId: GROUP, memberId: OWNER, name: "张三", groupName: "导出改造小组" },
        ],
      });
      yield* ai.jobs.receive(GROUP, { type: "job.offered", job: jobFor() });
      yield* ai.drain;
      world.runs.get("thread-1")![0]!.status = "completed";

      // The round was returned by 小王, who is not on my list: it asks me, even into the old thread.
      const returned = jobFor({
        round: 1,
        returnReason: "金额要保留两位小数",
        requestedBy: { memberId: XIAOWANG, name: "小王" },
      });
      yield* ai.jobs.receive(GROUP, { type: "job.offered", job: returned });
      yield* ai.drain;
      assert.strictEqual(world.followUps.length, 0);
      assert.strictEqual(reports().at(-1)?.stage, "waiting-approval");
      yield* ai.personal.decide({ jobId: returned.id, decision: "accept" });
      yield* ai.drain;
      assert.strictEqual(world.launches.length, 1);
      assert.strictEqual(world.followUps.length, 1);
      const followUp = world.followUps[0]!;
      assert.strictEqual(followUp.threadId, "thread-1");
      assert.strictEqual(followUp.commandId, `command:lan-group-job:${returned.id}`);
      assert.include(followUp.text, "金额要保留两位小数");
      // The new round follows its own run, not the finished one before it.
      assert.deepStrictEqual(reports().at(-1), {
        jobId: returned.id,
        stage: "started",
        prUrl: null,
        prTitle: null,
        checks: "none",
        branch: "lan/export-tests",
        summary: null,
        seq: 2,
      });
    }),
  ),
);

it.effect("offers each ready AI task once with one progress card, and records reports", () =>
  run(({ world, reports }) =>
    Effect.gen(function* () {
      world.hosted = true;
      const ai = yield* buildAi;
      world.tasks.set(
        "task-code",
        task("task-code", {
          assignee: { type: "group-ai" },
          column: "done",
          progress: {
            round: 0,
            stage: "awaiting-review",
            prUrl: null,
            prTitle: null,
            checks: "passing",
            branch: "lan/export-excel",
            summary: null,
            screenshots: [],
            updatedAt: AT,
          },
        }),
      );
      world.tasks.set(
        "task-review",
        task("task-review", {
          kind: "review",
          assignee: { type: "member", memberId: LISI },
          column: "done",
          waitsOn: ["task-code" as LanGroupTaskId],
          reviews: ["task-code" as LanGroupTaskId],
        }),
      );
      world.tasks.set("task-docs", task("task-docs", { assignee: { type: "group-ai" } }));
      world.tasks.set(
        "task-tests",
        task("task-tests", {
          assignee: { type: "member-ai", memberId: LISI },
          waitsOn: ["task-review" as LanGroupTaskId],
        }),
      );
      world.tasks.set(
        "task-fields",
        task("task-fields", { assignee: { type: "member", memberId: XIAOWANG } }),
      );

      yield* ai.jobs.offerReady(GROUP);
      yield* ai.jobs.offerReady(GROUP);
      yield* ai.drain;
      assert.deepStrictEqual(
        world.posted.map((entry): ReadonlyArray<unknown> => [entry.author, entry.card]),
        [
          [{ type: "group-ai" }, { type: "task-progress", taskId: "task-docs" }],
          [
            { type: "member-ai", memberId: LISI },
            { type: "task-progress", taskId: "task-tests" },
          ],
        ],
      );
      assert.strictEqual(world.published.length, 1);
      const offered = world.published[0]!;
      assert.strictEqual(offered.to, LISI);
      assert.strictEqual(
        offered.event.type === "job.offered" && offered.event.job.baseBranch,
        "lan/export-excel",
      );
      // The group AI's job reached this machine, and waits for the owner to pick a project.
      assert.strictEqual(world.launches.length, 0);
      assert.deepStrictEqual(
        reports().map((report) => [report.jobId, report.stage]),
        [["task-docs#0", "waiting-approval"]],
      );
      world.groupAiProject = PROJECT;
      yield* ai.jobs.offerReady(GROUP);
      yield* ai.drain;
      assert.strictEqual(world.launches.length, 1);
      assert.strictEqual(world.launches[0]?.projectId, PROJECT);

      const jobId = lanGroupJobId("task-tests" as LanGroupTaskId, 0);
      const fromLisi = { groupId: GROUP, memberId: LISI };
      yield* ai.jobs.handleCommand(fromLisi, {
        type: "job.report",
        report: { jobId, stage: "pr-opened", prUrl: "https://x/pull/43", checks: "pending" },
      });
      yield* ai.jobs.handleCommand(fromLisi, {
        type: "job.report",
        report: { jobId, stage: "awaiting-review", summary: "Done", checks: "passing" },
      });
      const progress = world.tasks.get("task-tests")?.progress;
      assert.strictEqual(progress?.stage, "awaiting-review");
      assert.strictEqual(progress?.prUrl, "https://x/pull/43");
      assert.strictEqual(progress?.summary, "Done");
      assert.strictEqual(progress?.checks, "passing");

      const forbidden = yield* ai.jobs
        .handleCommand(
          { groupId: GROUP, memberId: XIAOWANG },
          { type: "job.decide", jobId, decision: "accept" },
        )
        .pipe(Effect.flip);
      assert.strictEqual(forbidden.code, "forbidden");
    }),
  ),
);

it.effect("never wakes on messages from an AI, the system or a non-member", () =>
  run(({ world }) =>
    Effect.gen(function* () {
      const ai = yield* buildAi;
      world.modelAnswer = '{"reply":"hi","draft":null}';
      const mentions = [
        { type: "group-ai" as const },
        { type: "member-ai" as const, memberId: LISI },
      ];
      yield* ai.chat.onHumanMessage(GROUP, message({ type: "group-ai" }, "@群AI 拆任务", mentions));
      yield* ai.chat.onHumanMessage(
        GROUP,
        message({ type: "member-ai", memberId: LISI }, "@群AI", mentions),
      );
      yield* ai.chat.onHumanMessage(GROUP, message({ type: "system" }, "@群AI ...", mentions));
      yield* ai.chat.onHumanMessage(
        GROUP,
        message({ type: "member", memberId: "member-gone" as LanGroupMemberId }, "@群AI", mentions),
      );
      yield* ai.drain;
      assert.strictEqual(world.prompts.length, 0);
      assert.strictEqual(world.posted.length, 0);
      assert.strictEqual(world.tasks.size, 0);
    }),
  ),
);

it.effect("answers @group AI with a reply and a draft, and turns @someone's AI into a task", () =>
  run(({ world }) =>
    Effect.gen(function* () {
      const ai = yield* buildAi;
      world.modelAnswer = JSON.stringify({
        reply: "拆好了，请群主确认。",
        draft: {
          title: "导出支持 Excel",
          tasks: [
            { ref: "code", title: "改导出代码", assignee: "group-ai" },
            {
              ref: "check",
              title: "验收 Excel 导出",
              kind: "review",
              assignee: `member:${LISI}`,
              reviews: ["code"],
            },
            { ref: "tests", title: "补导出测试", assignee: `member-ai:${LISI}`, waitsOn: ["code"] },
          ],
        },
      });
      const asked = message({ type: "member", memberId: OWNER }, "@群AI 把导出 Excel 拆成任务", [
        { type: "group-ai" },
      ]);
      yield* ai.chat.onHumanMessage(GROUP, asked);
      yield* ai.drain;
      assert.include(world.prompts[0], "@群AI 把导出 Excel 拆成任务");
      assert.include(world.prompts[0], `李四 (id: ${LISI}, has their own AI)`);
      const draft = world.drafts[0]!;
      assert.strictEqual(draft.requestedBy, OWNER);
      assert.strictEqual(draft.sourceMessageId, asked.id);
      assert.deepStrictEqual(
        draft.tasks.map((entry) => [entry.ref, entry.waitsOn]),
        [
          ["code", []],
          ["check", ["code"]],
          ["tests", ["check"]],
        ],
      );
      assert.deepStrictEqual(world.posted[0], {
        ...world.posted[0]!,
        author: { type: "group-ai" },
        text: "拆好了，请群主确认。",
        replyTo: asked.id,
        card: { type: "task-draft", draftId: draft.id },
      });

      const toLisi = message({ type: "member", memberId: XIAOWANG }, "@李四的 AI 补导出测试", [
        { type: "member-ai", memberId: LISI },
      ]);
      yield* ai.chat.onHumanMessage(GROUP, toLisi);
      yield* ai.drain;
      const created = [...world.tasks.values()][0]!;
      assert.strictEqual(created.title, "补导出测试");
      assert.deepStrictEqual(created.assignee, { type: "member-ai", memberId: LISI });
      assert.strictEqual(created.requestedBy, XIAOWANG);
      assert.strictEqual(created.sourceMessageId, toLisi.id);
      // It is offered to that AI's machine straight away.
      assert.strictEqual(world.published[0]?.to, LISI);
      assert.strictEqual(world.prompts.length, 1);
    }),
  ),
);

it.effect(
  "answers from the whole history and the board, and shows the model the request's image",
  () =>
    run(({ world }) =>
      Effect.gen(function* () {
        const ai = yield* buildAi;
        world.modelAnswer = JSON.stringify({ reply: "看到了，是空指针。", draft: null });
        world.history = Array.from({ length: 30 }, (_, index) => ({
          ...message({ type: "member", memberId: LISI }, `第 ${index + 1} 条`, []),
          id: `history-${index + 1}` as LanGroupMessageId,
          seq: index + 1,
        }));
        world.tasks.set("code", task("code", { assignee: { type: "group-ai" }, column: "doing" }));
        world.files.set("img-1", new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
        const asked: LanGroupMessage = {
          ...message({ type: "member", memberId: OWNER }, "@群AI 这个报错怎么回事", [
            { type: "group-ai" },
          ]),
          seq: 31,
          attachments: [
            { id: "img-1" as never, name: "报错.png", mimeType: "image/png", bytes: 4 },
          ],
        };
        world.history.push(asked);
        yield* ai.chat.onHumanMessage(GROUP, asked);
        yield* ai.drain;
        const prompt = world.prompts[0]!;
        assert.include(prompt, "All 30 earlier messages");
        assert.include(prompt, "李四: 第 1 条");
        assert.include(prompt, '- "Task code"; assignee: Group AI; column: in progress');
        assert.include(prompt, "这个报错怎么回事 [图片 报错.png]");
        assert.deepStrictEqual(world.promptImages[0], [
          { name: "img-1.png", mimeType: "image/png" },
        ]);
        assert.strictEqual(world.posted[0]?.text, "看到了，是空指针。");

        // An image that cannot be read is not guessed at: the model is told to say so.
        const lost: LanGroupMessage = {
          ...asked,
          id: "msg-lost" as LanGroupMessageId,
          seq: 32,
          attachments: [
            { id: "img-gone" as never, name: "丢了.png", mimeType: "image/png", bytes: 4 },
          ],
        };
        yield* ai.chat.onHumanMessage(GROUP, lost);
        yield* ai.drain;
        assert.include(world.prompts[1], "could not be passed to you");
        assert.deepStrictEqual(world.promptImages[1], []);
      }),
    ),
);

const ZHANGSAN_ENTRY = {
  groupId: GROUP,
  memberId: OWNER,
  name: "张三",
  groupName: "导出改造小组",
};

it.effect("asks again when a reviewer who may not command the group AI returns its task", () =>
  run(({ world, reports }) =>
    Effect.gen(function* () {
      world.hosted = true;
      world.groupAiProject = PROJECT;
      const ai = yield* buildAi;
      world.tasks.set(
        "task-code",
        task("task-code", {
          assignee: { type: "group-ai" },
          round: 1,
          returnReason: "金额要保留两位小数",
        }),
      );
      world.tasks.set(
        "task-review",
        task("task-review", {
          kind: "review",
          assignee: { type: "member", memberId: XIAOWANG },
          column: "doing",
          waitsOn: ["task-code" as LanGroupTaskId],
          reviews: ["task-code" as LanGroupTaskId],
        }),
      );
      yield* ai.jobs.offerReady(GROUP);
      yield* ai.drain;
      const request = (yield* stateOf(ai))?.requests[0];
      assert.strictEqual(request?.job.requestedBy.memberId, XIAOWANG);
      assert.strictEqual(request?.status, "pending");
      assert.strictEqual(world.launches.length, 0);
      assert.deepStrictEqual(
        reports().map((report) => report.stage),
        ["waiting-approval"],
      );
    }),
  ),
);

it.effect("offers a retried round as asked for by whoever retried it, with the task's files", () =>
  run(({ world }) =>
    Effect.gen(function* () {
      world.hosted = true;
      const ai = yield* buildAi;
      const sheet = {
        id: "att-sheet" as never,
        name: "订单导出.png",
        mimeType: "image/png",
        bytes: 12,
      };
      const origin = {
        dispatchedBy: { type: "group-ai" as const },
        parentTaskId: "task-code" as LanGroupTaskId,
        rootTaskId: "task-code" as LanGroupTaskId,
        depth: 1,
      };
      // A round after the first is not always a review sending it back.
      world.tasks.set(
        "task-tests",
        task("task-tests", {
          assignee: { type: "member-ai", memberId: LISI },
          round: 2,
          roundKind: "retry",
          returnReason: "金额要保留两位小数",
          attachments: [sheet],
          origin,
          aiModel: { instanceId: "codex", model: "gpt-5" } as never,
        }),
      );
      world.tasks.set(
        "task-review",
        task("task-review", {
          kind: "review",
          assignee: { type: "member", memberId: XIAOWANG },
          waitsOn: ["task-tests" as LanGroupTaskId],
          reviews: ["task-tests" as LanGroupTaskId],
        }),
      );
      world.roundRequesters.set("task-tests", LISI);
      yield* ai.jobs.offerReady(GROUP);
      const offered = world.published.flatMap(({ event }) =>
        event.type === "job.offered" ? [event.job] : [],
      );
      assert.strictEqual(offered.length, 1);
      assert.strictEqual(offered[0]?.id, lanGroupJobId("task-tests" as LanGroupTaskId, 2));
      assert.strictEqual(offered[0]?.requestedBy.memberId, LISI);
      assert.strictEqual(offered[0]?.roundKind, "retry");
      assert.deepStrictEqual(offered[0]?.attachments, [sheet]);
      assert.deepStrictEqual(offered[0]?.origin, origin);
      assert.deepStrictEqual(offered[0]?.aiModel, { instanceId: "codex", model: "gpt-5" } as never);

      // Without a record, a retried round is still asked for by the task's requester.
      world.roundRequesters.clear();
      world.tasks.set("task-tests", { ...world.tasks.get("task-tests")!, round: 3 });
      yield* ai.jobs.offerReady(GROUP);
      const again = world.published.flatMap(({ event }) =>
        event.type === "job.offered" ? [event.job] : [],
      );
      assert.strictEqual(again.length, 2);
      assert.strictEqual(again[1]?.requestedBy.memberId, OWNER);
      // Each round is offered once.
      yield* ai.jobs.offerReady(GROUP);
      assert.strictEqual(
        world.published.filter(({ event }) => event.type === "job.offered").length,
        2,
      );
    }),
  ),
);

it.effect("takes only jobs for an AI this machine runs", () =>
  run(({ world }) =>
    Effect.gen(function* () {
      const ai = yield* buildAi;
      yield* ai.personal.update({ enabled: true, projectId: PROJECT, autoAcceptFrom: [] });
      // The group AI runs on the host only.
      yield* ai.jobs.receive(GROUP, {
        type: "job.offered",
        job: jobFor({ ai: { type: "group-ai" } }),
      });
      // On the host, a member's AI is the owner's own.
      world.hosted = true;
      yield* ai.jobs.receive(GROUP, {
        type: "job.offered",
        job: jobFor({ id: lanGroupJobId("task-other" as LanGroupTaskId, 0) }),
      });
      yield* ai.drain;
      assert.deepStrictEqual((yield* stateOf(ai))?.requests, []);
      assert.strictEqual(world.launches.length, 0);
    }),
  ),
);

it.effect("does not start a job my rules took once the switch or the rules say no", () =>
  run(({ world }) =>
    Effect.gen(function* () {
      const ai = yield* buildAi;
      yield* ai.personal.update({
        enabled: true,
        projectId: null,
        autoAcceptFrom: [ZHANGSAN_ENTRY],
      });
      const job = jobFor();
      yield* ai.jobs.receive(GROUP, { type: "job.offered", job });
      yield* ai.drain;
      assert.isNotNull((yield* stateOf(ai))?.requests[0]?.decidedAt);

      yield* ai.personal.update({
        enabled: false,
        projectId: PROJECT,
        autoAcceptFrom: [ZHANGSAN_ENTRY],
      });
      yield* ai.drain;
      assert.strictEqual(world.launches.length, 0);

      // On again, but 张三 is off the list: the request now waits for me.
      yield* ai.personal.update({ enabled: true, projectId: PROJECT, autoAcceptFrom: [] });
      yield* ai.drain;
      assert.strictEqual(world.launches.length, 0);
      const request = (yield* stateOf(ai))?.requests[0];
      assert.strictEqual(request?.status, "pending");
      assert.isNull(request?.decidedAt);
      yield* ai.personal.decide({ jobId: job.id, decision: "accept" });
      yield* ai.drain;
      assert.strictEqual(world.launches.length, 1);
    }),
  ),
);

it.effect("applies each report once and never an older one", () =>
  run(({ world }) =>
    Effect.gen(function* () {
      world.hosted = true;
      const ai = yield* buildAi;
      world.tasks.set(
        "task-tests",
        task("task-tests", { assignee: { type: "member-ai", memberId: LISI } }),
      );
      yield* ai.jobs.offerReady(GROUP);
      const jobId = lanGroupJobId("task-tests" as LanGroupTaskId, 0);
      const fromLisi = { groupId: GROUP, memberId: LISI };
      const opened = { jobId, stage: "pr-opened" as const, prUrl: "https://x/pull/43" };
      yield* ai.jobs.handleCommand(fromLisi, {
        type: "job.report",
        report: { ...opened, checks: "passing", seq: 2 },
      });
      // A late report, then a retry of one the host already has.
      yield* ai.jobs.handleCommand(fromLisi, {
        type: "job.report",
        report: { ...opened, checks: "pending", seq: 1 },
      });
      yield* ai.jobs.handleCommand(fromLisi, {
        type: "job.report",
        report: { ...opened, checks: "passing", seq: 2 },
      });
      assert.strictEqual(world.applied.length, 1);
      assert.strictEqual(world.tasks.get("task-tests")?.progress?.checks, "passing");
    }),
  ),
);

it.effect("follows only the runs its job started, and a stopped run ends the round", () =>
  run(({ world, reports }) =>
    Effect.gen(function* () {
      const ai = yield* buildAi;
      yield* ai.personal.update({
        enabled: true,
        projectId: PROJECT,
        autoAcceptFrom: [ZHANGSAN_ENTRY],
      });
      yield* ai.jobs.receive(GROUP, { type: "job.offered", job: jobFor() });
      yield* ai.drain;
      const runs = world.runs.get("thread-1")!;
      runs[0]!.status = "interrupted";
      yield* ai.onDomainEvent(event("run.updated", "thread-1", { status: "interrupted" }));
      yield* ai.drain;
      assert.strictEqual(reports().at(-1)?.stage, "failed");
      const reported = reports().length;

      // Someone asks the thread something else; that answer is not the task's result.
      runs.push({
        id: "thread-1-run-2",
        ordinal: 2,
        status: "completed",
        userMessageId: "by-hand",
      });
      world.replies.set("thread-1-run-2", "Unrelated answer.");
      yield* ai.onDomainEvent(event("run.updated", "thread-1", { status: "completed" }));
      yield* ai.drain;
      assert.strictEqual(reports().length, reported);

      // Continuing the stopped run is the job's work again.
      runs.push({
        id: "thread-1-run-3",
        ordinal: 3,
        status: "completed",
        userMessageId: "continue",
        manualContinuationOfRunId: "thread-1-run-1",
      });
      world.replies.set("thread-1-run-3", "Finished after the stop.");
      yield* ai.onDomainEvent(event("run.updated", "thread-1", { status: "completed" }));
      yield* ai.drain;
      assert.strictEqual(reports().at(-1)?.stage, "awaiting-review");
      assert.strictEqual(reports().at(-1)?.summary, "Finished after the stop.");
    }),
  ),
);

it.effect("keeps a decline made while the host is offline and reports it once it is back", () =>
  run(({ world, reports }) =>
    Effect.gen(function* () {
      const job = jobFor();
      const firstRun = yield* Scope.make();
      const first = yield* buildAi.pipe(Scope.provide(firstRun));
      yield* first.personal.update({ enabled: true, projectId: PROJECT, autoAcceptFrom: [] });
      world.hostDown = true;
      yield* first.jobs.receive(GROUP, { type: "job.offered", job });
      yield* first.drain;
      yield* first.personal.decide({ jobId: job.id, decision: "decline" });
      yield* first.drain;
      assert.strictEqual((yield* stateOf(first))?.requests[0]?.status, "declined");
      assert.deepStrictEqual(world.sent, []);
      yield* Scope.close(firstRun, Exit.void);

      world.hostDown = false;
      const second = yield* buildAi;
      yield* second.drain;
      assert.deepStrictEqual(reports(), [
        {
          jobId: job.id,
          stage: "declined",
          prUrl: null,
          prTitle: null,
          checks: "none",
          branch: null,
          summary: null,
          seq: 2,
        },
      ]);
      assert.strictEqual(world.launches.length, 0);
    }),
  ),
);

it.effect("resumes a launch the server stopped in the middle of, in the same thread", () =>
  run(({ world }) =>
    Effect.gen(function* () {
      const job = jobFor();
      const firstRun = yield* Scope.make();
      const first = yield* buildAi.pipe(Scope.provide(firstRun));
      yield* first.personal.update({
        enabled: true,
        projectId: PROJECT,
        autoAcceptFrom: [ZHANGSAN_ENTRY],
      });
      const hung = yield* Deferred.make<void>();
      world.launchHangs = hung;
      yield* first.jobs.receive(GROUP, { type: "job.offered", job });
      yield* Deferred.await(hung);
      yield* Scope.close(firstRun, Exit.void);

      world.launchHangs = null;
      const second = yield* buildAi;
      yield* second.drain;
      const commandId = `command:lan-group-job:${job.id}`;
      assert.deepStrictEqual(
        world.launches.map((launch) => launch.commandId),
        [commandId, commandId],
      );
      assert.strictEqual(world.threadsByCommand.size, 1);
      const request = (yield* stateOf(second))?.requests[0];
      assert.strictEqual(request?.status, "running");
      assert.strictEqual(request?.threadId, "thread-1");
    }),
  ),
);

it.effect("records one job when the same offer arrives twice at once", () =>
  run(({ world }) =>
    Effect.gen(function* () {
      const ai = yield* buildAi;
      yield* ai.personal.update({
        enabled: true,
        projectId: PROJECT,
        autoAcceptFrom: [ZHANGSAN_ENTRY],
      });
      const offered = { type: "job.offered" as const, job: jobFor() };
      yield* Effect.all([ai.jobs.receive(GROUP, offered), ai.jobs.receive(GROUP, offered)], {
        concurrency: "unbounded",
      });
      yield* ai.drain;
      assert.strictEqual((yield* stateOf(ai))?.requests.length, 1);
      assert.strictEqual(world.launches.length, 1);
    }),
  ),
);

it.effect("offers a member's undecided jobs again when their machine reconnects", () =>
  run(({ world }) =>
    Effect.gen(function* () {
      world.hosted = true;
      const ai = yield* buildAi;
      world.tasks.set(
        "task-tests",
        task("task-tests", { assignee: { type: "member-ai", memberId: LISI } }),
      );
      yield* ai.jobs.offerReady(GROUP);
      yield* ai.jobs.resendPending(GROUP, LISI);
      yield* ai.jobs.resendPending(GROUP, XIAOWANG);
      assert.deepStrictEqual(
        world.published.map((entry) => [entry.event.type, entry.to]),
        [
          ["job.offered", LISI],
          ["job.offered", LISI],
        ],
      );
      const jobId = lanGroupJobId("task-tests" as LanGroupTaskId, 0);
      yield* ai.jobs.handleCommand(
        { groupId: GROUP, memberId: LISI },
        { type: "job.decide", jobId, decision: "accept" },
      );
      yield* ai.jobs.resendPending(GROUP, LISI);
      assert.strictEqual(world.published.length, 2);
    }),
  ),
);
