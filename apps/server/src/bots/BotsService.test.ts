/* oxlint-disable effecttsgo/node-builtin-import -- test writes workflow files and temp project directories on disk */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  GuestMessageId,
  GuestShareId,
  MessageId,
  NodeId,
  type OrchestrationV2ServerCommand,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  type ServerProvider,
  type ServerSettings as ServerSettingsType,
  ThreadId,
  TurnItemId,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as RpcTest from "effect/rpc/RpcTest";

import { dayOf, projectTag } from "../../../../fork/workflows/lib/bot.mjs";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import { ClaudeManagedMcpConfig } from "../fork/claudeMcpWall.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import WorkflowsMigration from "../persistence/Migrations/110_Workflows.ts";
import WorkflowSkippedRunsMigration from "../persistence/Migrations/113_WorkflowSkippedRuns.ts";
import WorkflowRunTagsMigration from "../persistence/Migrations/115_WorkflowRunTags.ts";
import WorkflowMailSenderMigration from "../persistence/Migrations/117_WorkflowMailSender.ts";
import WorkflowPoolsMigration from "../persistence/Migrations/118_WorkflowPools.ts";
import WorkflowRunSubjectMigration from "../persistence/Migrations/119_WorkflowRunSubject.ts";
import WorkflowOpenedRunReceiptsMigration from "../persistence/Migrations/122_WorkflowOpenedRunReceipts.ts";
import WorkflowRunTagIndexMigration from "../persistence/Migrations/123_WorkflowRunTagIndex.ts";
import WorkflowRunResultPreviewsMigration from "../persistence/Migrations/131_WorkflowRunResultPreviews.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkflowRuntime from "../workflows/WorkflowRuntime.ts";
import * as Workflows from "../workflows/Workflows.ts";
import * as WorkflowThreads from "../workflows/WorkflowThreads.ts";
import * as BotsService from "./BotsService.ts";
import * as BotMemory from "../fork/botMemory.ts";
import * as KeeperlessRoomGuard from "./keeperlessRoomGuard.ts";

const PROJECT_A = "/tmp/bots-service-project-a";
const PROJECT_B = "/tmp/bots-service-project-b";

const setup = Effect.fn("botsServiceTest.setup")(function* (options?: {
  readonly workflowsEnabled?: boolean;
  readonly mcpServers?: ServerSettingsType["mcpServers"];
  readonly definitions?: ReadonlyArray<string>;
  readonly failOnDispatch?: (command: OrchestrationV2ServerCommand) => boolean;
  readonly onDispatch?: (command: OrchestrationV2ServerCommand) => Effect.Effect<void>;
  readonly failOnStart?: boolean;
  readonly failOnPost?: boolean;
  readonly failSettleCommit?: boolean;
  // Runs once the room-settling transaction has committed, before openRoom goes on.
  readonly afterSettleCommit?: Effect.Effect<void>;
  // Likewise once the room-claiming transaction has committed.
  readonly afterClaimCommit?: Effect.Effect<void>;
  readonly recordSqlQueries?: Array<string>;
  // The keys each SELECT returned, when queries are recorded.
  readonly recordSqlRowKeys?: Array<string>;
  readonly threadShells?: (
    threadId: ThreadId,
  ) => Effect.Effect<
    { readonly deletedAt: DateTime.Utc | null } | null,
    Orchestrator.OrchestratorProjectionError
  >;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly providerInstances?: ServerSettingsType["providerInstances"];
  readonly activeRuns?: ReadonlyArray<{
    readonly runId: string;
    readonly title: string;
    readonly status: "running" | "waiting" | "paused";
    readonly tags: ReadonlyArray<string>;
  }>;
}) {
  const dir = yield* Effect.acquireRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "bots-svc-"))),
    (path) => Effect.sync(() => NodeFS.rmSync(path, { recursive: true, force: true })),
  );
  const database = NodeSqliteClient.layer({ filename: NodePath.join(dir, "state.sqlite") });
  yield* Effect.provide(
    Effect.andThen(WorkflowsMigration, WorkflowSkippedRunsMigration).pipe(
      Effect.andThen(WorkflowRunTagsMigration),
      Effect.andThen(WorkflowMailSenderMigration),
      Effect.andThen(WorkflowPoolsMigration),
      Effect.andThen(WorkflowRunSubjectMigration),
      Effect.andThen(WorkflowOpenedRunReceiptsMigration),
      Effect.andThen(WorkflowRunTagIndexMigration),
      Effect.andThen(WorkflowRunResultPreviewsMigration),
    ),
    database,
  );

  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const startedWorkflows: Array<{
    readonly workflow: string;
    readonly input: unknown;
    readonly idempotencyKey: string;
  }> = [];
  const postedMessages: Array<WorkflowThreads.WorkflowThreadPostInput> = [];
  const getByWorkspaceRootCalls: Array<string> = [];
  const deletedThreadIds = new Set<string>();

  const mockThreads = Layer.mock(ThreadManagement.ThreadManagementService)({
    dispatch: (command) =>
      Effect.gen(function* () {
        if (options?.onDispatch !== undefined) yield* options.onDispatch(command);
        dispatched.push(command);
        if (options?.failOnDispatch?.(command)) {
          return yield* new Orchestrator.OrchestratorCommandRejectedError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "simulated dispatch failure",
          });
        }
        return { sequence: dispatched.length, storedEvents: [] };
      }),
    getThreadShell: (threadId) =>
      options?.threadShells !== undefined
        ? (options.threadShells(threadId) as never)
        : Effect.succeed(
            deletedThreadIds.has(threadId)
              ? ({ id: threadId, deletedAt: "2026-12-10T00:00:00.000Z" } as never)
              : ({ id: threadId, deletedAt: null } as never),
          ),
  });

  const mockWorkflowThreads = Layer.succeed(
    WorkflowThreads.WorkflowThreads,
    WorkflowThreads.WorkflowThreads.of({
      usage: () => Effect.die("unused"),
      post: (input) =>
        options?.failOnPost
          ? Effect.fail(new WorkflowThreads.WorkflowThreadError({ reason: "post failed" }))
          : Effect.sync(() => {
              postedMessages.push(input);
            }),
      provider: () => Effect.succeed(null),
    }),
  );

  const runsByKey = new Map<string, { readonly runId: string; readonly input: unknown }>();
  const mockWorkflows = Layer.succeed(Workflows.Workflows, {
    ...Workflows.disabled,
    start: (workflow, input, opts) =>
      Effect.gen(function* () {
        if (options?.failOnStart) {
          return yield* new Workflows.WorkflowInputError({ problem: "workflow start failed" });
        }
        const key = `${workflow}:${opts.idempotencyKey}`;
        const existing = runsByKey.get(key);
        if (existing !== undefined) return { runId: existing.runId };
        startedWorkflows.push({ workflow, input, idempotencyKey: opts.idempotencyKey });
        const runId = `room-run-${startedWorkflows.length}`;
        runsByKey.set(key, { runId, input });
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT OR IGNORE INTO workflow_runs (
            run_id, workflow, version, engine_tag, idempotency_key,
            status, title, input_json, started_at, updated_at
          ) VALUES (
            ${runId}, ${workflow}, ${2}, ${`${workflow}@2`}, ${opts.idempotencyKey},
            ${"running"}, ${"Room"}, ${JSON.stringify(input)}, ${"2026-12-09T10:00:00.000Z"}, ${"2026-12-09T10:00:00.000Z"}
          )
        `.pipe(Effect.orDie);
        return { runId };
      }).pipe(Effect.provide(database.pipe(Layer.orDie))),
    list: (filter) =>
      Effect.sync(() =>
        (options?.activeRuns ?? [])
          .filter(
            (run) =>
              (filter?.status === undefined || run.status === filter.status) &&
              (filter?.tag === undefined || run.tags.includes(filter.tag)),
          )
          .map((run) => ({
            runId: run.runId,
            workflow: "bot",
            version: 3,
            title: run.title,
            status: run.status,
            detail: null,
            result: null,
            pauses: 0,
            retired: false,
            resumesAt: null,
            parentRunId: null,
            parentStep: null,
            tags: run.tags,
            startedAt: "2026-12-09T10:00:00.000Z",
            updatedAt: "2026-12-09T10:01:00.000Z",
            endedAt: null,
          })),
      ),
  });

  const registered = options?.definitions ?? ["bot@3", "room@2", "room-open@1"];
  const mockDefinitions = Layer.succeed(
    WorkflowRuntime.WorkflowDefinitions,
    WorkflowRuntime.WorkflowDefinitions.of({
      read: Effect.succeed({
        directory: dir,
        single: false,
        files: [
          {
            name: "bot.ts",
            source: "",
            workflows: registered,
            problems: [],
          },
        ],
        problems: [],
        revision: 1,
        problem: null,
      }),
      save: () => Effect.succeed({ changed: false, problems: [] }),
      remove: () => Effect.succeed({ changed: false, problems: [] }),
    }),
  );

  const mockProjects = Layer.mock(ProjectService.ProjectService)({
    listShells: () =>
      Effect.succeed([
        {
          id: ProjectId.make("proj-a"),
          title: "Project A",
          workspaceRoot: PROJECT_A,
          deletedAt: null,
        } as never,
        {
          id: ProjectId.make("proj-b"),
          title: "Project B",
          workspaceRoot: PROJECT_B,
          deletedAt: null,
        } as never,
      ]),
    getByWorkspaceRoot: (workspaceRoot) => {
      getByWorkspaceRootCalls.push(workspaceRoot);
      const normalized = normalizeProjectPathForComparison(workspaceRoot);
      return Effect.succeed(
        normalized === normalizeProjectPathForComparison(PROJECT_A)
          ? Option.some({
              id: ProjectId.make("proj-a"),
              title: "Project A",
              workspaceRoot: PROJECT_A,
            } as never)
          : normalized === normalizeProjectPathForComparison(PROJECT_B)
            ? Option.some({
                id: ProjectId.make("proj-b"),
                title: "Project B",
                workspaceRoot: PROJECT_B,
              } as never)
            : Option.none(),
      );
    },
  });

  const defaultProviders: ReadonlyArray<ServerProvider> = [
    {
      driver: ProviderDriverKind.make("claudeAgent"),
      instanceId: ProviderInstanceId.make("claudeAgent"),
      displayName: "Claude Code",
      enabled: true,
      installed: true,
      status: "ready",
      models: [{ slug: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" }],
    } as never,
    {
      driver: ProviderDriverKind.make("antigravity"),
      instanceId: ProviderInstanceId.make("antigravity"),
      displayName: "Antigravity",
      enabled: true,
      installed: true,
      status: "ready",
      models: [{ slug: "gemini-3-pro", name: "Gemini 3 Pro" }],
    } as never,
    {
      driver: ProviderDriverKind.make("codex"),
      instanceId: ProviderInstanceId.make("codex"),
      displayName: "Codex",
      enabled: true,
      installed: true,
      status: "ready",
      models: [{ slug: "gpt-5", name: "GPT-5" }],
    } as never,
  ];
  const mockProviders = Layer.mock(ProviderRegistry.ProviderRegistry)({
    getProviders: Effect.succeed(options?.providers ?? defaultProviders),
  });

  const mockSettings = Layer.mock(ServerSettings.ServerSettingsService)({
    getSettings: Effect.succeed({
      ...DEFAULT_SERVER_SETTINGS,
      workflowsEnabled: options?.workflowsEnabled ?? true,
      ...(options?.providerInstances !== undefined
        ? { providerInstances: options.providerInstances }
        : {}),
      ...(options?.mcpServers !== undefined ? { mcpServers: options.mcpServers } : {}),
    }),
  });

  const effectiveDatabase =
    options?.failSettleCommit ||
    options?.afterSettleCommit !== undefined ||
    options?.afterClaimCommit !== undefined ||
    options?.recordSqlQueries !== undefined
      ? Layer.effect(
          SqlClient.SqlClient,
          Effect.gen(function* () {
            const real = yield* SqlClient.SqlClient;
            let txCount = 0;
            return new Proxy(real, {
              apply(target, thisArg, argArray) {
                const first = argArray[0];
                if (options?.recordSqlQueries !== undefined && Array.isArray(first)) {
                  options.recordSqlQueries.push(first.join("?"));
                }
                const statement = Reflect.apply(target, thisArg, argArray);
                const rowKeys = options?.recordSqlRowKeys;
                return rowKeys !== undefined &&
                  Array.isArray(first) &&
                  first.join("?").includes("SELECT")
                  ? Effect.tap(
                      statement as Effect.Effect<ReadonlyArray<{ readonly key?: unknown }>>,
                      (rows) =>
                        Effect.sync(() => {
                          for (const row of rows)
                            if (typeof row.key === "string") rowKeys.push(row.key);
                        }),
                    )
                  : statement;
              },
              get(target, prop, receiver) {
                const afterSettle = options?.afterSettleCommit;
                const afterClaim = options?.afterClaimCommit;
                if (
                  prop === "withTransaction" &&
                  (afterSettle !== undefined || afterClaim !== undefined)
                ) {
                  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                    Effect.suspend(() => {
                      txCount += 1;
                      const committed = target.withTransaction(effect);
                      const after =
                        txCount === 1 ? afterClaim : txCount === 2 ? afterSettle : undefined;
                      return after === undefined ? committed : Effect.tap(committed, () => after);
                    });
                }
                if (prop === "withTransaction" && options?.failSettleCommit) {
                  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                    Effect.suspend(() => {
                      txCount += 1;
                      const failAfterBody = txCount === 2;
                      return target.withTransaction(
                        failAfterBody
                          ? effect.pipe(
                              Effect.andThen(
                                Effect.fail(
                                  new SqlError.SqlError({
                                    reason: new SqlError.UnknownError({
                                      cause: "simulated commit failure",
                                      message: "simulated commit failure",
                                    }),
                                  }),
                                ),
                              ),
                            )
                          : effect,
                      );
                    });
                }
                return Reflect.get(target, prop, receiver);
              },
            });
          }),
        ).pipe(Layer.provide(database))
      : database;

  const baseLayer = Layer.mergeAll(
    effectiveDatabase,
    mockThreads,
    mockWorkflowThreads,
    mockWorkflows,
    mockDefinitions,
    mockProjects,
    mockProviders,
    mockSettings,
    NodeCrypto.layer,
  );
  const fullLayer = Layer.mergeAll(
    baseLayer,
    BotsService.layer.pipe(Layer.provide(baseLayer)),
    KeeperlessRoomGuard.layer.pipe(Layer.provide(database)),
  );

  return {
    fullLayer,
    dispatched,
    startedWorkflows,
    postedMessages,
    getByWorkspaceRootCalls,
    deletedThreadIds,
  };
});

describe("BotsService", () => {
  it.effect(
    "a bot's generation is set when it is created, kept on edits, and new after delete and recreate",
    () =>
      Effect.gen(function* () {
        const { fullLayer } = yield* setup();
        yield* Effect.gen(function* () {
          const bots = yield* BotsService.BotsService;
          const sql = yield* SqlClient.SqlClient;
          const generation = sql<{ readonly value_json: string }>`
          SELECT value_json FROM workflow_store WHERE key = ${"bots/docs/generation"}
        `.pipe(
            Effect.map((rows) => (rows[0] === undefined ? null : JSON.parse(rows[0].value_json))),
          );
          const record = (instructions: string) => ({
            name: "docs",
            record: {
              project: PROJECT_A,
              agent: { instanceId: "claudeAgent", model: "claude-sonnet-4-5", ceiling: true },
              instructions,
            },
          });

          yield* bots.set(record("Keep docs accurate."));
          const first = yield* generation;
          assert.isString(first, "creating the bot stamps a generation");

          yield* bots.set(record("Keep docs accurate, and short."));
          assert.strictEqual(yield* generation, first, "an edit keeps the generation");

          yield* bots.delete({ project: PROJECT_A, name: "docs" });
          assert.isNull(yield* generation, "deleting the bot removes it");

          yield* bots.set(record("Keep docs accurate."));
          const recreated = yield* generation;
          assert.isString(recreated);
          assert.notStrictEqual(recreated, first, "a recreated bot is a new generation");
        }).pipe(Effect.provide(fullLayer));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "bots.set refuses a tool server the project doesn't have, or has off, and keeps one it does, on Claude Code too",
    () =>
      Effect.gen(function* () {
        const { fullLayer } = yield* setup({
          mcpServers: {
            github: { enabled: true, transport: { type: "stdio", command: "github-mcp" } },
            mail: { enabled: false, transport: { type: "stdio", command: "mail-mcp" } },
          } as never,
          providers: [
            {
              driver: ProviderDriverKind.make("claudeAgent"),
              instanceId: ProviderInstanceId.make("claudeAgent"),
              displayName: "Claude Code",
              enabled: true,
              installed: true,
              status: "ready",
              models: [{ slug: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" }],
            } as never,
            {
              driver: ProviderDriverKind.make("acpRegistry"),
              instanceId: ProviderInstanceId.make("my-inv"),
              displayName: "Invincible-Agent",
              enabled: true,
              installed: true,
              status: "ready",
              models: [{ slug: "m1", name: "M1" }],
            } as never,
          ],
          providerInstances: {
            [ProviderInstanceId.make("my-inv")]: {
              driver: ProviderDriverKind.make("acpRegistry"),
              config: { agentId: "invincible-agent" },
            },
          },
        });
        yield* Effect.gen(function* () {
          const bots = yield* BotsService.BotsService;
          const record = (mcp: ReadonlyArray<string>, instanceId = "my-inv", model = "m1") => ({
            project: PROJECT_A,
            agent: { instanceId, model, ceiling: true },
            instructions: "Keep the docs right.",
            tools: { mcp },
          });
          // Claude Code holds the wall too: strict MCP config and a hook that denies servers T3 didn't pass.
          const onClaude = {
            name: "docs",
            record: record(["github"], "claudeAgent", "claude-sonnet-4-5"),
          };
          const claude = yield* bots
            .set(onClaude)
            .pipe(Effect.provideService(ClaudeManagedMcpConfig, () => false));
          assert.deepStrictEqual(claude.bot.tools, { mcp: ["github"] });
          // But not on a host whose administrator-managed MCP config forbids the strict config the wall needs.
          const managed = yield* Effect.flip(
            bots.set(onClaude).pipe(Effect.provideService(ClaudeManagedMcpConfig, () => true)),
          );
          assert.include(managed.message, "tools can't be enforced");
          assert.include(managed.message, "managed-mcp.json");
          const unknown = yield* Effect.flip(bots.set({ name: "docs", record: record(["drive"]) }));
          assert.include(unknown.message, "drive");
          const off = yield* Effect.flip(bots.set({ name: "docs", record: record(["mail"]) }));
          assert.include(off.message, "mail");
          const saved = yield* bots.set({ name: "docs", record: record(["github"]) });
          assert.deepStrictEqual(saved.bot.tools, { mcp: ["github"] });
          const listed = yield* bots.list({ project: PROJECT_A });
          assert.deepStrictEqual(listed.bots[0]?.record?.tools, { mcp: ["github"] });
        }).pipe(Effect.provide(fullLayer));
      }),
  );

  it.effect(
    "bots.set keeps a record's machine pin and runsOn, and a record without them stays auto",
    () =>
      Effect.gen(function* () {
        const { fullLayer } = yield* setup({
          providers: [
            {
              driver: ProviderDriverKind.make("acpRegistry"),
              instanceId: ProviderInstanceId.make("my-inv"),
              displayName: "Invincible-Agent",
              enabled: true,
              installed: true,
              status: "ready",
              models: [{ slug: "m1", name: "M1" }],
            } as never,
          ],
          providerInstances: {
            [ProviderInstanceId.make("my-inv")]: {
              driver: ProviderDriverKind.make("acpRegistry"),
              config: { agentId: "invincible-agent" },
            },
          },
        });
        yield* Effect.gen(function* () {
          const bots = yield* BotsService.BotsService;
          const record = {
            project: PROJECT_A,
            agent: { instanceId: "my-inv", model: "m1", ceiling: true },
            instructions: "Keep the docs right.",
          };
          const pinned = yield* bots.set({
            name: "docs",
            record: { ...record, machine: "environment-mac", runsOn: "macos" },
          });
          assert.include(pinned.bot, { machine: "environment-mac", runsOn: "macos" });
          const listed = yield* bots.list({ project: PROJECT_A });
          assert.include(listed.bots[0]?.record, { machine: "environment-mac", runsOn: "macos" });
          // A pull request pinned to a linked machine names it in pushFrom, whose accounts push it: kept when it does.
          const unacknowledged = yield* Effect.flip(
            bots.set({
              name: "docs",
              record: { ...record, deliver: "pr", machine: "environment-mac" },
            }),
          );
          assert.include(unacknowledged.message, '"pushFrom": "environment-mac"');
          const acknowledged = yield* bots.set({
            name: "docs",
            record: {
              ...record,
              deliver: "pr",
              machine: "environment-mac",
              pushFrom: "environment-mac",
            },
          });
          assert.include(acknowledged.bot, { pushFrom: "environment-mac" });
          // Saved again without them, it's back to auto on any platform.
          const auto = yield* bots.set({ name: "docs", record });
          assert.notProperty(auto.bot, "machine");
          assert.notProperty(auto.bot, "runsOn");
        }).pipe(Effect.provide(fullLayer));
      }),
  );

  it.effect(
    "bots.set refuses an edit made from a revision the bot has moved past, and one with no revision still saves",
    () =>
      Effect.gen(function* () {
        const { fullLayer } = yield* setup();
        yield* Effect.gen(function* () {
          const bots = yield* BotsService.BotsService;
          const record = (instructions: string) => ({
            project: PROJECT_A,
            agent: { instanceId: "claudeAgent", model: "claude-sonnet-4-5", ceiling: true },
            instructions,
          });
          const revision = (listed: {
            readonly bots: ReadonlyArray<{ readonly revision?: string | undefined }>;
          }) => listed.bots[0]?.revision;
          yield* bots.set({ name: "docs", record: record("First.") });
          const opened = revision(yield* bots.list({ project: PROJECT_A }));
          assert.isString(opened);

          // Someone else saves first; the edit opened before it is refused, and theirs stays.
          yield* bots.set({ name: "docs", record: record("Theirs."), expectedRevision: opened });
          const stale = yield* Effect.flip(
            bots.set({ name: "docs", record: record("Mine."), expectedRevision: opened }),
          );
          assert.include(stale.message, "changed since you opened it");
          assert.strictEqual(stale.stale, true);
          const after = yield* bots.list({ project: PROJECT_A });
          assert.strictEqual(after.bots[0]?.record?.instructions, "Theirs.");
          assert.notStrictEqual(revision(after), opened);

          // A client that sends no revision (an older one) saves as before.
          yield* bots.set({ name: "docs", record: record("Older client.") });
          // A bot deleted since it was opened is refused too, rather than recreated.
          const beforeDelete = revision(yield* bots.list({ project: PROJECT_A }));
          yield* bots.delete({ project: PROJECT_A, name: "docs" });
          const gone = yield* Effect.flip(
            bots.set({ name: "docs", record: record("Mine."), expectedRevision: beforeDelete }),
          );
          assert.strictEqual(gone.stale, true);

          // Recreated with the very same settings, it's still another bot: the old editor's revision doesn't fit it.
          yield* bots.set({ name: "docs", record: record("Older client.") });
          const recreated = revision(yield* bots.list({ project: PROJECT_A }));
          assert.notStrictEqual(recreated, beforeDelete);
          const otherBot = yield* Effect.flip(
            bots.set({ name: "docs", record: record("Mine."), expectedRevision: beforeDelete }),
          );
          assert.strictEqual(otherBot.stale, true);
          yield* bots.set({ name: "docs", record: record("Mine."), expectedRevision: recreated });
        }).pipe(Effect.provide(fullLayer));
      }),
  );

  it.effect("lists, sets, edits, and deletes bots with today's spend and active runs", () =>
    Effect.gen(function* () {
      const tagA = projectTag(PROJECT_A);
      const { fullLayer } = yield* setup({
        activeRuns: [
          {
            runId: "run-active-1",
            title: "@docs: check README",
            status: "running",
            tags: ["bot", "bot:docs", tagA, `${tagA}/docs`],
          },
          {
            runId: "run-other-project",
            title: "@docs: other project",
            status: "running",
            tags: ["bot", "bot:docs", projectTag(PROJECT_B)],
          },
        ],
      });

      yield* Effect.gen(function* () {
        const bots = yield* BotsService.BotsService;
        const sql = yield* SqlClient.SqlClient;

        const saved = yield* bots.set({
          name: "docs",
          record: {
            project: PROJECT_A,
            agent: { instanceId: "claudeAgent", model: "claude-sonnet-4-5", ceiling: true },
            instructions: "Keep docs accurate.",
          },
        });
        assert.strictEqual(saved.bot.name, "docs");
        assert.strictEqual(saved.bot.deliver, "answer");
        assert.strictEqual(saved.bot.base, "main");
        assert.deepStrictEqual(saved.bot.budget, { taskUsd: 1, dayUsd: 5 });
        assert.strictEqual(saved.bot.listen, true);

        // Antigravity is allowed with taskUsd: "none" (owner decision).
        const agy = yield* bots.set({
          name: "triage",
          record: {
            project: PROJECT_A,
            agent: { instanceId: "antigravity", model: "gemini-3-pro" },
            instructions: "Triage bug reports.",
            budget: { taskUsd: "none", dayUsd: 5 },
            listen: false,
          },
        });
        assert.strictEqual(agy.bot.budget.taskUsd, "none");
        assert.strictEqual(agy.bot.listen, false);

        // Seed today's UTC spend for @docs at its $5 cap.
        const today = dayOf(DateTime.toEpochMillis(yield* DateTime.now));
        yield* sql`
          INSERT INTO workflow_store (key, value_json, updated_at)
          VALUES (
            ${`bots/docs/spent/${today}`},
            ${JSON.stringify({ pricedUsd: 5.0, unpriced: false, runs: ["r1"] })},
            ${"2026-12-09T10:00:00.000Z"}
          )
        `;

        const listed = yield* bots.list({ project: PROJECT_A });
        assert.strictEqual(listed.workflowsEnabled, true);
        assert.strictEqual(listed.roomWorkflowRegistered, true);
        assert.strictEqual(listed.botWorkflowRegistered, true);
        assert.strictEqual(listed.room, null);
        assert.deepStrictEqual(
          listed.bots.map((item) => item.name),
          ["docs", "triage"],
        );
        const docs = listed.bots[0]!;
        assert.deepStrictEqual(docs.spentToday, { pricedUsd: 5, unpriced: false, runs: ["r1"] });
        assert.deepStrictEqual(docs.dayReached, { spentUsd: 5, dayUsd: 5, unknown: false });
        assert.deepStrictEqual(
          docs.activeRuns.map((run) => run.runId),
          ["run-active-1"],
        );

        // Refuses overwriting or deleting @docs from another project.
        const crossSet = yield* Effect.flip(
          bots.set({
            name: "docs",
            record: {
              project: PROJECT_B,
              agent: { instanceId: "claudeAgent", model: "claude-sonnet-4-5", ceiling: true },
              instructions: "Hijack.",
            },
          }),
        );
        assert.include(crossSet.message, "another project");

        const crossDel = yield* Effect.flip(bots.delete({ project: PROJECT_B, name: "docs" }));
        assert.include(crossDel.message, "another project");

        const deleted = yield* bots.delete({ project: PROJECT_A, name: "docs" });
        assert.strictEqual(deleted.deleted, true);
        const afterDelete = yield* bots.list({ project: PROJECT_A });
        assert.deepStrictEqual(
          afterDelete.bots.map((item) => item.name),
          ["triage"],
        );
      }).pipe(Effect.provide(fullLayer));
    }).pipe(Effect.scoped),
  );

  it.effect(
    "refuses invalid bot records with the exact checks from lib/bot.mjs (Codex, bad name, missing ceiling, Antigravity ceiling)",
    () =>
      Effect.gen(function* () {
        const { fullLayer } = yield* setup();

        yield* Effect.gen(function* () {
          const bots = yield* BotsService.BotsService;

          const codex = yield* Effect.flip(
            bots.set({
              name: "docs",
              record: {
                project: PROJECT_A,
                agent: { instanceId: "codex", model: "gpt-5", ceiling: true },
                instructions: "Help.",
              },
            }),
          );
          assert.include(codex.message, "Codex isn't one of the bots' agents");

          const badName = yield* Effect.flip(
            bots.set({
              name: "all" as never,
              record: {
                project: PROJECT_A,
                agent: { instanceId: "claudeAgent", model: "claude-sonnet-4-5", ceiling: true },
                instructions: "Help.",
              },
            }),
          );
          assert.include(badName.message, "reserved");

          const noCeiling = yield* Effect.flip(
            bots.set({
              name: "docs",
              record: {
                project: PROJECT_A,
                agent: { instanceId: "claudeAgent", model: "claude-sonnet-4-5" },
                instructions: "Help.",
                budget: { taskUsd: 1, dayUsd: 5 },
              },
            }),
          );
          assert.include(noCeiling.message, "isn't marked as holding a spend ceiling");

          const agyCeiling = yield* Effect.flip(
            bots.set({
              name: "agy",
              record: {
                project: PROJECT_A,
                agent: { instanceId: "antigravity", model: "gemini-3-pro", ceiling: true },
                instructions: "Help.",
                budget: { taskUsd: 1, dayUsd: 5 },
              },
            }),
          );
          assert.include(agyCeiling.message, "Antigravity holds no spend ceiling");
        }).pipe(Effect.provide(fullLayer));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "opens a pinned keeper-less room with zero agent turns, enforces claim races, and releases claims on failure",
    () =>
      Effect.gen(function* () {
        // 1. Existing room-open claim refuses openRoom (claim race).
        const { fullLayer } = yield* setup();
        yield* Effect.gen(function* () {
          const bots = yield* BotsService.BotsService;
          const sql = yield* SqlClient.SqlClient;
          const guard = yield* KeeperlessRoomGuard.KeeperlessRoomGuard;

          yield* sql`
            INSERT INTO workflow_store (key, value_json, updated_at)
            VALUES (${`rooms/${PROJECT_A}`}, ${JSON.stringify({ claimedBy: "room-open-run-9" })}, ${"2026-12-09T10:00:00.000Z"})
          `;
          const raced = yield* Effect.flip(bots.openRoom({ project: PROJECT_A }));
          assert.include(raced.message, "room-open-run-9");

          yield* sql`DELETE FROM workflow_store WHERE key = ${`rooms/${PROJECT_A}`}`;
          const opened = yield* bots.openRoom({ project: PROJECT_A });
          assert.strictEqual(opened.room.keeper, false);
          assert.isTrue(opened.room.threadId.length > 0);
          assert.isTrue(yield* guard.isKeeperlessRoom(ThreadId.make(opened.room.threadId)));

          // Second openRoom refuses because room is already open.
          const second = yield* Effect.flip(bots.openRoom({ project: PROJECT_A }));
          assert.include(second.message, "already");
        }).pipe(Effect.provide(fullLayer));

        // 2. Failure during pin releases claim and deletes unused thread.
        const failing = yield* setup({
          failOnDispatch: (command) => command.type === "thread.pin",
        });
        yield* Effect.gen(function* () {
          const bots = yield* BotsService.BotsService;
          const sql = yield* SqlClient.SqlClient;
          const err = yield* Effect.flip(bots.openRoom({ project: PROJECT_A }));
          assert.include(err.message, "room");
          const rows = yield* sql<{ value_json: string }>`
            SELECT value_json FROM workflow_store WHERE key = ${`rooms/${PROJECT_A}`}
          `;
          assert.strictEqual(rows.length, 0);
          assert.isTrue(
            failing.dispatched.some(
              (cmd) => cmd.type === "thread.delete" && cmd.onlyIfUnused === true,
            ),
          );
          assert.isFalse(failing.dispatched.some((cmd) => cmd.type === "message.dispatch"));
        }).pipe(Effect.provide(failing.fullLayer));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "sends room messages and stop commands directly to room workflow with zero keeper turns and refuses [bot report",
    () =>
      Effect.gen(function* () {
        const { fullLayer, dispatched, startedWorkflows, postedMessages } = yield* setup();

        yield* Effect.gen(function* () {
          const bots = yield* BotsService.BotsService;
          yield* bots.set({
            name: "docs",
            record: {
              project: PROJECT_A,
              agent: { instanceId: "claudeAgent", model: "claude-sonnet-4-5", ceiling: true },
              instructions: "Docs.",
            },
          });
          const { room } = yield* bots.openRoom({ project: PROJECT_A });
          // Zero message.dispatch commands were issued to open the room.
          assert.isFalse(dispatched.some((cmd) => cmd.type === "message.dispatch"));

          const sent = yield* bots.send({ project: PROJECT_A, text: "@docs check setup" });
          assert.strictEqual(sent.kind, "message");
          assert.strictEqual(startedWorkflows.length, 1);
          assert.strictEqual(startedWorkflows[0]?.workflow, "room");
          assert.deepStrictEqual(startedWorkflows[0]?.input, {
            project: PROJECT_A,
            text: "@docs check setup",
          });
          // Owner message was appended run-lessly as role: "user" with the run link, with zero message.dispatch turns.
          assert.strictEqual(postedMessages.length, 1);
          assert.strictEqual(postedMessages[0]?.threadId, room.threadId);
          assert.strictEqual(postedMessages[0]?.role, "user");
          assert.strictEqual(
            postedMessages[0]?.text,
            `@docs check setup · /workflows?run=${sent.runId}`,
          );
          assert.isFalse(dispatched.some((cmd) => cmd.type === "message.dispatch"));

          const stopped = yield* bots.send({ project: PROJECT_A, text: "stop @docs" });
          assert.strictEqual(stopped.kind, "stop");
          const stoppedAll = yield* bots.send({ project: PROJECT_A, text: "stop @all" });
          assert.strictEqual(stoppedAll.kind, "stop");

          const refusedReport = yield* Effect.flip(
            bots.send({ project: PROJECT_A, text: "[bot report] @docs: loop" }),
          );
          assert.include(refusedReport.message, "report");
        }).pipe(Effect.provide(fullLayer));
      }).pipe(Effect.scoped),
  );

  it.effect("KeeperlessRoomGuard distinguishes keeper-less rooms from keeper rooms", () =>
    Effect.gen(function* () {
      const { fullLayer } = yield* setup();
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const guard = yield* KeeperlessRoomGuard.KeeperlessRoomGuard;
        yield* sql`
          INSERT INTO workflow_store (key, value_json, updated_at)
          VALUES
            (${`rooms/${PROJECT_A}`}, ${JSON.stringify({ threadId: "room-nokeeper", keeper: false })}, ${"2026-12-09T10:00:00.000Z"}),
            (${`rooms/${PROJECT_B}`}, ${JSON.stringify({ threadId: "room-keeper" })}, ${"2026-12-09T10:00:00.000Z"})
        `;
        assert.isTrue(yield* guard.isKeeperlessRoom(ThreadId.make("room-nokeeper")));
        assert.isFalse(yield* guard.isKeeperlessRoom(ThreadId.make("room-keeper")));
        assert.isFalse(yield* guard.isKeeperlessRoom(ThreadId.make("other-thread")));
        // A room thread openRoom made stays guarded with no store entry naming it: one orphaned by a crash or by a
        // claim taken over mid-open never runs an agent turn.
        assert.isTrue(yield* guard.isKeeperlessRoom(ThreadId.make("bot-room:orphan")));
      }).pipe(Effect.provide(fullLayer));
    }).pipe(Effect.scoped),
  );

  it.effect(
    "bots.set resolves driver through ProviderRegistry so renamed Codex/Antigravity/unknown/non-ceiling instances cannot bypass rules",
    () =>
      Effect.gen(function* () {
        const { fullLayer } = yield* setup({
          providers: [
            {
              driver: ProviderDriverKind.make("codex"),
              instanceId: ProviderInstanceId.make("work"),
              displayName: "Work",
              enabled: true,
              installed: true,
              status: "ready",
              models: [{ slug: "gpt-5", name: "GPT-5" }],
            } as never,
            {
              driver: ProviderDriverKind.make("antigravity"),
              instanceId: ProviderInstanceId.make("agy"),
              displayName: "Agy",
              enabled: true,
              installed: true,
              status: "ready",
              models: [{ slug: "gemini-3-pro", name: "Gemini 3 Pro" }],
            } as never,
            {
              driver: ProviderDriverKind.make("acpRegistry"),
              instanceId: ProviderInstanceId.make("my-inv"),
              displayName: "Custom Name",
              enabled: true,
              installed: true,
              status: "ready",
              models: [{ slug: "m1", name: "M1" }],
            } as never,
            {
              driver: ProviderDriverKind.make("acpRegistry"),
              instanceId: ProviderInstanceId.make("other-acp"),
              displayName: "Other ACP",
              enabled: true,
              installed: true,
              status: "ready",
              models: [{ slug: "m1", name: "M1" }],
            } as never,
          ],
          providerInstances: {
            [ProviderInstanceId.make("my-inv")]: {
              driver: ProviderDriverKind.make("acpRegistry"),
              config: { agentId: "invincible-agent" },
            },
            [ProviderInstanceId.make("other-acp")]: {
              driver: ProviderDriverKind.make("acpRegistry"),
              config: { agentId: "some-other-agent" },
            },
          },
        });

        yield* Effect.gen(function* () {
          const bots = yield* BotsService.BotsService;

          const codexWork = yield* Effect.flip(
            bots.set({
              name: "docs",
              record: {
                project: PROJECT_A,
                agent: { instanceId: "work", model: "gpt-5", ceiling: true },
                instructions: "Help.",
              },
            }),
          );
          assert.match(codexWork.message, /codex/i);

          const agyCapped = yield* Effect.flip(
            bots.set({
              name: "docs",
              record: {
                project: PROJECT_A,
                agent: { instanceId: "agy", model: "gemini-3-pro", ceiling: true },
                instructions: "Help.",
                budget: { taskUsd: 1, dayUsd: 5 },
              },
            }),
          );
          assert.match(agyCapped.message, /antigravity/i);

          const agyUncapped = yield* bots.set({
            name: "triage",
            record: {
              project: PROJECT_A,
              agent: { instanceId: "agy", model: "gemini-3-pro" },
              instructions: "Triage.",
              budget: { taskUsd: "none", dayUsd: 5 },
            },
          });
          assert.strictEqual(agyUncapped.bot.budget.taskUsd, "none");

          const invAgent = yield* bots.set({
            name: "code",
            record: {
              project: PROJECT_A,
              agent: { instanceId: "my-inv", model: "m1", ceiling: true },
              instructions: "Code.",
            },
          });
          assert.strictEqual(invAgent.bot.agent.ceiling, true);

          const otherAcp = yield* Effect.flip(
            bots.set({
              name: "other",
              record: {
                project: PROJECT_A,
                agent: { instanceId: "other-acp", model: "m1", ceiling: true },
                instructions: "Other.",
              },
            }),
          );
          assert.match(otherAcp.message, /ceiling/i);

          const unknown = yield* Effect.flip(
            bots.set({
              name: "ghost",
              record: {
                project: PROJECT_A,
                agent: { instanceId: "missing-provider", model: "m1", ceiling: true },
                instructions: "Ghost.",
              },
            }),
          );
          assert.match(unknown.message, /not configured/i);
        }).pipe(Effect.provide(fullLayer));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "Orchestrator chokepoint blocks all 15 turn-starting commands on keeper-less rooms while allowing non-waking controls, and KeeperlessRoomGuard retries once before failing closed",
    () =>
      Effect.gen(function* () {
        // Direct Orchestrator.dispatch chokepoint: blocks every turn-starting command (including
        // PullRequestWatchReactor's thread.pull-request-watch.sync with wake) while allowing non-waking controls.
        const roomThreadId = ThreadId.make("room-nokeeper");
        const roomModel = {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet-4-5",
        };
        const replayAdapter = {
          instanceId: roomModel.instanceId,
          driver: ProviderDriverKind.make("claudeAgent"),
          getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
          openSession: () => Effect.die("must never open provider session on keeper-less room"),
        } as ProviderAdapter.ProviderAdapter["Service"];
        const replayDbLayer = SqlitePersistence.layerMemory;
        const orchestratorLayer = Layer.mergeAll(
          replayDbLayer,
          ProviderReplayHarness.layerWithRegistry(
            { name: "keeperless-guard-table" },
            ProviderAdapterRegistry.layerFromAdapters([replayAdapter]),
            { databaseLayer: replayDbLayer, runEffectWorker: false },
          ),
        );

        yield* Effect.gen(function* () {
          const replaySql = yield* SqlClient.SqlClient;
          const orchestrator = yield* Orchestrator.OrchestratorV2;

          yield* replaySql`
              INSERT INTO workflow_store (key, value_json, updated_at)
              VALUES
                (${`rooms/${PROJECT_A}`}, ${JSON.stringify({ threadId: roomThreadId, keeper: false })}, ${"2026-12-10T00:00:00.000Z"}),
                (${`rooms/${PROJECT_B}`}, ${JSON.stringify({ threadId: "room-keeper", keeper: true })}, ${"2026-12-10T00:00:00.000Z"})
            `;

          // Creating a keeper-less room thread without initialMessage succeeds (openRoom flow).
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("orch-create-room"),
            threadId: roomThreadId,
            projectId: ProjectId.make("proj-a"),
            title: "Room",
            modelSelection: roomModel,
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "system",
            creationSource: "server",
          });

          // Non-waking controls (pin, metadata rename without continuation) still succeed.
          yield* orchestrator.dispatch({
            type: "thread.pin",
            commandId: CommandId.make("orch-pin-room"),
            threadId: roomThreadId,
          });
          yield* orchestrator.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("orch-rename-room"),
            threadId: roomThreadId,
            title: "Team Room",
          });
          // Pull-request-watch.sync without wake is NOT blocked by the keeper-less guard.
          const nonWakingSyncErr = yield* Effect.flip(
            orchestrator.dispatch({
              type: "thread.pull-request-watch.sync",
              commandId: CommandId.make("orch-pr-sync-nowake"),
              threadId: roomThreadId,
              host: "github.com",
              repository: "amiriteorg/invincible",
              number: 145,
              startedAt: "2026-12-10T00:00:00.000Z",
              watch: null,
            }),
          );
          assert.notStrictEqual(nonWakingSyncErr._tag, "OrchestratorCommandRejectedError");

          // Table of every turn-starting OrchestrationV2 command type — deleting any single case fails this test.
          const guardedCommands: ReadonlyArray<{
            readonly label: string;
            readonly command: OrchestrationV2ServerCommand;
          }> = [
            {
              label: "message.dispatch",
              command: {
                type: "message.dispatch",
                commandId: CommandId.make("guard-1"),
                threadId: roomThreadId,
                messageId: MessageId.make("guard-msg-1"),
                text: "hello",
                attachments: [],
                dispatchMode: { type: "start_immediately" },
                createdBy: "user",
                creationSource: "web",
              },
            },
            {
              label: "queued-run.start",
              command: {
                type: "queued-run.start",
                commandId: CommandId.make("guard-2"),
                threadId: roomThreadId,
                runId: RunId.make("run-1"),
              },
            },
            {
              label: "queue.resume",
              command: {
                type: "queue.resume",
                commandId: CommandId.make("guard-3"),
                threadId: roomThreadId,
              },
            },
            {
              label: "queued-message.promote-to-steer",
              command: {
                type: "queued-message.promote-to-steer",
                commandId: CommandId.make("guard-4"),
                threadId: roomThreadId,
                queuedRunId: RunId.make("run-q"),
                targetRunId: RunId.make("run-t"),
              },
            },
            {
              label: "prepared-run.release",
              command: {
                type: "prepared-run.release",
                commandId: CommandId.make("guard-5"),
                threadId: roomThreadId,
                runId: RunId.make("run-p"),
              },
            },
            {
              label: "prepared-run.retry",
              command: {
                type: "prepared-run.retry",
                commandId: CommandId.make("guard-6"),
                threadId: roomThreadId,
                runId: RunId.make("run-p"),
              },
            },
            {
              label: "notification.delivery.accept",
              command: {
                type: "notification.delivery.accept",
                commandId: CommandId.make("guard-7"),
                threadId: roomThreadId,
                messageId: MessageId.make("guard-notif-1"),
              },
            },
            {
              label: "thread.guest-message.submit",
              command: {
                type: "thread.guest-message.submit",
                commandId: CommandId.make("guard-8"),
                threadId: roomThreadId,
                shareId: GuestShareId.make("share-1"),
                guestMessageId: GuestMessageId.make("guest-msg-1"),
                text: "guest hello",
              },
            },
            {
              label: "runtime-request.respond",
              command: {
                type: "runtime-request.respond",
                commandId: CommandId.make("guard-9"),
                threadId: roomThreadId,
                requestId: RuntimeRequestId.make("req-1"),
                decision: "accept",
              },
            },
            {
              label: "secret_request.record",
              command: {
                type: "secret_request.record",
                commandId: CommandId.make("guard-10"),
                threadId: roomThreadId,
                runId: RunId.make("run-s"),
                nodeId: NodeId.make("node-s"),
                turnItemId: TurnItemId.make("item-s"),
                label: "API key",
                reason: "needs secret",
                secretStatus: "pending",
              },
            },
            {
              label: "feedback_request.record",
              command: {
                type: "feedback_request.record",
                commandId: CommandId.make("guard-11"),
                threadId: roomThreadId,
                runId: RunId.make("run-f"),
                nodeId: NodeId.make("node-f"),
                turnItemId: TurnItemId.make("item-f"),
                preview: {
                  kind: "bug",
                  subject: "test",
                  expected: "expected",
                  actual: "actual",
                  workaround: "",
                  trace: null,
                },
                feedbackStatus: "pending",
              },
            },
            {
              label: "handoff_request.record",
              command: {
                type: "handoff_request.record",
                commandId: CommandId.make("guard-12"),
                threadId: roomThreadId,
                runId: RunId.make("run-h"),
                nodeId: NodeId.make("node-h"),
                turnItemId: TurnItemId.make("item-h"),
                handoffStatus: "pending",
              },
            },
            {
              label: "link_request.record",
              command: {
                type: "link_request.record",
                commandId: CommandId.make("guard-13"),
                threadId: roomThreadId,
                runId: RunId.make("run-l"),
                nodeId: NodeId.make("node-l"),
                turnItemId: TurnItemId.make("item-l"),
                reason: "link env",
                linkStatus: "pending",
              },
            },
            {
              label: "thread.metadata.update (continuation)",
              command: {
                type: "thread.metadata.update",
                commandId: CommandId.make("guard-14"),
                threadId: roomThreadId,
                title: "Room",
                continuation: {
                  messageId: MessageId.make("msg-cont"),
                  text: "sneak turn start",
                },
              },
            },
            {
              label: "thread.create (initialMessage)",
              command: {
                type: "thread.create",
                commandId: CommandId.make("guard-15"),
                threadId: roomThreadId,
                projectId: ProjectId.make("proj-a"),
                title: "Room",
                modelSelection: roomModel,
                runtimeMode: "approval-required",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                createdBy: "user",
                creationSource: "web",
                initialMessage: {
                  messageId: MessageId.make("msg-init"),
                  text: "sneak initial turn",
                  attachments: [],
                },
              },
            },
          ];

          for (const { label, command } of guardedCommands) {
            const rejected = yield* Effect.flip(orchestrator.dispatch(command));
            assert.strictEqual(
              rejected._tag,
              "OrchestratorCommandRejectedError",
              `expected OrchestratorCommandRejectedError for ${label}`,
            );
            assert.include(
              String(rejected.cause),
              "This room has no keeper",
              `expected keeper-less room message for ${label}`,
            );
          }

          // A waking PR-watch sync on a room has no agent to wake: it applies without its wake, so the watch advances
          // rather than the reactor retrying a sync refused whole.
          const prKey = { host: "github.com", repository: "amiriteorg/invincible", number: 145 };
          yield* orchestrator.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make("orch-room-watch"),
            threadId: roomThreadId,
            ...prKey,
            watching: true,
            link: { url: "https://github.com/amiriteorg/invincible/pull/145", source: "agent" },
          });
          const watchBefore = (yield* orchestrator.getThreadShell(roomThreadId))?.pullRequests?.[0]
            ?.watch;
          assert.isDefined(watchBefore);
          const wakingSyncTo = (commandId: string, headSha: string) => ({
            type: "thread.pull-request-watch.sync" as const,
            commandId: CommandId.make(commandId),
            threadId: roomThreadId,
            ...prKey,
            startedAt: watchBefore!.startedAt,
            watch: { ...watchBefore!, headSha },
            wake: {
              messageId: MessageId.make(`msg-${commandId}`),
              text: "PR checks finished",
              notification: {
                outcome: "completed" as const,
                summary: "PR checks finished",
                source: { kind: "monitor" as const },
              },
            },
          });
          // The guard itself still counts a waking sync as turn-starting, so anything dispatching past the
          // wrapper is refused there.
          const wakingSync = wakingSyncTo("orch-pr-sync-wake", "def456");
          assert.strictEqual(
            KeeperlessRoomGuard.keeperlessRoomTurnStartThreadId(wakingSync),
            roomThreadId,
          );
          assert.isTrue(
            yield* Effect.flatMap(KeeperlessRoomGuard.KeeperlessRoomGuard, (guard) =>
              guard.isKeeperlessRoom(roomThreadId),
            ).pipe(Effect.provide(KeeperlessRoomGuard.layer)),
          );
          yield* orchestrator.dispatch(wakingSync);
          const shellAfter = yield* orchestrator.getThreadShell(roomThreadId);
          assert.strictEqual(
            shellAfter?.pullRequests?.[0]?.watch?.headSha,
            "def456",
            "the watch advanced",
          );
          const roomAfterSync = yield* orchestrator.getThreadProjection(roomThreadId);
          assert.isFalse(
            roomAfterSync.messages.some((message) => message.id === "msg-orch-pr-sync-wake"),
            "the wake's message never reached the room",
          );
          assert.strictEqual(shellAfter?.latestRunId, null, "no turn started");

          // Keeper room thread (keeper: true) is still allowed to start a turn.
          const keeperRoomId = ThreadId.make("room-keeper");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("orch-create-keeper"),
            threadId: keeperRoomId,
            projectId: ProjectId.make("proj-b"),
            title: "Keeper Room",
            modelSelection: roomModel,
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "system",
            creationSource: "server",
          });
          const keeperDispatch = yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("orch-msg-keeper"),
            threadId: keeperRoomId,
            messageId: MessageId.make("msg-keeper-1"),
            text: "@docs check setup",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.isAbove(keeperDispatch.storedEvents.length, 0);

          // Persistent SQL error in KeeperlessRoomGuard fails CLOSED inside real Orchestrator.dispatch.
          yield* replaySql`DROP TABLE workflow_store`;
          const guardFailErr = yield* Effect.flip(
            orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("orch-msg-guard-fail"),
              threadId: keeperRoomId,
              messageId: MessageId.make("msg-guard-fail"),
              text: "must fail closed when workflow_store is unreadable",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            }),
          );
          assert.strictEqual(guardFailErr._tag, "OrchestratorCommandRejectedError");
          // The rejection keeps the guard's error, and its SQL error, as its cause (CodeRabbit r4866338838).
          const guardCause = (guardFailErr as { readonly cause?: unknown }).cause as {
            readonly _tag?: string;
            readonly cause?: { readonly _tag?: string };
          };
          assert.strictEqual(guardCause?._tag, "KeeperlessRoomGuardError");
          assert.strictEqual(guardCause?.cause?._tag, "SqlError");
          // A room lookup that fails keeps a waking sync's wake, so the guard refuses the sync whole: the watch stays.
          const unverifiable = yield* Effect.flip(
            orchestrator.dispatch(wakingSyncTo("orch-pr-sync-unread", "ghi789")),
          );
          assert.strictEqual(unverifiable._tag, "OrchestratorCommandRejectedError");
          assert.strictEqual(
            (unverifiable as { readonly cause?: { readonly _tag?: string } }).cause?._tag,
            "KeeperlessRoomGuardError",
          );
          assert.strictEqual(
            (yield* orchestrator.getThreadShell(roomThreadId))?.pullRequests?.[0]?.watch?.headSha,
            "def456",
          );
        }).pipe(Effect.provide(orchestratorLayer));

        // Failing SQL must retry once (recovering from transient errors) and fail CLOSED on persistent errors.
        let transientCalls = 0;
        const makeMockSql = (
          onSelect: () => Effect.Effect<
            ReadonlyArray<{ readonly value_json: string }>,
            SqlError.SqlError
          >,
        ) =>
          Object.assign(
            (strings: TemplateStringsArray) => {
              if (strings[0]?.includes("SELECT")) {
                return Effect.suspend(onSelect);
              }
              return "";
            },
            { and: () => "" },
          ) as never;

        const transientGuard = yield* KeeperlessRoomGuard.KeeperlessRoomGuard.pipe(
          Effect.provide(
            KeeperlessRoomGuard.layer.pipe(
              Layer.provide(
                Layer.succeed(
                  SqlClient.SqlClient,
                  makeMockSql(() => {
                    transientCalls += 1;
                    if (transientCalls === 1) {
                      return Effect.fail(
                        new SqlError.SqlError({
                          reason: new SqlError.UnknownError({
                            cause: "SQLITE_BUSY",
                            message: "SQLITE_BUSY",
                          }),
                        }),
                      );
                    }
                    return Effect.succeed([
                      { value_json: JSON.stringify({ threadId: "room-nokeeper", keeper: false }) },
                    ]);
                  }),
                ),
              ),
            ),
          ),
        );
        assert.isTrue(yield* transientGuard.isKeeperlessRoom(ThreadId.make("room-nokeeper")));
        assert.strictEqual(transientCalls, 2);

        let persistentCalls = 0;
        const brokenGuard = yield* KeeperlessRoomGuard.KeeperlessRoomGuard.pipe(
          Effect.provide(
            KeeperlessRoomGuard.layer.pipe(
              Layer.provide(
                Layer.succeed(
                  SqlClient.SqlClient,
                  makeMockSql(() => {
                    persistentCalls += 1;
                    return Effect.fail(
                      new SqlError.SqlError({
                        reason: new SqlError.UnknownError({
                          cause: "database disk image is malformed",
                          message: "database disk image is malformed",
                        }),
                      }),
                    );
                  }),
                ),
              ),
            ),
          ),
        );
        const persistentErr = yield* Effect.flip(
          brokenGuard.isKeeperlessRoom(ThreadId.make("room-nokeeper")),
        );
        assert.strictEqual(persistentErr._tag, "KeeperlessRoomGuardError");
        assert.strictEqual(persistentCalls, 2);
        // Item 7: structured cause preserved, fixed bounded message never leaks raw SQL diagnostics.
        assert.strictEqual(
          (persistentErr as { readonly threadId?: string }).threadId,
          ThreadId.make("room-nokeeper"),
        );
        assert.isDefined((persistentErr as { readonly cause?: unknown }).cause);
        assert.notInclude(persistentErr.message, "database disk image is malformed");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "bots.openRoom never deletes a room that the stale opener it takes over settles meanwhile (CodeRabbit #171)",
    () =>
      Effect.gen(function* () {
        // The stale opener settling: like settleRoom, it lands only while the store still holds its claim.
        let staleOpenerSettles: Effect.Effect<void> = Effect.void;
        let settledBeforeDelete = false;
        const { fullLayer, dispatched } = yield* setup({
          onDispatch: (command) =>
            command.type === "thread.delete" && command.threadId === "bot-room:slow"
              ? staleOpenerSettles
              : Effect.void,
        });

        yield* Effect.gen(function* () {
          const bots = yield* BotsService.BotsService;
          const sql = yield* SqlClient.SqlClient;
          const key = `rooms/${PROJECT_A}`;
          staleOpenerSettles = Effect.gen(function* () {
            const rows = yield* sql<{ readonly value_json: string }>`
              SELECT value_json FROM workflow_store WHERE key = ${key}
            `;
            const current = rows[0] === undefined ? null : JSON.parse(rows[0].value_json);
            if (current?.claimedBy !== "rpc:slow") return;
            settledBeforeDelete = true;
            yield* sql`
              UPDATE workflow_store
              SET value_json = ${JSON.stringify({ threadId: "bot-room:slow", keeper: false })}
              WHERE key = ${key}
            `;
          }).pipe(Effect.orDie);

          const tenMinAgo = DateTime.toEpochMillis(yield* DateTime.now) - 10 * 60_000;
          yield* sql`
            INSERT INTO workflow_store (key, value_json, updated_at)
            VALUES (
              ${key},
              ${JSON.stringify({
                claimedBy: "rpc:slow",
                claimedAt: tenMinAgo,
                pendingThreadId: "bot-room:slow",
                keeper: false,
              })},
              ${"2026-12-09T09:50:00.000Z"}
            )
          `;
          yield* Effect.exit(bots.openRoom({ project: PROJECT_A }));

          const rows = yield* sql<{ readonly value_json: string }>`
            SELECT value_json FROM workflow_store WHERE key = ${key}
          `;
          const room = JSON.parse(rows[0]!.value_json) as { readonly threadId?: string };
          const deleted = dispatched
            .filter((cmd) => cmd.type === "thread.delete")
            .map((cmd) => cmd.threadId as string);
          assert.isString(room.threadId, "the project has a settled room");
          assert.notInclude(deleted, room.threadId, "the settled room's thread was not deleted");
          // The takeover held the claim before deleting, so the slow opener could no longer settle.
          assert.isFalse(settledBeforeDelete);
        }).pipe(Effect.provide(fullLayer));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "bots.openRoom: an opener displaced while creating its thread deletes that thread and leaves the new room alone",
    () =>
      Effect.gen(function* () {
        const enteredCreate = yield* Deferred.make<void>();
        const releaseCreate = yield* Deferred.make<void>();
        let holdNextCreate = true;
        let slowThread: string | null = null;
        const { fullLayer, dispatched } = yield* setup({
          onDispatch: (command) => {
            if (command.type !== "thread.create" || !holdNextCreate) return Effect.void;
            holdNextCreate = false;
            slowThread = command.threadId;
            return Deferred.succeed(enteredCreate, undefined).pipe(
              Effect.andThen(Deferred.await(releaseCreate)),
            );
          },
        });

        yield* Effect.gen(function* () {
          const bots = yield* BotsService.BotsService;
          const slow = yield* Effect.forkChild(Effect.exit(bots.openRoom({ project: PROJECT_A })));
          yield* Deferred.await(enteredCreate);

          // The slow opener's claim goes stale, and another open takes the room over.
          yield* TestClock.adjust("6 minutes");
          const taken = yield* bots.openRoom({ project: PROJECT_A });
          assert.notStrictEqual(taken.room.threadId, slowThread);

          yield* Deferred.succeed(releaseCreate, undefined);
          const slowExit = yield* Fiber.join(slow);
          assert.strictEqual(slowExit._tag, "Failure", "the displaced opener reports failure");

          const deletes = dispatched.filter((cmd) => cmd.type === "thread.delete");
          assert.isTrue(
            deletes.some((cmd) => cmd.threadId === slowThread),
            "the displaced opener's thread is deleted",
          );
          assert.isFalse(deletes.some((cmd) => cmd.threadId === taken.room.threadId));
          const listed = yield* bots.list({ project: PROJECT_A });
          assert.strictEqual(listed.room?.threadId, taken.room.threadId);
        }).pipe(Effect.provide(fullLayer));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "bots.openRoom releases claim on fiber interruption, takes over stale rpc: claims, and serializes concurrent calls",
    () =>
      Effect.gen(function* () {
        const enteredCreate = yield* Deferred.make<void>();
        const releaseCreate = yield* Deferred.make<void>();
        let holdNextCreate = true;

        const { fullLayer, dispatched } = yield* setup({
          onDispatch: (command) =>
            command.type === "thread.create" && holdNextCreate
              ? Deferred.succeed(enteredCreate, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseCreate)),
                )
              : Effect.void,
        });

        yield* Effect.gen(function* () {
          const bots = yield* BotsService.BotsService;
          const sql = yield* SqlClient.SqlClient;

          // 1) Interrupt openRoom mid-flight: claim must be released and unused thread deleted.
          const fiber = yield* Effect.forkChild(bots.openRoom({ project: PROJECT_A }));
          yield* Deferred.await(enteredCreate);
          yield* Fiber.interrupt(fiber);
          const afterInterrupt = yield* sql<{ readonly value_json: string }>`
            SELECT value_json FROM workflow_store WHERE key = ${`rooms/${PROJECT_A}`}
          `;
          assert.strictEqual(afterInterrupt.length, 0);

          // 2) Stale rpc: claim older than 5 minutes can be taken over cleanly.
          holdNextCreate = false;
          const tenMinAgo = DateTime.toEpochMillis(yield* DateTime.now) - 10 * 60_000;
          yield* sql`
            INSERT INTO workflow_store (key, value_json, updated_at)
            VALUES (
              ${`rooms/${PROJECT_A}`},
              ${JSON.stringify({
                claimedBy: "rpc:crashed",
                claimedAt: tenMinAgo,
                pendingThreadId: "bot-room:orphan",
                keeper: false,
              })},
              ${"2026-12-09T09:50:00.000Z"}
            )
          `;
          // A stale rpc: claim is no longer surfaced as an active opening lock in bots.list.
          const listedStale = yield* bots.list({ project: PROJECT_A });
          assert.strictEqual(listedStale.roomClaimedBy, null);
          const beforeTakeover = dispatched.length;
          const takenOver = yield* bots.openRoom({ project: PROJECT_A });
          assert.strictEqual(takenOver.room.keeper, false);
          // The crashed open's thread, guarded only by its claim, is deleted before the claim goes, never left as
          // an ordinary pinned thread where a message would start an agent.
          const orphanDelete = dispatched
            .slice(beforeTakeover)
            .findIndex((cmd) => cmd.type === "thread.delete" && cmd.threadId === "bot-room:orphan");
          assert.isAbove(orphanDelete, -1, "the orphaned room thread was deleted");
          assert.deepInclude(dispatched.slice(beforeTakeover)[orphanDelete], {
            onlyIfUnused: true,
          });
          const firstCreate = dispatched
            .slice(beforeTakeover)
            .findIndex((cmd) => cmd.type === "thread.create");
          assert.isBelow(orphanDelete, firstCreate, "before the new room's thread");

          // 3) Two concurrent openRoom calls on PROJECT_B produce exactly one room.
          const [first, second] = yield* Effect.all(
            [
              Effect.exit(bots.openRoom({ project: PROJECT_B })),
              Effect.exit(bots.openRoom({ project: PROJECT_B })),
            ],
            { concurrency: 2 },
          );
          const successes = [first, second].filter((exit) => exit._tag === "Success");
          const failures = [first, second].filter((exit) => exit._tag === "Failure");
          assert.strictEqual(successes.length, 1);
          assert.strictEqual(failures.length, 1);
          const createdForB = dispatched.filter(
            (cmd) => cmd.type === "thread.create" && cmd.projectId === ProjectId.make("proj-b"),
          );
          assert.strictEqual(createdForB.length, 1);
        }).pipe(Effect.provide(fullLayer));

        // 5) An interrupt that lands while the settle commits (CodeRabbit CFk3g) keeps the settled room and its thread.
        const settleCommitted = yield* Deferred.make<void>();
        const goOn = yield* Deferred.make<void>();
        const lateInterrupt = yield* setup({
          afterSettleCommit: Deferred.succeed(settleCommitted, undefined).pipe(
            Effect.andThen(Deferred.await(goOn)),
          ),
        });
        yield* Effect.gen(function* () {
          const bots = yield* BotsService.BotsService;
          const sql = yield* SqlClient.SqlClient;
          const opening = yield* Effect.forkChild(bots.openRoom({ project: PROJECT_A }));
          yield* Deferred.await(settleCommitted);
          const interrupting = yield* Effect.forkChild(Fiber.interrupt(opening), {
            startImmediately: true,
          });
          yield* Deferred.succeed(goOn, undefined);
          yield* Fiber.join(interrupting);
          const deleted = lateInterrupt.dispatched.filter((cmd) => cmd.type === "thread.delete");
          assert.deepStrictEqual(deleted, [], "the settled room's thread stays");
          const rows = yield* sql<{ readonly value_json: string }>`
            SELECT value_json FROM workflow_store WHERE key = ${`rooms/${PROJECT_A}`}
          `;
          assert.strictEqual(rows.length, 1);
          assert.strictEqual(JSON.parse(rows[0]!.value_json).keeper, false);
        }).pipe(Effect.provide(lateInterrupt.fullLayer));

        // 6) An interrupt that lands as the claim commits, before its release is registered, still releases it
        // (CodeRabbit r4866666146).
        const claimCommitted = yield* Deferred.make<void>();
        const claimGoOn = yield* Deferred.make<void>();
        const earlyInterrupt = yield* setup({
          afterClaimCommit: Deferred.succeed(claimCommitted, undefined).pipe(
            Effect.andThen(Deferred.await(claimGoOn)),
          ),
        });
        yield* Effect.gen(function* () {
          const bots = yield* BotsService.BotsService;
          const sql = yield* SqlClient.SqlClient;
          const opening = yield* Effect.forkChild(bots.openRoom({ project: PROJECT_A }));
          yield* Deferred.await(claimCommitted);
          const interrupting = yield* Effect.forkChild(Fiber.interrupt(opening), {
            startImmediately: true,
          });
          yield* Deferred.succeed(claimGoOn, undefined);
          yield* Fiber.join(interrupting);
          const rows = yield* sql<{ readonly value_json: string }>`
            SELECT value_json FROM workflow_store WHERE key = ${`rooms/${PROJECT_A}`}
          `;
          assert.deepStrictEqual(rows, [], "the claim was released");
        }).pipe(Effect.provide(earlyInterrupt.fullLayer));

        // 4) If the settle transaction fails on commit, openRoom must still clean up the created thread and release the claim.
        const commitFail = yield* setup({ failSettleCommit: true });
        yield* Effect.gen(function* () {
          const bots = yield* BotsService.BotsService;
          const sql = yield* SqlClient.SqlClient;
          const exit = yield* Effect.exit(bots.openRoom({ project: PROJECT_A }));
          assert.strictEqual(exit._tag, "Failure");
          const deleted = commitFail.dispatched.filter((cmd) => cmd.type === "thread.delete");
          assert.strictEqual(deleted.length, 1);
          const rows = yield* sql<{ readonly value_json: string }>`
            SELECT value_json FROM workflow_store WHERE key = ${`rooms/${PROJECT_A}`}
          `;
          assert.strictEqual(rows.length, 0);
        }).pipe(Effect.provide(commitFail.fullLayer));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "canonicalizes project paths via ProjectService and requires registered projects for set, delete, send, and openRoom",
    () =>
      Effect.gen(function* () {
        const { fullLayer } = yield* setup();
        yield* Effect.gen(function* () {
          const bots = yield* BotsService.BotsService;

          const opened = yield* bots.openRoom({ project: `${PROJECT_A}/` });
          assert.strictEqual(opened.room.keeper, false);
          // Same project without trailing slash resolves to the same room and refuses duplicate open.
          const duplicate = yield* Effect.flip(bots.openRoom({ project: PROJECT_A }));
          assert.include(duplicate.message, opened.room.threadId);

          const saved = yield* bots.set({
            name: "docs",
            record: {
              project: `${PROJECT_A}/`,
              agent: { instanceId: "claudeAgent", model: "claude-sonnet-4-5", ceiling: true },
              instructions: "Docs.",
            },
          });
          assert.strictEqual(saved.bot.project, PROJECT_A);

          const unregistered = "/tmp/bots-unregistered-project";
          assert.include(
            (yield* Effect.flip(
              bots.set({
                name: "rogue",
                record: {
                  project: unregistered,
                  agent: { instanceId: "claudeAgent", model: "claude-sonnet-4-5", ceiling: true },
                  instructions: "Rogue.",
                },
              }),
            )).message,
            "No project is registered",
          );
          assert.include(
            (yield* Effect.flip(bots.delete({ project: unregistered, name: "docs" }))).message,
            "No project is registered",
          );
          assert.include(
            (yield* Effect.flip(bots.send({ project: unregistered, text: "hi" }))).message,
            "No project is registered",
          );
          assert.include(
            (yield* Effect.flip(bots.openRoom({ project: unregistered }))).message,
            "No project is registered",
          );
        }).pipe(Effect.provide(fullLayer));
      }).pipe(Effect.scoped),
  );

  it.effect("bots.delete removes bots/<name>/memory while preserving bots/<name>/spent/*", () =>
    Effect.gen(function* () {
      const { fullLayer } = yield* setup();
      yield* Effect.gen(function* () {
        const bots = yield* BotsService.BotsService;
        const sql = yield* SqlClient.SqlClient;
        const today = dayOf(DateTime.toEpochMillis(yield* DateTime.now));

        yield* bots.set({
          name: "docs",
          record: {
            project: PROJECT_A,
            agent: { instanceId: "claudeAgent", model: "claude-sonnet-4-5", ceiling: true },
            instructions: "Docs.",
          },
        });
        yield* sql`
          INSERT INTO workflow_store (key, value_json, updated_at)
          VALUES
            (${"bots/docs/memory"}, ${JSON.stringify({ lines: ["secret project note"], applied: ["r1"] })}, ${"2026-12-09T10:00:00.000Z"}),
            (${`bots/docs/spent/${today}`}, ${JSON.stringify({ pricedUsd: 4.5, unpriced: false, runs: ["r1"] })}, ${"2026-12-09T10:00:00.000Z"})
        `;

        const del = yield* bots.delete({ project: PROJECT_A, name: "docs" });
        assert.strictEqual(del.deleted, true);

        const memRows = yield* sql<{ readonly key: string }>`
          SELECT key FROM workflow_store WHERE key = ${"bots/docs/memory"}
        `;
        assert.strictEqual(memRows.length, 0);

        const spentRows = yield* sql<{ readonly key: string }>`
          SELECT key FROM workflow_store WHERE key = ${`bots/docs/spent/${today}`}
        `;
        assert.strictEqual(spentRows.length, 1);
      }).pipe(Effect.provide(fullLayer));
    }).pipe(Effect.scoped),
  );

  it.effect(
    "bots.send starts workflow before posting with run link, refuses mismatched idempotencyKey, surfaces post errors, and classifies bare stop as usage",
    () =>
      Effect.gen(function* () {
        // 1) Failed workflows.start leaves zero posted messages.
        const failStart = yield* setup({ failOnStart: true });
        yield* Effect.gen(function* () {
          const bots = yield* BotsService.BotsService;
          yield* bots.openRoom({ project: PROJECT_A });
          const err = yield* Effect.flip(bots.send({ project: PROJECT_A, text: "@docs hi" }));
          assert.include(err.message, "workflow start failed");
          assert.strictEqual(failStart.postedMessages.length, 0);
        }).pipe(Effect.provide(failStart.fullLayer));

        // 2) When start succeeds but room post fails, return runId + posted: false + postError so caller knows bots are running.
        const failPost = yield* setup({ failOnPost: true });
        yield* Effect.gen(function* () {
          const bots = yield* BotsService.BotsService;
          yield* bots.openRoom({ project: PROJECT_A });
          const partial = yield* bots.send({ project: PROJECT_A, text: "@docs hi" });
          assert.strictEqual(partial.runId, "room-run-1");
          assert.strictEqual(partial.kind, "message");
          assert.strictEqual(partial.posted, false);
          assert.include(partial.postError ?? "", "post failed");
        }).pipe(Effect.provide(failPost.fullLayer));

        // 3) Run link in owner post, idempotency conflict check, bare stop -> usage, NFKC refusal.
        const happy = yield* setup();
        yield* Effect.gen(function* () {
          const bots = yield* BotsService.BotsService;
          yield* bots.openRoom({ project: PROJECT_A });

          const sent = yield* bots.send({
            project: PROJECT_A,
            text: "@docs check README",
            idempotencyKey: "client-key-1",
          });
          assert.strictEqual(sent.kind, "message");
          assert.strictEqual(happy.postedMessages.length, 1);
          assert.include(happy.postedMessages[0]!.text, `/workflows?run=${sent.runId}`);

          // Reusing key with identical payload succeeds idempotently.
          const retry = yield* bots.send({
            project: PROJECT_A,
            text: "@docs check README",
            idempotencyKey: "client-key-1",
          });
          assert.strictEqual(retry.runId, sent.runId);

          // Reusing key with different text or different project is refused.
          const conflictText = yield* Effect.flip(
            bots.send({
              project: PROJECT_A,
              text: "@docs different message",
              idempotencyKey: "client-key-1",
            }),
          );
          assert.match(conflictText.message, /idempotency/i);

          const conflictProject = yield* Effect.flip(
            bots.send({
              project: PROJECT_B,
              text: "@docs check README",
              idempotencyKey: "client-key-1",
            }),
          );
          assert.match(conflictProject.message, /idempotency/i);

          // Bare stop returns kind: "usage", not "stop".
          const bareStop = yield* bots.send({ project: PROJECT_A, text: "stop" });
          assert.strictEqual(bareStop.kind, "usage");

          const stopAll = yield* bots.send({ project: PROJECT_A, text: "stop @all" });
          assert.strictEqual(stopAll.kind, "stop");

          // NFKC / zero-width [bot report and >16k text are refused.
          const nfkcRefused = yield* Effect.flip(
            bots.send({ project: PROJECT_A, text: "\u200B［bot report］ room: hi" }),
          );
          assert.match(nfkcRefused.message, /bot report/i);
          const tooLong = yield* Effect.flip(
            bots.send({ project: PROJECT_A, text: "a".repeat(16_001) }),
          );
          assert.match(tooLong.message, /16,000|16000/);

          // Panel sends to an existing local keeper room also record the owner message without waking the keeper.
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            INSERT INTO workflow_store (key, value_json, updated_at)
            VALUES (${`rooms/${PROJECT_B}`}, ${JSON.stringify({ threadId: "keeper-room-b" })}, ${"2026-12-09T10:00:00.000Z"})
          `;
          const keeperSent = yield* bots.send({ project: PROJECT_B, text: "@docs keeper msg" });
          assert.strictEqual(keeperSent.kind, "message");
          const keeperPost = happy.postedMessages.find((msg) => msg.threadId === "keeper-room-b");
          assert.isDefined(keeperPost);
          assert.strictEqual(
            keeperPost?.text,
            `@docs keeper msg · /workflows?run=${keeperSent.runId}`,
          );
          assert.isFalse(happy.dispatched.some((cmd) => cmd.type === "message.dispatch"));
        }).pipe(Effect.provide(happy.fullLayer));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "RpcAuthorization requires AuthSourceControlWriteScope for bots.set with deliver branch or pr",
    () =>
      Effect.gen(function* () {
        const group = WsRpcGroup.omit(
          ...[...WsRpcGroup.requests.keys()].filter(
            (
              tag,
            ): tag is Exclude<
              keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
              typeof WS_METHODS.botsSet
            > => tag !== WS_METHODS.botsSet,
          ),
        );
        let calls = 0;
        const handlers = group.toLayerHandler(WS_METHODS.botsSet, (input) =>
          Effect.sync(() => {
            calls += 1;
            return {
              bot: {
                name: input.name,
                project: input.record.project,
                agent: input.record.agent,
                instructions: input.record.instructions,
                base: input.record.base ?? "main",
                deliver: input.record.deliver ?? "answer",
                budget: {
                  taskUsd: input.record.budget?.taskUsd ?? 1,
                  dayUsd: input.record.budget?.dayUsd ?? 5,
                },
                listen: input.record.listen ?? true,
              },
            };
          }),
        );
        const operateOnly = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.merge(handlers, RpcAuthorization.layer([AuthOrchestrationOperateScope])),
          ),
        );
        const baseRecord = {
          project: PROJECT_A,
          agent: { instanceId: "claudeAgent", model: "claude-sonnet-4-5", ceiling: true },
          instructions: "Docs.",
        };

        // Answer bot allowed with operate scope alone.
        yield* operateOnly[WS_METHODS.botsSet]({
          name: "docs",
          record: { ...baseRecord, deliver: "answer" },
        });
        assert.strictEqual(calls, 1);

        // Branch & PR bots rejected without source-control:write.
        for (const deliver of ["branch", "pr"] as const) {
          const denied = yield* Effect.flip(
            operateOnly[WS_METHODS.botsSet]({
              name: "code",
              record: { ...baseRecord, deliver },
            }),
          );
          assert.strictEqual(denied._tag, "EnvironmentAuthorizationError");
          if (denied._tag === "EnvironmentAuthorizationError") {
            assert.strictEqual(denied.requiredPermission, AuthSourceControlWriteScope);
          }
        }
        assert.strictEqual(calls, 1);

        // Allowed when session holds both operate + source-control:write.
        const withScWrite = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.merge(
              handlers,
              RpcAuthorization.layer([AuthOrchestrationOperateScope, AuthSourceControlWriteScope]),
            ),
          ),
        );
        yield* withScWrite[WS_METHODS.botsSet]({
          name: "code",
          record: { ...baseRecord, deliver: "pr" },
        });
        assert.strictEqual(calls, 2);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "matches project registry before getByWorkspaceRoot (SSRF/UNC), filters bot-store rows in SQL, exposes ceilingInstanceIds, recovers deleted rooms, reuses legacy trailing-slash rooms, and guards pendingThreadId before thread.create",
    () =>
      Effect.gen(function* () {
        // 1) Registry-first check avoids getByWorkspaceRoot on unregistered / UNC paths; exposes authoritative ceilingInstanceIds.
        let guardSawPendingThread = false;
        const sqlQueries: Array<string> = [];
        const sqlRowKeys: Array<string> = [];
        const { fullLayer, getByWorkspaceRootCalls, deletedThreadIds } = yield* setup({
          recordSqlQueries: sqlQueries,
          recordSqlRowKeys: sqlRowKeys,
          providers: [
            {
              driver: ProviderDriverKind.make("claudeAgent"),
              instanceId: ProviderInstanceId.make("claudeAgent"),
              displayName: "Claude Code",
              enabled: true,
              installed: true,
              status: "ready",
              models: [{ slug: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" }],
            } as never,
            {
              driver: ProviderDriverKind.make("acpRegistry"),
              instanceId: ProviderInstanceId.make("work"),
              displayName: "Work",
              enabled: true,
              installed: true,
              status: "ready",
              models: [{ slug: "inv-1", name: "Inv 1" }],
            } as never,
            {
              driver: ProviderDriverKind.make("acpRegistry"),
              instanceId: ProviderInstanceId.make("local-acp"),
              displayName: "Local ACP",
              enabled: true,
              installed: true,
              status: "ready",
              models: [{ slug: "local-1", name: "Local 1" }],
            } as never,
          ],
          providerInstances: {
            work: {
              id: "work",
              driver: "acpRegistry",
              config: { agentId: "invincible-agent" },
            },
            "local-acp": {
              id: "local-acp",
              driver: "acpRegistry",
              config: { source: "local", agentId: "invincible-agent" },
            },
          } as never,
        });

        yield* Effect.gen(function* () {
          const bots = yield* BotsService.BotsService;
          const sql = yield* SqlClient.SqlClient;

          // Unregistered UNC & POSIX paths must never call getByWorkspaceRoot (no filesystem stat).
          getByWorkspaceRootCalls.length = 0;
          // Nor resolve one on disk (CodeRabbit r4866666136): bots.list answers a miss from the registry alone.
          const realpathCalls: Array<unknown> = [];
          const realpathNative = NodeFS.realpathSync.native;
          NodeFS.realpathSync.native = ((path: NodeFS.PathLike) => {
            realpathCalls.push(path);
            return realpathNative(path);
          }) as typeof NodeFS.realpathSync.native;
          const missed = yield* bots
            .list({ project: "\\\\evil-host\\share\\repo" })
            .pipe(
              Effect.ensuring(
                Effect.sync(() => void (NodeFS.realpathSync.native = realpathNative)),
              ),
            );
          assert.deepStrictEqual(realpathCalls, []);
          assert.deepStrictEqual(missed.bots, []);
          assert.strictEqual(missed.room, null);
          assert.include(missed.unregistered ?? "", "No project is registered");
          yield* Effect.flip(bots.openRoom({ project: "\\\\evil-host\\share\\repo" }));
          yield* Effect.flip(bots.send({ project: "/tmp/unregistered-repo", text: "hi" }));
          yield* Effect.flip(bots.delete({ project: "/tmp/unregistered-repo", name: "docs" }));
          assert.deepStrictEqual(getByWorkspaceRootCalls, []);

          // Authoritative ceilingInstanceIds includes claudeAgent + managed "work", excludes local-acp.
          const listed = yield* bots.list({ project: PROJECT_A });
          assert.deepStrictEqual(listed.ceilingInstanceIds, ["claudeAgent", "work"]);

          // SQL filtering: historical spent/*, memory, and threads/* rows must NOT break or be read by list/send.
          yield* bots.set({
            name: "docs",
            record: {
              project: PROJECT_A,
              agent: { instanceId: "claudeAgent", model: "claude-sonnet-4-5", ceiling: true },
              instructions: "Docs.",
            },
          });
          yield* sql`
            INSERT INTO workflow_store (key, value_json, updated_at)
            VALUES
              (${"bots/docs/spent/2025-01-01"}, ${"{not-valid-json"}, ${"2025-01-01T00:00:00.000Z"}),
              (${"bots/docs/memory"}, ${"{not-valid-json"}, ${"2026-12-09T00:00:00.000Z"}),
              (${"bots/docs/threads/old-run"}, ${"{not-valid-json"}, ${"2026-12-09T00:00:00.000Z"})
          `;
          // SQL filtering (CodeRabbit r4866338819): bots.list reads the bot record, its generation (for its revision) and
          // today's spend, bots.send the record alone; neither reads past spend, memory or thread rows.
          yield* sql`
            INSERT INTO workflow_store (key, value_json, updated_at)
            VALUES (${`bots/docs/spent/${listed.day}`}, ${JSON.stringify({ pricedUsd: 0.1, unpriced: false, runs: [] })}, ${"2026-12-10T00:00:00.000Z"})
          `;
          sqlRowKeys.length = 0;
          yield* bots.list({ project: PROJECT_A });
          assert.deepStrictEqual(
            sqlRowKeys.filter((key) => key.startsWith("bots/")),
            ["bots/docs", "bots/docs/generation", `bots/docs/spent/${listed.day}`],
          );
          sqlRowKeys.length = 0;
          yield* bots.send({ project: PROJECT_A, text: "@docs hi" });
          assert.deepStrictEqual(
            sqlRowKeys.filter((key) => key.startsWith("bots/")),
            ["bots/docs"],
          );

          // Deleted room thread recovery: deleting the local room thread clears list.room and lets openRoom replace it.
          const firstRoom = yield* bots.openRoom({ project: PROJECT_A });
          deletedThreadIds.add(firstRoom.room.threadId);
          const afterDeleteList = yield* bots.list({ project: PROJECT_A });
          assert.strictEqual(afterDeleteList.room, null);
          const reopened = yield* bots.openRoom({ project: PROJECT_A });
          assert.notStrictEqual(reopened.room.threadId, firstRoom.room.threadId);

          // Legacy trailing-slash room key is recognized by list and prevents duplicate openRoom.
          yield* sql`
            INSERT INTO workflow_store (key, value_json, updated_at)
            VALUES (
              ${`rooms/${PROJECT_B}/`},
              ${JSON.stringify({ threadId: "legacy-keeper-b" })},
              ${"2026-12-09T00:00:00.000Z"}
            )
          `;
          const legacyListed = yield* bots.list({ project: PROJECT_B });
          assert.strictEqual(legacyListed.room?.threadId, "legacy-keeper-b");
          assert.strictEqual(legacyListed.room?.keeper, true);
          const dupOpen = yield* Effect.flip(bots.openRoom({ project: PROJECT_B }));
          assert.include(dupOpen.message, "legacy-keeper-b");
        }).pipe(Effect.provide(fullLayer));

        // 2) Pre-create guard: pendingThreadId is guarded by KeeperlessRoomGuard BEFORE thread.create finishes.
        let sawPendingOnCreate = false;
        let checkGuardDuringCreate: ((threadId: ThreadId) => Effect.Effect<boolean>) | null = null;
        const preCreate = yield* setup({
          onDispatch: (command) =>
            command.type === "thread.create" && checkGuardDuringCreate !== null
              ? checkGuardDuringCreate(command.threadId).pipe(
                  Effect.tap((blocked) =>
                    Effect.sync(() => {
                      sawPendingOnCreate = blocked;
                    }),
                  ),
                  Effect.asVoid,
                )
              : Effect.void,
        });
        yield* Effect.gen(function* () {
          const bots = yield* BotsService.BotsService;
          const guard = yield* KeeperlessRoomGuard.KeeperlessRoomGuard;
          checkGuardDuringCreate = (tid) =>
            guard.isKeeperlessRoom(tid).pipe(Effect.orElseSucceed(() => false));
          yield* bots.openRoom({ project: PROJECT_A });
          guardSawPendingThread = sawPendingOnCreate;
        }).pipe(Effect.provide(preCreate.fullLayer));
        assert.isTrue(guardSawPendingThread);

        // 3) Transient getThreadShell error must NOT treat a live room as deleted.
        let failShellLookup = false;
        const transientShell = yield* setup({
          threadShells: (tid) =>
            failShellLookup
              ? Effect.fail(
                  new Orchestrator.OrchestratorProjectionError({
                    threadId: tid,
                    cause: "transient read error",
                  }),
                )
              : Effect.succeed({ deletedAt: null }),
        });
        yield* Effect.gen(function* () {
          const bots = yield* BotsService.BotsService;
          const opened = yield* bots.openRoom({ project: PROJECT_A });
          failShellLookup = true;
          const listedDuringError = yield* bots.list({ project: PROJECT_A });
          assert.strictEqual(listedDuringError.room?.threadId, opened.room.threadId);
          const dupDuringError = yield* Effect.flip(bots.openRoom({ project: PROJECT_A }));
          assert.include(dupDuringError.message, opened.room.threadId);
        }).pipe(Effect.provide(transientShell.fullLayer));
      }).pipe(Effect.scoped),
  );
});

it.effect(
  "the owner's memory through Bots: listed with the cap and the switch, edited, deleted, all deleted",
  () =>
    Effect.gen(function* () {
      const { fullLayer } = yield* setup();
      yield* Effect.gen(function* () {
        const bots = yield* BotsService.BotsService;
        const { keys } = yield* BotMemory.record([
          {
            kind: "seen",
            bot: "docs",
            project: PROJECT_A,
            run: "run-1",
            sources: ["gmail"],
            text: "Standup moved to 9:30.",
          },
          {
            kind: "fact",
            bot: "docs",
            project: PROJECT_A,
            run: "run-1",
            sources: [],
            text: "Ana runs ops.",
          },
        ]);
        const listed = yield* bots.memoryList({});
        assert.deepInclude(listed, { total: 2, cap: BotMemory.CAP, recording: true });
        assert.strictEqual(listed.items.length, 2);
        const edited = yield* bots.memoryUpdate({ key: keys[0]!, text: "Standup moved to 10." });
        assert.strictEqual(edited.item.text, "Standup moved to 10.");
        const secret = yield* Effect.flip(
          bots.memoryUpdate({
            key: keys[0]!,
            text: ["ghp_", "abcdefghijklmnopqrstuvwxyz0123456789"].join(""),
          }),
        );
        assert.strictEqual(secret._tag, "BotsRequestError");
        assert.include(secret.message, "secret");
        assert.include(yield* bots.memoryDelete({ key: keys[1]! }), { removed: true });
        assert.deepInclude(yield* bots.memorySetRecording({ enabled: false }), {
          recording: false,
        });
        assert.isFalse((yield* bots.memoryList({})).recording);
        assert.deepInclude(yield* bots.memoryDeleteAll({ confirm: "delete all memory" }), {
          items: 1,
        });
        assert.strictEqual((yield* bots.memoryList({})).total, 0);
      }).pipe(Effect.provide(fullLayer));
    }),
);
