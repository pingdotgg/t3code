import { BOT_T3_CHANNEL, type BotToolPolicy } from "@t3tools/contracts/bots";
import { type OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ServerSettings } from "@t3tools/contracts/settings";
import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Option from "effect/Option";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as BotThreads from "../bots/BotThreads.ts";
import { botToolAllowed, mcpToolName, T3_MCP_SERVER_NAME } from "../bots/toolPolicy.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  ProjectionStoreV2,
  type ProjectionStoreV2Shape,
} from "../orchestration-v2/ProjectionStore.ts";

export const botBrowserAllowed = Effect.fn("BotBrowserAccess.allowed")(function* (input: {
  readonly thread: OrchestrationV2AppThread;
  readonly bot: BotThreads.BotThreadPolicy;
  readonly policy: BotToolPolicy;
  readonly providerInstanceId: ProviderInstanceId;
  readonly projections: ProjectionStoreV2Shape;
  readonly bots: BotThreads.BotThreads["Service"];
  readonly sql: SqlClient.SqlClient;
  readonly tool: string;
  readonly settings: ServerSettings;
  readonly projects: Option.Option<ProjectService.ProjectService["Service"]>;
}) {
  const { thread, bot, projections, sql, providerInstanceId } = input;
  const name = mcpToolName(T3_MCP_SERVER_NAME, input.tool);
  if (
    !bot.enabled ||
    bot.kind !== "personal" ||
    thread.lineage.relationshipToParent !== null ||
    thread.lineage.rootThreadId !== thread.id ||
    thread.lineage.parentThreadId != null ||
    thread.forkedFrom != null ||
    thread.delegatedFrom != null ||
    thread.guestShare != null ||
    thread.deletedAt != null ||
    thread.archivedAt != null ||
    !botToolAllowed(bot.toolPolicy, name) ||
    !botToolAllowed(input.policy, name)
  )
    return false;
  if (!resolveProjectSettings(input.settings, thread.projectId).settings.enableAgentBrowserAccess)
    return false;
  if (
    Object.values(input.settings.projectSettingsOverrides).some(
      (entry) => entry.enableAgentBrowserAccess !== undefined,
    ) &&
    (Option.isNone(input.projects) ||
      Option.isNone(yield* input.projects.value.getById(thread.projectId)))
  )
    return false;
  const shell = yield* projections.getThreadShell(thread.id);
  if (shell?.activeRunId == null || shell.providerInstanceId !== providerInstanceId) return false;
  const run = yield* projections.getRun(thread.id, shell.activeRunId);
  if (
    run === undefined ||
    run.completedAt !== null ||
    (run.providerInstanceId !== undefined && run.providerInstanceId !== providerInstanceId) ||
    run.restartContinuationOfRunId != null ||
    run.manualContinuationOfRunId != null ||
    run.usageLimitContinuationOfRunId != null
  )
    return false;
  const message = yield* projections.getRunMessage(thread.id, run.id);
  if (
    !message ||
    message.id !== run.userMessageId ||
    message.role !== "user" ||
    message.createdBy !== "user" ||
    BotThreads.isExternalMessage(message) ||
    message.creationSource === "provider" ||
    message.scheduledTaskId ||
    message.notification ||
    message.delegatedCompletion ||
    message.idleCompaction ||
    message.workflowScript
  )
    return false;
  // BotThreads defaults unrecorded messages to the owner. Server wakes need an actual turn record.
  const rows = yield* sql`
    SELECT 1 FROM bot_conversation c
    WHERE c.thread_id = ${thread.id} AND c.bot_id = ${bot.botId}
      AND c.channel = ${BOT_T3_CHANNEL} AND c.conversation_key NOT LIKE 'routine:%'
      AND c.conversation_key != 'behaviour:proactive'
      AND NOT EXISTS (SELECT 1 FROM team_relay_bot_thread WHERE thread_id = c.thread_id)
      AND NOT EXISTS (SELECT 1 FROM team_relay_bot_share WHERE thread_id = c.thread_id)
      AND (${message.creationSource} != 'server' OR EXISTS (
        SELECT 1 FROM bot_turn WHERE thread_id = c.thread_id AND bot_id = c.bot_id
          AND message_id = ${message.id}))
  `.pipe(NodeSqliteClient.readOnly);
  if (rows.length !== 1) return false;
  const asker = yield* input.bots.askerForMessage(thread.id, message.id);
  return (
    asker?.channel === BOT_T3_CHANNEL &&
    asker.id === BotThreads.T3_OWNER_ASKER.id &&
    asker.guest !== true &&
    asker.operator !== true &&
    asker.automated !== true
  );
});

export const makeBotBrowserGuard = Effect.fn("BotBrowserAccess.makeGuard")(function* () {
  const bots = yield* Effect.serviceOption(BotThreads.BotThreads);
  const sessions = yield* Effect.serviceOption(McpProviderSessions.McpProviderSessions);
  const projections = yield* Effect.serviceOption(ProjectionStoreV2);
  const settings = yield* Effect.serviceOption(ServerSettingsService);
  const projects = yield* Effect.serviceOption(ProjectService.ProjectService);
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  return Effect.fn("BotBrowserAccess.checkRequest")(function* (
    threadId: ThreadId,
    agentSessionId: string | undefined,
  ) {
    const session = Option.isSome(sessions) ? yield* sessions.value.read(threadId) : undefined;
    const bot = Option.isSome(bots) ? yield* bots.value.forThread(threadId) : undefined;
    if (!bot && !session?.capabilities?.has("bot")) return undefined;
    // Match PreviewAutomationBroker.hostAssignmentKey so queued requests cannot follow a rotation.
    if (
      !bot ||
      !session?.capabilities?.has("bot") ||
      !session.browserToolsAvailable ||
      agentSessionId !== [session.environmentId, session.providerSessionId, threadId].join("\0") ||
      Option.isNone(bots) ||
      Option.isNone(projections) ||
      Option.isNone(settings) ||
      Option.isNone(sql)
    )
      return false;
    const thread = yield* projections.value.getThread(threadId);
    const allowed = yield* botBrowserAllowed({
      thread,
      bot,
      policy: bot.toolPolicy,
      providerInstanceId: session.providerInstanceId,
      projections: projections.value,
      bots: bots.value,
      sql: sql.value,
      tool: "preview_open",
      projects,
      settings: yield* settings.value.getSettings,
    });
    return allowed ? bot : false;
  });
});
