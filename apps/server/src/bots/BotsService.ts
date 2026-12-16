import {
  BOT_MESSAGE_MAX_CHARS,
  type BotActiveRun,
  type BotListItem,
  type BotRecord,
  type BotRoom,
  type BotSpentDay,
  type BotsDeleteInput,
  type BotsDeleteResult,
  type BotsMemoryDeleteAllInput,
  type BotsMemoryDeleteAllResult,
  type BotsMemoryDeleteInput,
  type BotsMemoryDeleteResult,
  type BotsMemoryListInput,
  type BotsMemoryListResult,
  type BotsMemorySetRecordingInput,
  type BotsMemorySetRecordingResult,
  type BotsMemoryUpdateInput,
  type BotsMemoryUpdateResult,
  type BotsListInput,
  type BotsListResult,
  type BotsOpenRoomInput,
  type BotsOpenRoomResult,
  BotsRequestError,
  type BotsSendInput,
  type BotsSendResult,
  type BotsSetInput,
  type BotsSetResult,
  CommandId,
  isBotReportText,
  type ModelSelection,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  addressed,
  agentDriverProblems,
  claimRoom,
  dayOf,
  dayReached,
  parseStop,
  projectTag,
  pushReportKey,
  readBot,
  releaseClaim,
  roomThread,
  rosterOf,
  settleRoom,
  STALE_RPC_CLAIM_MS,
} from "../../../../fork/workflows/lib/bot.mjs";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { BOT_ROOM_THREAD_PREFIX } from "./keeperlessRoomGuard.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkflowRuntime from "../workflows/WorkflowRuntime.ts";
import { prefixUpperBound } from "../workflows/WorkflowStore.ts";
import * as Workflows from "../workflows/Workflows.ts";
import * as WorkflowThreads from "../workflows/WorkflowThreads.ts";
import { ClaudeManagedMcpConfig } from "../fork/claudeMcpWall.ts";
import * as BotMemory from "../fork/botMemory.ts";

const BOTS_PREFIX = "bots/";
const BOTS_END = prefixUpperBound(BOTS_PREFIX);
const ROOMS_PREFIX = "rooms/";
const ROOMS_END = prefixUpperBound(ROOMS_PREFIX);
const encodeStoreJson = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const BOT_RECORD_KEY = /^bots\/([^/]+)$/u;
const ACTIVE_STATUSES = ["running", "waiting", "paused"] as const;
const CODEX_INSTANCE = /^codex\b/iu;
const STALE = Symbol("stale");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(raw: string | undefined): unknown {
  if (raw === undefined) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function parseSpentDay(value: unknown): BotSpentDay | null {
  if (
    !isRecord(value) ||
    typeof value.pricedUsd !== "number" ||
    !Number.isFinite(value.pricedUsd) ||
    typeof value.unpriced !== "boolean" ||
    !Array.isArray(value.runs) ||
    !value.runs.every((run) => typeof run === "string")
  ) {
    return null;
  }
  return { pricedUsd: value.pricedUsd, unpriced: value.unpriced, runs: value.runs };
}

function toContractBotRecord(bot: NonNullable<ReturnType<typeof readBot>["bot"]>): BotRecord {
  return {
    name: bot.name,
    project: bot.project,
    agent: {
      instanceId: bot.agent.instanceId,
      model: bot.agent.model,
      ...(bot.agent.options === undefined ? {} : { options: bot.agent.options }),
      ...(bot.agent.ceiling === undefined ? {} : { ceiling: bot.agent.ceiling }),
    },
    instructions: bot.instructions,
    base: bot.base,
    deliver: bot.deliver,
    budget: {
      taskUsd: bot.budget.taskUsd,
      dayUsd: bot.budget.dayUsd,
    },
    listen: bot.listen,
    ...(bot.notify === true ? { notify: true } : {}),
    ...(bot.tools === undefined ? {} : { tools: { mcp: [...bot.tools.mcp] } }),
    ...(bot.machine === undefined ? {} : { machine: bot.machine }),
    ...(bot.runsOn === undefined ? {} : { runsOn: bot.runsOn }),
    ...(bot.pushFrom === undefined ? {} : { pushFrom: bot.pushFrom }),
  };
}

function toStoredRecord(bot: BotRecord): Record<string, unknown> {
  return {
    project: bot.project,
    agent: {
      instanceId: bot.agent.instanceId,
      model: bot.agent.model,
      ...(bot.agent.options === undefined ? {} : { options: bot.agent.options }),
      ...(bot.agent.ceiling === undefined ? {} : { ceiling: bot.agent.ceiling }),
    },
    instructions: bot.instructions,
    base: bot.base,
    deliver: bot.deliver,
    budget: {
      taskUsd: bot.budget.taskUsd,
      dayUsd: bot.budget.dayUsd,
    },
    listen: bot.listen,
    ...(bot.notify === true ? { notify: true } : {}),
    ...(bot.tools === undefined ? {} : { tools: { mcp: [...bot.tools.mcp] } }),
    ...(bot.machine === undefined ? {} : { machine: bot.machine }),
    ...(bot.runsOn === undefined ? {} : { runsOn: bot.runsOn }),
    ...(bot.pushFrom === undefined ? {} : { pushFrom: bot.pushFrom }),
  };
}

function toContractRoom(
  entry: unknown,
  nowMs?: number,
): {
  readonly room: BotRoom | null;
  readonly claimedBy: string | null;
} {
  const thread = roomThread(entry);
  if (thread !== null) {
    return {
      room: {
        threadId: thread.threadId,
        ...(thread.environment === undefined ? {} : { environment: thread.environment }),
        keeper: thread.keeper !== false,
      },
      claimedBy: null,
    };
  }
  const claimedBy =
    isRecord(entry) && typeof entry.claimedBy === "string" && entry.claimedBy.trim() !== ""
      ? entry.claimedBy
      : null;
  const staleRpc =
    claimedBy !== null &&
    nowMs !== undefined &&
    claimedBy.startsWith("rpc:") &&
    (!isRecord(entry) ||
      typeof entry.claimedAt !== "number" ||
      nowMs - entry.claimedAt >= STALE_RPC_CLAIM_MS);
  return { room: null, claimedBy: staleRpc ? null : claimedBy };
}

function workflowNameOf(tag: string): string {
  const at = tag.lastIndexOf("@");
  return at === -1 ? tag : tag.slice(0, at);
}

export class BotsService extends Context.Service<
  BotsService,
  {
    readonly list: (input: BotsListInput) => Effect.Effect<BotsListResult, BotsRequestError>;
    readonly set: (input: BotsSetInput) => Effect.Effect<BotsSetResult, BotsRequestError>;
    readonly delete: (input: BotsDeleteInput) => Effect.Effect<BotsDeleteResult, BotsRequestError>;
    readonly openRoom: (
      input: BotsOpenRoomInput,
    ) => Effect.Effect<BotsOpenRoomResult, BotsRequestError>;
    readonly send: (input: BotsSendInput) => Effect.Effect<BotsSendResult, BotsRequestError>;
    /** The owner's memory (`apps/server/src/fork/botMemory.ts`). */
    readonly memoryList: (
      input: BotsMemoryListInput,
    ) => Effect.Effect<BotsMemoryListResult, BotsRequestError>;
    readonly memoryUpdate: (
      input: BotsMemoryUpdateInput,
    ) => Effect.Effect<BotsMemoryUpdateResult, BotsRequestError>;
    readonly memoryDelete: (
      input: BotsMemoryDeleteInput,
    ) => Effect.Effect<BotsMemoryDeleteResult, BotsRequestError>;
    readonly memoryDeleteAll: (
      input: BotsMemoryDeleteAllInput,
    ) => Effect.Effect<BotsMemoryDeleteAllResult, BotsRequestError>;
    readonly memorySetRecording: (
      input: BotsMemorySetRecordingInput,
    ) => Effect.Effect<BotsMemorySetRecordingResult, BotsRequestError>;
  }
>()("t3/bots/BotsService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const workflows = yield* Workflows.Workflows;
  const workflowDefinitions = yield* WorkflowRuntime.WorkflowDefinitions;
  const workflowThreads = yield* WorkflowThreads.WorkflowThreads;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const nextUuid = () => randomUuidV4;

  const kvGet = Effect.fnUntraced(function* (key: string) {
    const rows = yield* sql<{ readonly value_json: string }>`
      SELECT value_json FROM workflow_store WHERE key = ${key}
    `.pipe(Effect.orDie);
    return rows[0]?.value_json;
  });

  const kvSet = Effect.fnUntraced(function* (key: string, value: unknown) {
    const at = DateTime.formatIso(yield* DateTime.now);
    const json = yield* encodeStoreJson(value).pipe(Effect.orDie);
    yield* sql`
      INSERT INTO workflow_store (key, value_json, updated_at)
      VALUES (${key}, ${json}, ${at})
      ON CONFLICT (key) DO UPDATE
      SET value_json = excluded.value_json, updated_at = excluded.updated_at
    `.pipe(Effect.orDie);
  });

  const kvDelete = Effect.fnUntraced(function* (key: string) {
    yield* sql`DELETE FROM workflow_store WHERE key = ${key}`.pipe(Effect.orDie);
  });

  const kvListBotRecords = Effect.fnUntraced(function* () {
    const rows = yield* sql<{ readonly key: string; readonly value_json: string }>`
      SELECT key, value_json FROM workflow_store
      WHERE ${sql.and([
        sql`key >= ${BOTS_PREFIX}`,
        ...(BOTS_END === null ? [] : [sql`key < ${BOTS_END}`]),
        sql`key NOT LIKE 'bots/%/%'`,
      ])}
      ORDER BY key
    `.pipe(Effect.orDie);
    return rows.map((row) => ({ key: row.key, value: parseJson(row.value_json) }));
  });

  // A record's revision is a hash of its generation and stored text: any writer's change moves it, whatever the clock
  // says, and a bot deleted and recreated alike is another bot. A 53-bit hash (cyrb53) is plenty; nothing is secret.
  const revisionOf = (generationJson: string | undefined, valueJson: string) => {
    const text = `${generationJson ?? ""}\n${valueJson}`;
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let index = 0; index < text.length; index++) {
      const code = text.charCodeAt(index);
      h1 = Math.imul(h1 ^ code, 2654435761);
      h2 = Math.imul(h2 ^ code, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
  };

  const kvListBotsForDay = Effect.fnUntraced(function* (day: string) {
    const todaySpendPattern = `bots/%/spent/${day}`;
    const rows = yield* sql<{ readonly key: string; readonly value_json: string }>`
      SELECT key, value_json FROM workflow_store
      WHERE ${sql.and([
        sql`key >= ${BOTS_PREFIX}`,
        ...(BOTS_END === null ? [] : [sql`key < ${BOTS_END}`]),
        sql`(key NOT LIKE 'bots/%/%' OR key LIKE ${todaySpendPattern} OR key LIKE 'bots/%/generation')`,
      ])}
      ORDER BY key
    `.pipe(Effect.orDie);
    const generations = new Map(rows.map((row) => [row.key, row.value_json]));
    return rows.map((row) => ({
      key: row.key,
      value: parseJson(row.value_json),
      revision: revisionOf(generations.get(`${row.key}/generation`), row.value_json),
    }));
  });

  const kvFindRoom = Effect.fnUntraced(function* (
    canonicalProject: string,
    comparableProject: string,
  ) {
    const canonicalKey = roomKey(canonicalProject);
    const exact = yield* kvGet(canonicalKey);
    if (exact !== undefined) {
      return { key: canonicalKey, raw: parseJson(exact) };
    }
    const rows = yield* sql<{ readonly key: string; readonly value_json: string }>`
      SELECT key, value_json FROM workflow_store
      WHERE ${sql.and([
        sql`key >= ${ROOMS_PREFIX}`,
        ...(ROOMS_END === null ? [] : [sql`key < ${ROOMS_END}`]),
      ])}
      ORDER BY key
    `.pipe(Effect.orDie);
    for (const row of rows) {
      if (
        normalizeProjectPathForComparison(row.key.slice(ROOMS_PREFIX.length)) === comparableProject
      ) {
        return { key: row.key, raw: parseJson(row.value_json) };
      }
    }
    return { key: canonicalKey, raw: null };
  });

  const isLocalRoomDeleted = Effect.fnUntraced(function* (room: BotRoom) {
    if (room.environment !== undefined) return false;
    return yield* threads.getThreadShell(ThreadId.make(room.threadId)).pipe(
      Effect.map((shell) => shell === null || shell.deletedAt !== null),
      Effect.orElseSucceed(() => false),
    );
  });

  const withStoreTransaction = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    sql.withTransaction(effect).pipe(Effect.catchTags({ SqlError: Effect.die }));

  const roomKey = (project: string) => `rooms/${project}`;
  const botKey = (name: string) => `bots/${name}`;
  const botMemoryKey = (name: string) => `bots/${name}/memory`;
  // A bot's identity across edits: a task's memory lands only in the generation it ran for (fork/workflows/bot.ts).
  const botGenerationKey = (name: string) => `bots/${name}/generation`;

  // Match caller-supplied project paths against the registered project list before any filesystem stat.
  const findRegisteredProjectShell = Effect.fn("BotsService.findRegisteredProjectShell")(function* (
    rawProject: string,
  ) {
    const target = normalizeProjectPathForComparison(rawProject);
    const shells = yield* projects.listShells().pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("BotsService.findRegisteredProjectShell failed", { cause }),
      ),
      Effect.mapError(
        () => new BotsRequestError({ message: `Could not look up project ${rawProject}.` }),
      ),
    );
    return (
      shells.find((shell) => shell.workspaceRoot === rawProject) ??
      shells.find((shell) => normalizeProjectPathForComparison(shell.workspaceRoot) === target) ??
      null
    );
  });

  const resolveRegisteredProject = Effect.fn("BotsService.resolveRegisteredProject")(function* (
    rawProject: string,
  ) {
    const shell = yield* findRegisteredProjectShell(rawProject);
    if (shell === null) {
      return yield* new BotsRequestError({
        message: `No project is registered at ${rawProject}.`,
      });
    }
    const found = yield* projects.getByWorkspaceRoot(shell.workspaceRoot).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("BotsService.resolveRegisteredProject failed", { cause }),
      ),
      Effect.mapError(
        () => new BotsRequestError({ message: `Could not look up project ${rawProject}.` }),
      ),
    );
    if (Option.isNone(found)) {
      return yield* new BotsRequestError({
        message: `No project is registered at ${rawProject}.`,
      });
    }
    return found.value;
  });

  const resolveProviderDriver = Effect.fn("BotsService.resolveProviderDriver")(function* (
    instanceId: string,
  ) {
    const allProviders = yield* providers.getProviders.pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("BotsService.resolveProviderDriver failed to read providers", { cause }),
      ),
      Effect.mapError(
        () => new BotsRequestError({ message: "Could not read configured providers." }),
      ),
    );
    const match = allProviders.find((provider) => String(provider.instanceId) === instanceId);
    if (match === undefined) return null;
    let acpAgentId: string | null = null;
    if (match.driver === "acpRegistry") {
      const currentSettings = yield* settings.getSettings.pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("BotsService.resolveProviderDriver failed to read settings", { cause }),
        ),
        Effect.mapError(() => new BotsRequestError({ message: "Could not read server settings." })),
      );
      const entry = currentSettings.providerInstances[match.instanceId];
      const config = entry?.config;
      if (isRecord(config) && config.source !== "local" && typeof config.agentId === "string") {
        const trimmed = config.agentId.trim();
        acpAgentId = trimmed.length > 0 ? trimmed : null;
      }
    }
    return {
      driver: match.driver,
      acpAgentId,
      managedMcpConfig: (yield* ClaudeManagedMcpConfig)(),
    };
  });

  const resolveNonCodexModel = Effect.fn("BotsService.resolveNonCodexModel")(function* (
    foundProject: Effect.Success<ReturnType<typeof resolveRegisteredProject>>,
  ) {
    const currentSettings = yield* settings.getSettings.pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("BotsService.resolveNonCodexModel failed to read settings", { cause }),
      ),
      Effect.mapError(() => new BotsRequestError({ message: "Could not read server settings." })),
    );
    const allProviders = yield* providers.getProviders.pipe(Effect.orElseSucceed(() => []));
    const nonCodexProviders = allProviders.filter(
      (provider) =>
        provider.driver !== "codex" && !CODEX_INSTANCE.test(String(provider.instanceId)),
    );
    const resolved = resolveProjectSettings(
      currentSettings,
      foundProject.id,
      foundProject,
    ).settings;
    const preferred = resolveNewThreadModelSelection({
      defaultSelection: resolved.defaultModelSelection,
      fallbackSelection: resolved.fallbackModelSelection,
      providers: nonCodexProviders,
      settings: resolved,
      projectId: foundProject.id,
      now: DateTime.toEpochMillis(yield* DateTime.now),
    }).selection;
    const fallbackProvider = nonCodexProviders.find(
      (provider) => provider.enabled && provider.models.length > 0,
    );
    const modelSelection: ModelSelection =
      preferred !== null && !CODEX_INSTANCE.test(String(preferred.instanceId))
        ? preferred
        : fallbackProvider !== undefined && fallbackProvider.models[0] !== undefined
          ? {
              instanceId: fallbackProvider.instanceId,
              model: fallbackProvider.models[0].slug,
            }
          : {
              // Keeper-less rooms never run a turn; keep a valid non-Codex placeholder when no agent is configured yet.
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: "claude-sonnet-4-5",
            };
    return { projectId: foundProject.id, modelSelection };
  });

  const list: BotsService["Service"]["list"] = Effect.fn("BotsService.list")(function* (input) {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const day = dayOf(nowMs);
    const currentSettings = yield* settings.getSettings.pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("BotsService.list failed to read settings", { cause }),
      ),
      Effect.mapError(() => new BotsRequestError({ message: "Could not read server settings." })),
    );
    const workflowsEnabled = currentSettings.workflowsEnabled;
    // A path that isn't a registered project is answered from the registry alone: tagging it would resolve it on
    // disk, which for a caller-chosen path (a Windows share) is a request the server shouldn't make.
    const shell = yield* findRegisteredProjectShell(input.project);
    if (shell === null) {
      return {
        project: input.project,
        projectTag: "",
        workflowsEnabled,
        roomWorkflowRegistered: false,
        botWorkflowRegistered: false,
        room: null,
        roomClaimedBy: null,
        day,
        bots: [],
        unregistered: `No project is registered at ${input.project}.`,
      };
    }
    const canonicalProject = shell.workspaceRoot;
    const comparableProject = normalizeProjectPathForComparison(canonicalProject);
    const tag = projectTag(canonicalProject);

    let roomWorkflowRegistered = false;
    let botWorkflowRegistered = false;
    if (workflowsEnabled) {
      const files = yield* workflowDefinitions.read.pipe(
        Effect.orElseSucceed(() => ({ files: [] })),
      );
      const registered = new Set(files.files.flatMap((file) => file.workflows.map(workflowNameOf)));
      roomWorkflowRegistered = registered.has("room");
      botWorkflowRegistered = registered.has("bot");
    }

    const foundRoom = yield* kvFindRoom(canonicalProject, comparableProject);
    const parsedRoom = toContractRoom(foundRoom.raw, nowMs);
    const room =
      parsedRoom.room !== null && (yield* isLocalRoomDeleted(parsedRoom.room))
        ? null
        : parsedRoom.room;
    const claimedBy = parsedRoom.claimedBy;
    const entries = yield* kvListBotsForDay(day);

    const allProviders = yield* providers.getProviders.pipe(Effect.orElseSucceed(() => []));
    const ceilingInstanceIds = allProviders
      .filter((provider) => {
        if (provider.driver === "claudeAgent") return true;
        if (provider.driver !== "acpRegistry") return false;
        const config = currentSettings.providerInstances[provider.instanceId]?.config;
        return (
          isRecord(config) &&
          config.source !== "local" &&
          typeof config.agentId === "string" &&
          config.agentId.trim() === "invincible-agent"
        );
      })
      .map((provider) => String(provider.instanceId));

    const spentByName = new Map<string, BotSpentDay>();
    const rawBots: Array<{
      readonly name: string;
      readonly value: unknown;
      readonly revision: string;
    }> = [];
    for (const entry of entries) {
      const recordMatch = BOT_RECORD_KEY.exec(entry.key);
      if (recordMatch !== null) {
        const botName = recordMatch[1]!;
        if (
          isRecord(entry.value) &&
          typeof entry.value.project === "string" &&
          normalizeProjectPathForComparison(entry.value.project) === comparableProject
        ) {
          rawBots.push({ name: botName, value: entry.value, revision: entry.revision });
        }
        continue;
      }
      const spentMatch = /^bots\/([^/]+)\/spent\/(\d{4}-\d{2}-\d{2})$/u.exec(entry.key);
      if (spentMatch !== null && spentMatch[2] === day) {
        const parsedSpent = parseSpentDay(entry.value);
        if (parsedSpent !== null) spentByName.set(spentMatch[1]!, parsedSpent);
      }
    }

    const activeByBot = new Map<string, Array<BotActiveRun>>();
    if (workflowsEnabled) {
      const seenRunIds = new Set<string>();
      for (const status of ACTIVE_STATUSES) {
        const runs = yield* workflows.list({ status, tag }).pipe(Effect.orElseSucceed(() => []));
        for (const run of runs) {
          if (seenRunIds.has(run.runId) || run.endedAt !== null) continue;
          seenRunIds.add(run.runId);
          const botTag = run.tags?.find((candidate) => candidate.startsWith("bot:"));
          if (botTag === undefined) continue;
          const botName = botTag.slice("bot:".length);
          const bucket = activeByBot.get(botName) ?? [];
          bucket.push({
            runId: run.runId,
            title: run.title,
            status: run.status,
            detail: run.detail,
            startedAt: run.startedAt,
            updatedAt: run.updatedAt,
          });
          activeByBot.set(botName, bucket);
        }
      }
    }

    const bots: Array<BotListItem> = rawBots.map(({ name, value, revision }) => {
      const parsed = readBot(name, value);
      const record = parsed.bot === null ? null : toContractBotRecord(parsed.bot);
      const spentToday = spentByName.get(name) ?? null;
      const reached = record === null ? null : dayReached(spentToday, record.budget.dayUsd);
      return {
        name,
        record,
        problems: parsed.problems,
        spentToday,
        dayReached: reached,
        activeRuns: activeByBot.get(name) ?? [],
        revision,
      };
    });

    return {
      project: canonicalProject,
      projectTag: tag,
      workflowsEnabled,
      roomWorkflowRegistered,
      botWorkflowRegistered,
      room,
      roomClaimedBy: claimedBy,
      day,
      ceilingInstanceIds,
      bots,
    };
  });

  const set: BotsService["Service"]["set"] = Effect.fn("BotsService.set")(function* (input) {
    const project = yield* resolveRegisteredProject(input.record.project);
    const parsed = readBot(input.name, { ...input.record, project: project.workspaceRoot });
    if (parsed.bot === null) {
      return yield* new BotsRequestError({ message: parsed.problems.join("; ") });
    }
    const provider = yield* resolveProviderDriver(parsed.bot.agent.instanceId);
    const driverProblems = agentDriverProblems(parsed.bot, provider);
    if (driverProblems.length > 0) {
      return yield* new BotsRequestError({ message: driverProblems.join("; ") });
    }
    // A server the project doesn't have, or has off, would be skipped at launch without a word: refused here instead.
    if (parsed.bot.tools !== undefined) {
      const currentSettings = yield* settings.getSettings.pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("BotsService.set failed to read settings", { cause }),
        ),
        Effect.mapError(() => new BotsRequestError({ message: "Could not read server settings." })),
      );
      const servers = resolveProjectSettings(currentSettings, project.id, project).settings
        .mcpServers;
      const unusable = parsed.bot.tools.mcp.filter((name) => servers[name]?.enabled !== true);
      if (unusable.length > 0) {
        return yield* new BotsRequestError({
          message: `@${parsed.bot.name}'s tools name MCP servers this project doesn't have, or has turned off: ${unusable.join(", ")}`,
        });
      }
    }
    const normalized = toContractBotRecord(parsed.bot);
    const comparableProject = normalizeProjectPathForComparison(normalized.project);
    const key = botKey(normalized.name);
    const newGeneration = yield* nextUuid();
    const conflict = yield* withStoreTransaction(
      Effect.gen(function* () {
        const stored = yield* kvGet(key);
        // An edit opened from a record that has since changed, or gone, would undo someone else's save.
        if (
          input.expectedRevision !== undefined &&
          (stored === undefined ||
            revisionOf(yield* kvGet(botGenerationKey(normalized.name)), stored) !==
              input.expectedRevision)
        ) {
          return STALE;
        }
        const existing = parseJson(stored);
        if (
          isRecord(existing) &&
          typeof existing.project === "string" &&
          normalizeProjectPathForComparison(existing.project) !== comparableProject
        ) {
          return `@${normalized.name} belongs to another project`;
        }
        yield* kvSet(key, toStoredRecord(normalized));
        if (existing === null) yield* kvSet(botGenerationKey(normalized.name), newGeneration);
        return null;
      }),
    );
    if (conflict === STALE) {
      return yield* new BotsRequestError({
        message: `@${normalized.name} changed since you opened it: reload it and make your edit again.`,
        stale: true,
      });
    }
    if (conflict !== null) {
      return yield* new BotsRequestError({ message: conflict });
    }
    return { bot: normalized };
  });

  const remove: BotsService["Service"]["delete"] = Effect.fn("BotsService.delete")(
    function* (input) {
      const project = yield* resolveRegisteredProject(input.project);
      const comparableProject = normalizeProjectPathForComparison(project.workspaceRoot);
      const key = botKey(input.name);
      const outcome = yield* withStoreTransaction(
        Effect.gen(function* () {
          const raw = yield* kvGet(key);
          if (raw === undefined) return { deleted: false, conflict: null as string | null };
          const existing = parseJson(raw);
          if (
            isRecord(existing) &&
            typeof existing.project === "string" &&
            normalizeProjectPathForComparison(existing.project) !== comparableProject
          ) {
            return { deleted: false, conflict: `@${input.name} belongs to another project` };
          }
          yield* kvDelete(key);
          // Clear learned memory on delete so a recreated bot starts clean, while preserving spent/* daily caps.
          yield* kvDelete(botMemoryKey(input.name));
          yield* kvDelete(botGenerationKey(input.name));
          yield* kvDelete(pushReportKey(input.name));
          return { deleted: true, conflict: null as string | null };
        }),
      );
      if (outcome.conflict !== null) {
        return yield* new BotsRequestError({ message: outcome.conflict });
      }
      return { deleted: outcome.deleted };
    },
  );

  const openRoom: BotsService["Service"]["openRoom"] = Effect.fn("BotsService.openRoom")(
    function* (input) {
      const project = yield* resolveRegisteredProject(input.project);
      const comparableProject = normalizeProjectPathForComparison(project.workspaceRoot);
      const { projectId, modelSelection } = yield* resolveNonCodexModel(project);
      const claimId = `rpc:${yield* nextUuid()}`;
      const threadId = ThreadId.make(`${BOT_ROOM_THREAD_PREFIX}${yield* nextUuid()}`);
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const key = roomKey(project.workspaceRoot);

      // Check outside the write transaction whether any existing local room thread was deleted in the sidebar.
      const preFound = yield* kvFindRoom(project.workspaceRoot, comparableProject);
      const preRoom = toContractRoom(preFound.raw, nowMs).room;
      const confirmedDeletedThreadId =
        preRoom !== null && (yield* isLocalRoomDeleted(preRoom)) ? preRoom.threadId : null;

      const claimOptions = { nowMs, pendingThreadId: threadId, keeper: false as const };
      const release = withStoreTransaction(
        Effect.gen(function* () {
          const current = parseJson(yield* kvGet(key));
          const next = releaseClaim(current, claimId);
          if (next === undefined) yield* kvDelete(key);
          else yield* kvSet(key, next);
        }),
      ).pipe(Effect.ignore);

      const cleanupThread = (targetThreadId: ThreadId) =>
        threads
          .dispatch({
            type: "thread.delete",
            commandId: CommandId.make(`bot-room-cleanup:${targetThreadId}`),
            threadId: targetThreadId,
            onlyIfUnused: true,
          })
          .pipe(Effect.ignore);

      let settled = false;
      let createdThreadId: ThreadId | null = null;

      // The claim commits, with its release already attached, in one uninterruptible step: an interrupt between
      // the two would otherwise keep the claim until it expires.
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const claimed = yield* withStoreTransaction(
            Effect.gen(function* () {
              const found = yield* kvFindRoom(project.workspaceRoot, comparableProject);
              let current = found.raw;
              if (
                confirmedDeletedThreadId !== null &&
                roomThread(current)?.threadId === confirmedDeletedThreadId
              ) {
                yield* kvDelete(found.key);
                current = null;
              }
              const result = claimRoom(current, claimId, claimOptions);
              if (result.go) {
                if (found.key !== key && found.raw !== null) {
                  yield* kvDelete(found.key);
                }
                yield* kvSet(key, result.next);
              }
              // The stale claim this takes over may name its own unsettled Room thread, which only that claim
              // guarded. Read in this transaction, so a room its opener settled first is never mistaken for it.
              const displaced =
                result.go &&
                isRecord(current) &&
                roomThread(current) === null &&
                typeof current.pendingThreadId === "string" &&
                current.pendingThreadId !== threadId
                  ? ThreadId.make(current.pendingThreadId)
                  : null;
              return { ...result, displaced };
            }),
          );
          if (!claimed.go) {
            return yield* new BotsRequestError({
              message: claimed.held ?? "The project's room is already open or being opened.",
            });
          }
          return yield* restore(
            Effect.gen(function* () {
              // Deleted unused once the claim is ours, before the new thread, so it never becomes an ordinary pinned
              // thread; its late opener can no longer settle it.
              if (claimed.displaced !== null) yield* cleanupThread(claimed.displaced);
              const createCommandId = CommandId.make(`bot-room-create:${yield* nextUuid()}`);
              const pinCommandId = CommandId.make(`bot-room-pin:${yield* nextUuid()}`);

              createdThreadId = threadId;
              yield* Effect.gen(function* () {
                yield* threads.dispatch({
                  type: "thread.create",
                  commandId: createCommandId,
                  threadId,
                  projectId,
                  title: "Room",
                  titleRenamed: true,
                  modelSelection,
                  runtimeMode: "approval-required",
                  interactionMode: "default",
                  branch: null,
                  worktreePath: null,
                  createdBy: "system",
                  creationSource: "server",
                });
                yield* threads.dispatch({
                  type: "thread.pin",
                  commandId: pinCommandId,
                  threadId,
                });
              }).pipe(
                Effect.mapError(
                  (error) =>
                    new BotsRequestError({
                      message: `Could not create and pin the room thread: ${error.message}`,
                    }),
                ),
              );

              // The commit and `settled` are one step: an interrupt landing as COMMIT returns would
              // otherwise delete the thread a settled room points at.
              const settleResult = yield* Effect.uninterruptible(
                withStoreTransaction(
                  Effect.gen(function* () {
                    const current = parseJson(yield* kvGet(key));
                    const result = settleRoom(current, claimId, { threadId, keeper: false });
                    if (result.ours) {
                      yield* kvSet(key, result.next);
                    }
                    return result;
                  }),
                ).pipe(
                  Effect.tap((result) =>
                    Effect.sync(() => {
                      if (result.ours) settled = true;
                    }),
                  ),
                ),
              );
              if (!settleResult.ours) {
                return yield* new BotsRequestError({
                  message: `Another room took ${key} while this one opened.`,
                });
              }

              return { room: { threadId, keeper: false } };
            }),
          ).pipe(
            Effect.ensuring(
              Effect.suspend(() =>
                settled
                  ? Effect.void
                  : Effect.all(
                      [
                        createdThreadId !== null ? cleanupThread(createdThreadId) : Effect.void,
                        release,
                      ],
                      { discard: true },
                    ),
              ),
            ),
          );
        }),
      );
    },
  );

  const send: BotsService["Service"]["send"] = Effect.fn("BotsService.send")(function* (input) {
    const project = yield* resolveRegisteredProject(input.project);
    const text = input.text.trim();
    if (text === "") {
      return yield* new BotsRequestError({ message: "Message text cannot be blank." });
    }
    if (input.text.length > BOT_MESSAGE_MAX_CHARS) {
      return yield* new BotsRequestError({
        message: `Message text cannot exceed ${BOT_MESSAGE_MAX_CHARS} characters.`,
      });
    }
    if (isBotReportText(input.text)) {
      return yield* new BotsRequestError({
        message: "Messages starting with [bot report are reserved for bot reports.",
      });
    }
    const check = addressed(text, []);
    if (check.refused !== null) {
      return yield* new BotsRequestError({ message: check.refused });
    }

    const currentSettings = yield* settings.getSettings.pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("BotsService.send failed to read settings", { cause }),
      ),
      Effect.mapError(() => new BotsRequestError({ message: "Could not read server settings." })),
    );
    if (!currentSettings.workflowsEnabled) {
      return yield* new BotsRequestError({ message: Workflows.OFF });
    }
    const definitions = yield* workflowDefinitions.read.pipe(
      Effect.orElseSucceed(() => ({ files: [] })),
    );
    const registered = new Set(
      definitions.files.flatMap((file) => file.workflows.map(workflowNameOf)),
    );
    if (!registered.has("room")) {
      return yield* new BotsRequestError({
        message: "The room workflow is not installed on this server yet.",
      });
    }

    const entries = yield* kvListBotRecords();
    const roster = rosterOf(entries, project.workspaceRoot);
    const kind = parseStop(text, roster)?.kind ?? ("message" as const);
    const idempotencyKey = input.idempotencyKey?.trim() || `room-${yield* nextUuid()}`;

    const assertIdempotencyMatches = Effect.fnUntraced(function* () {
      const existing = yield* sql<{ readonly input_json: string }>`
        SELECT input_json FROM workflow_runs
        WHERE workflow = 'room' AND idempotency_key = ${idempotencyKey}
        LIMIT 1
      `.pipe(Effect.orDie);
      const row = existing[0];
      if (row === undefined) return;
      const previous = parseJson(row.input_json);
      if (
        !isRecord(previous) ||
        previous.project !== project.workspaceRoot ||
        previous.text !== input.text
      ) {
        return yield* new BotsRequestError({
          message: "Idempotency key was already used for a different room message.",
        });
      }
    });

    yield* assertIdempotencyMatches();

    // Start `room` before recording the owner message so a failed start leaves no orphan room post.
    const started = yield* workflows
      .start("room", { project: project.workspaceRoot, text: input.text }, { idempotencyKey })
      .pipe(Effect.mapError((error) => new BotsRequestError({ message: error.message })));

    yield* assertIdempotencyMatches();

    const foundRoom = yield* kvFindRoom(
      project.workspaceRoot,
      normalizeProjectPathForComparison(project.workspaceRoot),
    );
    const { room } = toContractRoom(foundRoom.raw);
    let posted = false;
    let postError: string | undefined;
    if (room !== null && room.environment === undefined) {
      const postResult = yield* workflowThreads
        .post({
          threadId: room.threadId,
          key: `${started.runId}/owner`,
          text: `${input.text} · /workflows?run=${started.runId}`,
          role: "user",
        })
        .pipe(Effect.result);
      if (Result.isFailure(postResult)) {
        postError = postResult.failure.reason;
        yield* Effect.logWarning(
          "BotsService.send started room run but failed to post to room thread",
          {
            project: project.workspaceRoot,
            runId: started.runId,
            threadId: room.threadId,
            error: postError,
          },
        );
      } else {
        posted = true;
      }
    }

    return {
      runId: started.runId,
      kind,
      posted,
      ...(postError === undefined ? {} : { postError }),
    };
  });

  // The owner's memory, on this server's database: its own refusals said as they are, the rest as unreadable.
  const inMemory = <A, E>(use: Effect.Effect<A, E, SqlClient.SqlClient>) =>
    use.pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.mapError(
        (error) =>
          new BotsRequestError({
            message:
              (error as { readonly _tag?: unknown })._tag === "BotMemoryError"
                ? (error as unknown as { readonly message: string }).message
                : "The owner's memory can't be read or changed on this server right now.",
          }),
      ),
    );
  return BotsService.of({
    list,
    set,
    delete: remove,
    openRoom,
    send,
    memoryList: Effect.fn("BotsService.memoryList")(function* (input) {
      return yield* inMemory(
        Effect.gen(function* () {
          return { ...(yield* BotMemory.list(input)), recording: yield* BotMemory.recording };
        }),
      );
    }),
    memoryUpdate: Effect.fn("BotsService.memoryUpdate")(function* (input) {
      return yield* inMemory(BotMemory.update(input.key, input.text));
    }),
    memoryDelete: Effect.fn("BotsService.memoryDelete")(function* (input) {
      return yield* inMemory(BotMemory.remove(input.key));
    }),
    memoryDeleteAll: Effect.fn("BotsService.memoryDeleteAll")(function* () {
      return yield* inMemory(BotMemory.removeAll());
    }),
    memorySetRecording: Effect.fn("BotsService.memorySetRecording")(function* (input) {
      yield* inMemory(BotMemory.setRecording(input.enabled));
      return { recording: input.enabled };
    }),
  });
});

export const layer = Layer.effect(BotsService, make);

const refuseUnavailable = Effect.fn("BotsService.disabled")(function* () {
  return yield* new BotsRequestError({
    message: "Bots are not available on this server.",
  });
});

export const disabled = BotsService.of({
  list: refuseUnavailable,
  set: refuseUnavailable,
  delete: refuseUnavailable,
  openRoom: refuseUnavailable,
  send: refuseUnavailable,
  memoryList: refuseUnavailable,
  memoryUpdate: refuseUnavailable,
  memoryDelete: refuseUnavailable,
  memoryDeleteAll: refuseUnavailable,
  memorySetRecording: refuseUnavailable,
});
