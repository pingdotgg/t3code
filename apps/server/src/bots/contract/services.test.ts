import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  BotDeletedError,
  BotId,
  IsoDateTime,
  ProviderInstanceId,
  type Project,
  clientRpcRequiredScopes,
  WS_METHODS,
  BotRunId,
  ProjectId,
  ThreadId,
  type CreateBotInput,
  type OrchestrationV2ThreadShell,
  type BotRun,
} from "@t3tools/contracts";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Stream from "effect/Stream";
import { expect, it } from "@effect/vitest";

import * as Contract from "./services.ts";
import * as BotProbe from "../run/BotProbe.ts";
import { printProbeReport } from "../../cli/bot.ts";
import * as BotDatabase from "../BotDatabase.ts";
import * as ConversationPrompt from "../conversations/BotConversationPrompt.ts";
import * as ServerConfig from "../../config.ts";
import * as GitWorkflow from "../../git/GitWorkflowService.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";

const botId = BotId.make("bot");
const runId = BotRunId.make("run");
const threadId = ThreadId.make("thread");
const projectId = ProjectId.make("project");
const create: CreateBotInput = { from: { kind: "manual", prompt: "Fixture" } };
const by = { kind: "user" } as const;
const page = { limit: 1 };
const topic = "example.topic";

const probeDay = { year: 2026, month: 7, day: 1 };
const localTime = { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true };
const s1Start = DateTime.toEpochMillis(
  DateTime.makeZonedUnsafe({ ...probeDay, hour: 8, minute: 30 }, localTime),
);
const s1NextDue = DateTime.formatIso(
  DateTime.toUtc(DateTime.makeZonedUnsafe({ ...probeDay, hour: 9 }, localTime)),
);
const now = IsoDateTime.make("2026-07-01T12:00:00.000Z");
const probe = { from: { kind: "template", templateId: "probe" } } as const;

function layerForBots(baseDir: string, launches: ThreadLaunch.ThreadLaunchInput[]) {
  const projects = new Map<string, Project>();
  const projectsLayer = Layer.mock(ProjectService.ProjectService)({
    getByWorkspaceRoot: (workspaceRoot) =>
      Effect.sync(() => Option.fromNullishOr(projects.get(workspaceRoot))),
    bootstrap: ({ projectId, title, workspaceRoot }) =>
      Effect.sync(() => {
        const project = {
          id: projectId,
          title,
          workspaceRoot,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
          defaultModelSelection: null,
          scripts: [],
        };
        projects.set(workspaceRoot, project);
        return { project, created: true };
      }),
  });
  return Layer.merge(Contract.layer, ConversationPrompt.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.mock(ThreadLaunch.ThreadLaunchService)({
          launch: (input) =>
            Effect.sync(() => {
              launches.push(input);
              return { threadId: input.threadId!, resumed: false, projection: undefined as never };
            }),
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (id) =>
            Effect.sync(() => {
              const input = launches.find((launch) => launch.threadId === id);
              return input === undefined
                ? null
                : ({
                    id,
                    projectId: input.projectId,
                    deletedAt: null,
                    worktreePath: null,
                  } as OrchestrationV2ThreadShell);
            }),
        }),
      ),
    ),
    Layer.provideMerge(
      ManagedProjectFolders.layer.pipe(
        Layer.provide(projectsLayer),
        Layer.provide(
          Layer.mock(GitWorkflow.GitWorkflowService)({
            repositoryRoot: () => Effect.succeed(null),
          }),
        ),
      ),
    ),
    Layer.provide(GitVcsDriver.layer.pipe(Layer.provide(VcsProcess.layer))),
    Layer.provide(Layer.mock(ProviderInstanceRegistry)({ getInstance: () => Effect.undefined })),
    Layer.provideMerge(ServerConfig.layerTest(baseDir, baseDir)),
    Layer.provideMerge(ProcessRunner.layer),
  );
}

const withBotServices = <A, E, R>(
  body: Effect.Effect<A, E, R>,
  launches: ThreadLaunch.ThreadLaunchInput[] = [],
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "dd780-bots-" });
    return yield* body.pipe(Effect.provide(layerForBots(baseDir, launches)));
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

it.effect(
  "S1 copies the probe schedule disabled, preserves its switch and shows the next cron time",
  () =>
    Effect.gen(function* () {
      const registry = yield* Contract.BotRegistry;
      yield* TestClock.setTime(s1Start);
      const updates = yield* registry.subscribe().pipe(
        Stream.take(2),
        Stream.tap((items) => (items.length === 0 ? registry.create(probe, by) : Effect.void)),
        Stream.runCollect,
      );
      expect(updates[0]).toEqual([]);
      const first = updates[1]?.[0];
      if (!first) throw new Error("Missing probe");
      const second = yield* registry.create(probe, by);
      expect(first.avatar).not.toEqual(second.avatar);
      expect(first.credentialRefs).toEqual([]);
      expect(first.allowedTopics).toEqual(["refresh.activity", "refresh.inbox"]);
      expect(first.status).toBe("disabled");
      expect(first.schedules).toEqual([
        expect.objectContaining({
          cron: "0 9 * * *",
          prompt: "Run the Refresh Bot probe.",
          enabled: false,
          nextDueAt: null,
        }),
      ]);
      const [schedule] = first.schedules;
      const [otherSchedule] = second.schedules;
      expect(schedule!.id).not.toBe(otherSchedule!.id);

      yield* registry.setEnabled(first.id, true);
      const read = () =>
        registry.list().pipe(Effect.map((bots) => bots.find((bot) => bot.id === first.id)));
      expect(yield* read()).toMatchObject({
        status: "enabled",
        schedules: [
          {
            id: schedule!.id,
            enabled: false,
            nextDueAt: null,
          },
        ],
      });
      expect(
        yield* Effect.flip(registry.setScheduleEnabled(first.id, otherSchedule!.id, true)),
      ).toMatchObject({ _tag: "BotValidationError" });
      yield* registry.setScheduleEnabled(first.id, schedule!.id, true);
      expect(yield* read()).toMatchObject({
        status: "enabled",
        schedules: [{ id: schedule!.id, enabled: true, nextDueAt: s1NextDue }],
      });
      yield* registry.setEnabled(first.id, false);
      expect(yield* read()).toMatchObject({
        status: "disabled",
        schedules: [{ id: schedule!.id, enabled: true, nextDueAt: null }],
      });
      yield* registry.setEnabled(first.id, true);
      expect(yield* read()).toMatchObject({
        status: "enabled",
        schedules: [{ id: schedule!.id, enabled: true, nextDueAt: s1NextDue }],
      });
      yield* registry.setScheduleEnabled(first.id, schedule!.id, false);
      expect(yield* read()).toMatchObject({
        status: "enabled",
        schedules: [{ id: schedule!.id, enabled: false, nextDueAt: null }],
      });
    }).pipe(withBotServices),
);

it.effect(
  "S2 rejects deleting an enabled Bot and retains two Runs and existing memory after removal",
  () =>
    Effect.gen(function* () {
      const registry = yield* Contract.BotRegistry;
      const sql = yield* BotDatabase.BotDatabase;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const bot = yield* registry.create(probe, by);
      const home = yield* Contract.ensureBotHomeProject(bot.id, "Probe renamed");
      expect(home.projectId).toBe(bot.homeProjectId);
      const memory = path.join(home.homeDir, "MEMORY.md");
      expect(yield* fs.exists(path.join(home.homeDir, "memory"))).toBe(true);
      yield* fs.writeFileString(memory, "prior memory");
      yield* sql`
      INSERT INTO bot_runs (id, bot_id, trigger_json, started_at, status)
      VALUES ('first', ${bot.id}, '{"kind":"manual","by":"user"}', ${now}, 'succeeded'),
             ('second', ${bot.id}, '{"kind":"manual","by":"user"}', ${now}, 'errored')
    `;
      yield* registry.setEnabled(bot.id, true);
      const blocked = yield* Effect.flip(registry.remove(bot.id));
      expect(blocked).toMatchObject({ _tag: "BotStillEnabledError", botId: bot.id });
      expect(yield* registry.list()).toMatchObject([{ id: bot.id, status: "enabled" }]);

      yield* registry.setEnabled(bot.id, false);
      yield* registry.remove(bot.id);
      expect(yield* registry.list()).toEqual([]);
      expect(
        yield* sql`SELECT id, status FROM bot_runs WHERE bot_id = ${bot.id} ORDER BY id`,
      ).toEqual([
        { id: "first", status: "succeeded" },
        { id: "second", status: "errored" },
      ]);
      expect(yield* fs.readFileString(memory)).toBe("prior memory");
      expect(yield* Contract.ensureBotHomeProject(bot.id, "Probe")).toEqual(home);
    }).pipe(withBotServices),
);

it.effect(
  "S15 accepts GSC_TOKEN without reading its value and rejects a token without echoing it",
  () => {
    const messages: unknown[] = [];
    return Effect.gen(function* () {
      const registry = yield* Contract.BotRegistry;
      const sql = yield* BotDatabase.BotDatabase;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const token = "fixture:.actual/token=value";
      expect(Contract.parseCredentialRef("GSC_TOKEN")).toBe("GSC_TOKEN");
      expect(Contract.parseCredentialRef("GSC_TOKEN\n")).toMatchObject({
        _tag: "CredentialRefInvalid",
      });
      const bot = yield* registry.create({ ...probe, credentialRefs: ["GSC_TOKEN"] }, by);
      const rejected = yield* Effect.flip(
        registry.create({ ...probe, credentialRefs: ["GSC_TOKEN", token] }, by),
      );
      const update = yield* Effect.flip(registry.update(bot.id, { credentialRefs: [token] }));
      expect(rejected).toMatchObject({ _tag: "BotValidationError" });
      expect(update).toEqual(rejected);
      expect(String(rejected)).not.toContain(token);
      expect(yield* registry.list()).toMatchObject([{ id: bot.id, credentialRefs: ["GSC_TOKEN"] }]);
      expect(yield* sql`SELECT credential_refs_json FROM bots`).toEqual([
        { credential_refs_json: '["GSC_TOKEN"]' },
      ]);
      const files = (yield* fs.readDirectory(baseDir)).filter((file) =>
        file.startsWith("bots.sqlite"),
      );
      const storedBytes = yield* Effect.forEach(files, (file) =>
        fs.readFile(path.join(baseDir, file)),
      );
      const persisted = storedBytes.map((bytes) => new TextDecoder().decode(bytes)).join("");
      expect(persisted).not.toContain(token);
      expect(JSON.stringify(messages)).not.toContain(token);
    }).pipe(
      withBotServices,
      Effect.provide(
        Logger.layer([
          Logger.make(({ message }) => {
            messages.push(message);
          }),
        ]),
      ),
    );
  },
);

it.effect("rejects model providers outside Claude and Codex before provisioning a Bot", () =>
  Effect.gen(function* () {
    const registry = yield* Contract.BotRegistry;
    const bad = yield* Effect.flip(
      registry.create(
        {
          ...probe,
          modelSelection: { instanceId: ProviderInstanceId.make("devReplay"), model: "showcase" },
        },
        by,
      ),
    );
    expect(bad).toMatchObject({
      _tag: "BotValidationError",
      message: "This model is not supported for Bots.",
    });
    expect(yield* registry.list()).toEqual([]);
  }).pipe(withBotServices),
);

it.effect("validates a Bot's allowed topics using the TopicBus name format", () =>
  Effect.gen(function* () {
    const registry = yield* Contract.BotRegistry;
    const allowedTopics = ["example_team.daily-check.v2", "refresh.activity"];
    const bot = yield* registry.create({ ...probe, allowedTopics }, by);
    for (const topic of ["example", "Example.topic", "example..topic", "refresh.unreserved"]) {
      expect(yield* Effect.flip(registry.update(bot.id, { allowedTopics: [topic] }))).toMatchObject(
        { _tag: "BotValidationError" },
      );
    }
    expect(yield* registry.list()).toMatchObject([{ id: bot.id, allowedTopics }]);
  }).pipe(withBotServices),
);

it.effect("imports a Template independently of its source and versions fresh file contents", () =>
  Effect.gen(function* () {
    const templates = yield* Contract.TemplateLoader;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const processRunner = yield* ProcessRunner.ProcessRunner;
    const { baseDir } = yield* ServerConfig.ServerConfig;
    const git = (cwd: string, ...args: string[]) =>
      processRunner.run({ command: "git", cwd, args });
    const initializeRepo = Effect.fnUntraced(function* (cwd: string) {
      expect((yield* git(cwd, "init")).code).toBe(0);
      expect(
        (yield* git(
          cwd,
          "-c",
          "user.name=Template Fixture",
          "-c",
          "user.email=template@example.com",
          "commit",
          "--allow-empty",
          "--no-gpg-sign",
          "-m",
          "Template fixture",
        )).code,
      ).toBe(0);
    });
    yield* initializeRepo(baseDir);
    const source = yield* fs.makeTempDirectoryScoped({ prefix: "dd780-template-source-" });
    const manifest = {
      id: "example",
      displayName: "Example Bot",
      allowedTopics: ["example.topic"],
      defaultSchedules: [],
      credentialRefs: ["GSC_TOKEN"],
    };
    yield* fs.writeFileString(path.join(source, "template.json"), JSON.stringify(manifest));
    yield* fs.writeFileString(path.join(source, "soul.md"), "Example persona");
    yield* fs.writeFileString(path.join(source, "prompt.md"), "Initial prompt");
    yield* fs.makeDirectory(path.join(source, "skills"));
    yield* fs.writeFileString(path.join(source, "skills", "SKILL.md"), "First version");
    expect(yield* templates.importDir(source)).toEqual(manifest);
    yield* fs.remove(source, { recursive: true });
    expect((yield* templates.list()).map(({ id }) => id)).toEqual([
      "probe",
      "upstream-sync",
      "example",
    ]);
    const initial = yield* templates.load("example");
    expect(initial).toMatchObject({
      manifest,
      prompt: "Initial prompt",
      version: { kind: "digest" },
    });

    yield* fs.writeFileString(path.join(initial.dir, "skills", "SKILL.md"), "Second version");
    expect((yield* templates.load("example")).version).not.toEqual(initial.version);
    yield* initializeRepo(initial.dir);
    const head = yield* git(initial.dir, "rev-parse", "HEAD");
    expect((yield* templates.load("example")).version).toEqual({
      kind: "git",
      sha: head.stdout.trim(),
    });
    yield* fs.remove(path.join(initial.dir, "prompt.md"));
    expect(yield* Effect.flip(templates.load("example"))).toMatchObject({ _tag: "TemplateError" });
  }).pipe(withBotServices),
);

it.effect("S20/S21 preserve Bot identity when linking project threads", () => {
  const launches: ThreadLaunch.ThreadLaunchInput[] = [];
  return withBotServices(
    Effect.gen(function* () {
      const registry = yield* Contract.BotRegistry;
      const conversations = yield* Contract.BotConversations;
      const guard = yield* Contract.BotThreadGuard;
      const launcher = yield* ThreadLaunch.ThreadLaunchService;
      const owner = yield* registry.create({ ...create, name: "Fixture Bot" }, by);
      const other = yield* registry.create({ ...create, name: "Another Bot" }, by);
      const conversation = yield* conversations.open(owner.id);
      const conversationLaunch = launches[0]!;
      const handedTo = ThreadId.make("handed-to");
      yield* launcher.launch({ ...conversationLaunch, threadId: handedTo });
      expect(yield* guard.actingBot(conversation.threadId)).toBe(owner.id);
      expect(yield* Effect.flip(guard.check(owner.id, handedTo, "send"))).toMatchObject({
        _tag: "BotThreadNotLinkedError",
        threadId: handedTo,
      });
      const handoff = yield* guard.handTo(owner.id, handedTo, by);
      expect(handoff).toMatchObject({ botId: owner.id, threadId: handedTo, relation: "handed_to" });
      yield* guard.check(owner.id, handedTo, "send");
      expect(yield* guard.actingBot(handedTo)).toBeNull();
      expect(yield* guard.handTo(owner.id, handedTo, by)).toEqual(handoff);
      expect(yield* Effect.flip(guard.check(other.id, handedTo, "stop"))).toMatchObject({
        _tag: "BotThreadNotLinkedError",
      });
      const launched = yield* guard.recordLaunched(owner.id, threadId);
      expect(launched.relation).toBe("launched");
      expect(yield* guard.recordLaunched(owner.id, threadId)).toEqual(launched);
      expect(yield* guard.actingBot(threadId)).toBeNull();
      expect((yield* guard.handTo(owner.id, conversation.threadId, by)).relation).toBe(
        "conversation",
      );
    }),
    launches,
  );
});

it.effect(
  "S19 keeps one native Bot conversation and retains its home and memory after deletion",
  () => {
    const launches: ThreadLaunch.ThreadLaunchInput[] = [];
    return Effect.gen(function* () {
      const registry = yield* Contract.BotRegistry;
      const conversations = yield* Contract.BotConversations;
      const prompt = yield* ConversationPrompt.BotConversationPrompt;
      const nativeThreads = yield* ThreadManagement.ThreadManagementService;
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const bot = yield* registry.create(probe, by);
      const { homeDir, projectId } = yield* Contract.ensureBotHomeProject(bot.id, bot.name);
      expect(homeDir).toBe(path.join(baseDir, "bots", bot.id));
      expect(homeDir).not.toBe(baseDir);
      expect(projectId).toBe(bot.homeProjectId);
      expect(Contract.isBotHomeProject(projectId)).toBe(true);
      expect(Contract.isBotHomeProject(ProjectId.make("plain-project"))).toBe(false);

      const opened = yield* Effect.all([conversations.open(bot.id), conversations.open(bot.id)], {
        concurrency: "unbounded",
      });
      const id = opened[0].threadId;
      expect(opened).toEqual([
        { threadId: id, created: true },
        { threadId: id, created: false },
      ]);
      expect(yield* conversations.open(bot.id)).toEqual({ threadId: id, created: false });
      expect(launches).toEqual([
        expect.objectContaining({
          threadId: id,
          projectId,
          workspaceStrategy: { type: "root" },
        }),
      ]);
      expect(launches[0]?.initialMessage).toBeUndefined();
      expect(yield* registry.list()).toMatchObject([{ conversationThreadId: id }]);
      expect(yield* conversations.listForBot(bot.id)).toMatchObject([
        { botId: bot.id, threadId: id, relation: "conversation" },
      ]);

      const memory = path.join(homeDir, "MEMORY.md");
      const template = yield* (yield* Contract.TemplateLoader).load("probe");
      const firstPrompt = yield* prompt(id, 1);
      expect(firstPrompt).toContain(template.soul);
      expect(firstPrompt).toContain(template.prompt);
      expect(firstPrompt).toContain(memory);
      expect(yield* prompt(id, 2)).toBeUndefined();
      expect(yield* prompt(ThreadId.make("ordinary-thread"), 1)).toBeUndefined();
      yield* fs.writeFileString(memory, "Remember this.");

      yield* registry.setEnabled(bot.id, false);
      yield* registry.remove(bot.id);
      expect(yield* Effect.flip(conversations.open(bot.id))).toEqual(
        new BotDeletedError({ botId: bot.id }),
      );
      expect(yield* Effect.flip(prompt(id, 2))).toEqual(new BotDeletedError({ botId: bot.id }));
      expect(yield* fs.readFileString(memory)).toBe("Remember this.");
      expect(yield* fs.exists(path.join(homeDir, "memory"))).toBe(true);
      expect(yield* nativeThreads.getThreadShell(id)).toMatchObject({
        id,
        projectId,
        deletedAt: null,
      });
      expect(yield* conversations.listForBot(bot.id)).toMatchObject([{ threadId: id }]);
    }).pipe((effect) => withBotServices(effect, launches));
  },
);

const runSource = { kind: "bot_run", botId, botRunId: runId } as const;
const seedRun = Effect.fn("TopicBusTest.seedRun")(function* (allowedTopics: readonly string[]) {
  const sql = yield* BotDatabase.BotDatabase;
  yield* sql`
    INSERT INTO bots (id, name, avatar_json, home_project_id, model_selection_json,
      credential_refs_json, allowed_topics_json, source_json, status, created_by_json)
    VALUES (${botId}, 'Fixture', '{}', ${projectId}, '{}', '[]', ${JSON.stringify(allowedTopics)},
      '{"kind":"manual"}', 'enabled', '{"kind":"user"}')
  `;
  yield* sql`
    INSERT INTO bot_runs (id, bot_id, trigger_json, thread_id, started_at, status)
    VALUES (${runId}, ${botId}, '{"kind":"manual","by":"user"}', ${threadId},
      '2026-12-09T00:00:00.000Z', 'running')
  `;
});

// DD-786
it.effect("S13 atomically marks activity undone and publishes exactly one original message", () =>
  Effect.gen(function* () {
    const bus = yield* Contract.TopicBus;
    const desk = yield* Contract.BuiltInDesk;
    yield* seedRun(["refresh.activity"]);
    const undoneTopic = "refresh.activity.undone";
    const record = (payload: unknown, dedupeKey: string) =>
      bus.emit(runSource, { topic: "refresh.activity", payload, dedupeKey });
    const first = yield* record(
      {
        summary: "Changed a label",
        basis: "x".repeat(65_400),
        undo: { hint: "Restore the old label" },
      },
      "undoable",
    );
    const second = yield* bus.emit(
      { kind: "thread", threadId },
      {
        topic: "refresh.activity",
        payload: { summary: "Read a label", basis: "Requested by owner" },
      },
    );
    yield* bus.emit(by, { topic: "example.topic", payload: 1 });
    expect(yield* desk.listActivity({ botId, sourceKind: "bot_run" }, page)).toEqual([
      { message: first.message, undone: null },
    ]);
    expect(yield* desk.listActivity({}, { beforeSeq: second.message.seq, limit: 10 })).toEqual([
      { message: first.message, undone: null },
    ]);
    expect(yield* desk.listActivity({ topic: "example.topic" }, page)).toEqual([]);
    expect(yield* desk.listActivity({}, page)).toEqual([{ message: second.message, undone: null }]);

    const subscriber = yield* bus
      .subscribe(undoneTopic)
      .pipe(Stream.runHead, Effect.forkChild({ startImmediately: true }));
    const attempts = yield* Effect.all(
      [Effect.result(desk.undo(first.message.id)), Effect.result(desk.undo(first.message.id))],
      { concurrency: "unbounded" },
    );
    expect(attempts.filter(({ _tag }) => _tag === "Failure")).toEqual([
      expect.objectContaining({ failure: expect.objectContaining({ _tag: "AlreadyUndoneError" }) }),
    ]);
    const applied = attempts.find((attempt) => attempt._tag === "Success");
    expect(applied?.success).toMatchObject({ undone: { by: "user" }, message: first.message });
    expect(yield* desk.getActivity(first.message.id)).toEqual(applied?.success);
    expect(yield* Effect.flip(desk.undo(second.message.id))).toMatchObject({
      _tag: "NotUndoableError",
    });
    const notifications = yield* bus.read(undoneTopic, { limit: 10 });
    expect(notifications).toEqual([
      expect.objectContaining({
        source: { kind: "host" },
        dedupeKey: first.message.id,
        payload: applied?.success,
      }),
    ]);
    expect(Buffer.byteLength(JSON.stringify(notifications[0]?.payload))).toBeGreaterThan(64 * 1024);
    expect(yield* Fiber.join(subscriber)).toEqual(Option.some(notifications[0]));
  }).pipe(withBotServices),
);

it.effect("S17 evaluates all probe steps and names an independently failed memory check", () =>
  Effect.gen(function* () {
    const sql = yield* BotDatabase.BotDatabase;
    const bus = yield* Contract.TopicBus;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const activeRun = (id: BotRun["id"], botId: BotId): BotRun => ({
      id,
      botId,
      trigger: { kind: "manual", by: "user" },
      input: null,
      threadId,
      templateVersion: null,
      startedAt: now,
      startReceivedAt: now,
      finishReceivedAt: null,
      endedAt: null,
      outcome: { status: "running" },
      outputCount: 0,
    });
    const runFixture = (id: BotRun["id"], appendMemory: boolean) => {
      const provider = Layer.mock(Contract.BotRunService)({
        trigger: (botId) =>
          Effect.gen(function* () {
            yield* sql`
            INSERT INTO bot_runs (id, bot_id, trigger_json, started_at, status)
            VALUES (${id}, ${botId}, '{"kind":"manual","by":"user"}', ${now}, 'running')
          `.pipe(Effect.orDie);
            return activeRun(id, botId);
          }),
        awaitOutcome: (id) =>
          Effect.gen(function* () {
            const [row] = yield* sql<{ bot_id: BotId }>`
            SELECT bot_id FROM bot_runs WHERE id = ${id}
          `;
            const botId = row!.bot_id;
            const source = { kind: "bot_run", botRunId: id, botId } as const;
            const { homeDir } = yield* folders.ensureBotHomeProject(botId, "Probe");
            if (appendMemory) {
              yield* fs.writeFileString(
                path.join(homeDir, "MEMORY.md"),
                `2026-07-01 refresh probe ${id}\n`,
                {
                  flag: "a",
                },
              );
            }
            const message = {
              topic: "refresh.activity",
              dedupeKey: id,
              payload: { summary: "Probe fixture", basis: "Test", undo: { hint: "Fixture only" } },
            };
            const first = yield* bus.emit(source, message);
            const replayed = yield* bus.emit(source, message);
            yield* bus.emit(source, {
              topic: "refresh.inbox",
              dedupeKey: id,
              payload: {
                title: "Probe fixture",
                detail: "Test",
                basis: "Test",
                proposedAction: "None",
              },
            });
            yield* sql`UPDATE bot_runs SET status = 'succeeded' WHERE id = ${id}`;
            return {
              ...activeRun(id, botId),
              outcome: {
                status: "succeeded" as const,
                summary: `refresh-probe ${id} ${first.message.id} ${replayed.message.id} ${replayed.duplicate}`,
              },
              endedAt: now,
            };
          }).pipe(Effect.orDie),
      });
      return BotProbe.run(1).pipe(Effect.provide(provider));
    };

    const output: string[] = [];
    const print = (report: Parameters<typeof printProbeReport>[0]) =>
      printProbeReport(report).pipe(
        Effect.provideService(Console.Console, {
          ...console,
          log: (line: unknown) => {
            output.push(String(line));
          },
        }),
      );
    expect(
      yield* Effect.exit(print(yield* runFixture(BotRunId.make("passing"), true))),
    ).toMatchObject({ _tag: "Success" });
    expect(output).toEqual([
      "PASS Run succeeded",
      "PASS REFRESH_BOT_RUN_ID",
      "PASS MEMORY.md appended one dated entry",
      "PASS refresh.activity has one Run message",
      "PASS refresh.inbox has one Run message",
      "PASS Repeated emit persisted one message",
      "PASS Activity undo emitted one notification",
      "PASS Emit after Run end was rejected",
    ]);
    output.length = 0;
    const failure = yield* Effect.flip(print(yield* runFixture(BotRunId.make("failing"), false)));
    expect(failure.message).toContain("MEMORY.md appended one dated entry");
    expect(output.filter((line) => line.startsWith("FAIL "))).toEqual([
      "FAIL MEMORY.md appended one dated entry",
    ]);
  }).pipe(withBotServices),
);

// DD-781
it.effect(
  "S10 deduplicates sequential and concurrent emits, and subscribes only to live commits",
  () =>
    Effect.gen(function* () {
      yield* seedRun([topic, "other.topic"]);
      const bus = yield* Contract.TopicBus;
      const first = yield* bus.emit(runSource, { topic, payload: 1, dedupeKey: "sequential" });
      expect(first.duplicate).toBe(false);
      expect(yield* bus.emit(runSource, { topic, payload: 2, dedupeKey: "sequential" })).toEqual({
        message: first.message,
        duplicate: true,
      });

      const raced = yield* Effect.forEach(
        Array.from({ length: 10 }, (_, payload) => payload),
        (payload) => bus.emit(runSource, { topic, payload, dedupeKey: "concurrent" }),
        { concurrency: "unbounded" },
      );
      const inserted = raced.filter(({ duplicate }) => !duplicate);
      expect(inserted).toHaveLength(1);
      const concurrent = inserted[0]!.message;
      expect(raced.map(({ message }) => message)).toEqual(
        Array.from({ length: 10 }, () => concurrent),
      );
      expect(concurrent.seq).toBeGreaterThan(first.message.seq);
      expect(yield* bus.read(topic, { limit: 10 })).toEqual([first.message, concurrent]);
      expect(yield* bus.read(topic, { afterSeq: first.message.seq, limit: 1 })).toEqual([
        concurrent,
      ]);

      const subscriber = yield* bus.subscribe(topic).pipe(
        Stream.tap((message) =>
          bus
            .read(topic, { afterSeq: concurrent.seq, limit: 10 })
            .pipe(
              Effect.tap((history) => Effect.sync(() => expect(history).toContainEqual(message))),
            ),
        ),
        Stream.runHead,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* bus.emit(runSource, { topic, payload: 3, dedupeKey: "sequential" });
      const otherTopic = yield* bus.emit(runSource, {
        topic: "other.topic",
        payload: 3,
        dedupeKey: "sequential",
      });
      expect(otherTopic.duplicate).toBe(false);
      const live = yield* bus.emit(runSource, { topic, payload: 4, dedupeKey: "live" });
      expect(yield* Fiber.join(subscriber)).toEqual(Option.some(live.message));
      const otherSource = yield* bus.emit(by, { topic, payload: 5, dedupeKey: "sequential" });
      expect(otherSource.duplicate).toBe(false);
    }).pipe(withBotServices),
);

it.effect(
  "S12 allows only the Bot's configured topics and reserves internal topics for the host",
  () =>
    Effect.gen(function* () {
      yield* seedRun(["refresh.activity", "refresh.inbox"]);
      const sql = yield* BotDatabase.BotDatabase;
      const bus = yield* Contract.TopicBus;
      const finding = "vos.health.finding";
      const reserved = ["refresh.activity.undone", "refresh.secret"];

      for (const denied of [finding, ...reserved]) {
        expect(
          yield* Effect.flip(bus.emit(runSource, { topic: denied, payload: null })),
        ).toMatchObject({
          _tag: "TopicNotAllowedError",
          topic: denied,
        });
        expect(yield* bus.read(denied, page)).toEqual([]);
      }

      yield* sql`
      UPDATE bots SET allowed_topics_json = ${JSON.stringify([finding, ...reserved])} WHERE id = ${botId}
    `;
      expect((yield* bus.emit(runSource, { topic: finding, payload: null })).duplicate).toBe(false);
      for (const denied of reserved) {
        expect(
          yield* Effect.flip(bus.emit(runSource, { topic: denied, payload: null })),
        ).toMatchObject({
          _tag: "TopicNotAllowedError",
        });
        expect(yield* Effect.flip(bus.emit(by, { topic: denied, payload: null }))).toMatchObject({
          _tag: "TopicNotAllowedError",
        });
      }
      const notification = yield* bus.emit(
        { kind: "host" },
        {
          topic: "refresh.activity.undone",
          payload: { by: "user" },
        },
      );
      expect(yield* bus.read("refresh.activity.undone", page)).toEqual([notification.message]);
    }).pipe(withBotServices),
);

it.effect("S17 counts a Run output once when canonical JSON is emitted again", () =>
  Effect.gen(function* () {
    yield* seedRun([topic]);
    const sql = yield* BotDatabase.BotDatabase;
    const bus = yield* Contract.TopicBus;
    const first = yield* bus.emit(runSource, { topic, payload: { b: [2, 3], a: 1 } });
    expect(yield* bus.emit(runSource, { topic, payload: { a: 1, b: [2, 3] } })).toEqual({
      message: first.message,
      duplicate: true,
    });
    expect(yield* bus.read(topic, { limit: 2 })).toEqual([first.message]);
    expect(yield* sql`SELECT output_count FROM bot_runs WHERE id = ${runId}`).toEqual([
      { output_count: 1 },
    ]);
  }).pipe(withBotServices),
);

it.effect("validates the JSON byte limit and Desk payload schemas before storing messages", () =>
  Effect.gen(function* () {
    const bus = yield* Contract.TopicBus;
    const activity = "refresh.activity";
    const inbox = "refresh.inbox";
    const utf8Limit = "é".repeat(32_767);
    for (const [name, payload] of [
      [topic, { invalid: undefined }],
      [topic, `${utf8Limit}é`],
      [activity, { summary: "Updated", undo: { hint: "Restore" } }],
      [inbox, { title: "Choose", detail: "Details", basis: "Evidence" }],
    ] as const) {
      expect(yield* Effect.flip(bus.emit(by, { topic: name, payload }))).toMatchObject({
        _tag: "PayloadInvalidError",
      });
      expect(yield* bus.read(name, page)).toEqual([]);
    }
    expect((yield* bus.emit(by, { topic, payload: utf8Limit })).message.payload).toBe(utf8Limit);
    expect(
      (yield* bus.emit(by, { topic: activity, payload: { summary: "Updated", basis: "Evidence" } }))
        .duplicate,
    ).toBe(false);
    expect(
      (yield* bus.emit(by, {
        topic: inbox,
        payload: {
          title: "Choose",
          detail: "Details",
          basis: "Evidence",
          proposedAction: "Accept",
        },
      })).duplicate,
    ).toBe(false);
  }).pipe(withBotServices),
);

it("reserves authorization for Bot RPC writes before handlers ship", () => {
  expect(clientRpcRequiredScopes(WS_METHODS.botsOpenConversation, { botId })).toEqual([
    AuthOrchestrationOperateScope,
  ]);
  expect(clientRpcRequiredScopes(WS_METHODS.botInboxDecide, { kind: "adopted" })).toEqual([
    AuthOrchestrationOperateScope,
  ]);
  expect(clientRpcRequiredScopes(WS_METHODS.botTemplatesImport, { dir: "/templates" })).toEqual([
    AuthSettingsWriteScope,
  ]);
  expect(clientRpcRequiredScopes(WS_METHODS.botsList, {})).toEqual([]);
});
