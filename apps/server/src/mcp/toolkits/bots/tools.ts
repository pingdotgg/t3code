import {
  BotConnectedAppCatalogEntry,
  BotFactoryCreateInput,
  BotFactoryUpdateInput,
  BotHandoff,
  BotHandoffCreateInput,
  BotHandoffId,
  BotHandle,
  BotId,
  BotInboxItemId,
  BotInboxItemStatus,
  BotManagedThreadLink,
  BotMemoryFile,
  BotMemoryReadInput,
  BotMemoryWriteInput,
  BotPlaybook,
  BotPlaybookListInput,
  BotPlaybookSaveInput,
  BotRoutineUpsertInput,
  BotSlug,
  BotSummary,
  BotThreadsLaunchInput,
  BotThreadsListInput,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderApprovalDecision,
  ProviderUserInputAnswers,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as Schema from "effect/Schema";

import * as BotConnectedAppsService from "../../../bots/BotConnectedAppsService.ts";
import * as BotEventRouter from "../../../bots/BotEventRouter.ts";
import * as BotHandoffService from "../../../bots/BotHandoffService.ts";
import * as BotMemoryService from "../../../bots/BotMemoryService.ts";
import * as BotService from "../../../bots/BotService.ts";
import * as BotStore from "../../../bots/BotStore.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const baseDeps = [
  McpInvocationContext.McpInvocationContext,
  BotService.BotService,
  BotStore.BotStore,
  BotMemoryService.BotMemoryService,
  BotHandoffService.BotHandoffService,
  BotConnectedAppsService.BotConnectedAppsService,
  BotEventRouter.BotEventRouter,
  ThreadManagementService.ThreadManagementService,
  ProjectStore.ProjectStoreV2,
];

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: baseDeps,
};

const BotListTool = Tool.make("bot_list", {
  ...shared,
  description: "List active mncode bots with handles, projects, apps, and live status.",
  parameters: Schema.Struct({
    includeArchived: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({ bots: Schema.Array(BotSummary) }),
})
  .annotate(Tool.Title, "List bots")
  .annotate(Tool.Readonly, true);

const BotDesignGuideTool = Tool.make("bot_design_guide", {
  ...shared,
  description: "Read the mncode bot design guide and capability rules.",
  success: Schema.Struct({ guide: Schema.String }),
})
  .annotate(Tool.Title, "Bot design guide")
  .annotate(Tool.Readonly, true);

const BotCreateTool = Tool.make("bot_create", {
  ...shared,
  description:
    "Create a bot after user approval (approvedByUser:true). Respects creator grant bounds; blocked in routines/handoffs.",
  parameters: BotFactoryCreateInput,
  success: Schema.Struct({ id: BotId, handle: BotHandle }),
})
  .annotate(Tool.Title, "Create bot")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const BotUpdateParameters = Schema.Struct({
  ...BotFactoryUpdateInput.fields,
  approvedByUser: Schema.optional(Schema.Boolean),
});

const BotUpdateTool = Tool.make("bot_update", {
  ...shared,
  description:
    "Update a bot's config or archive state after user approval (approvedByUser:true). Bots may only update their own record; blocked in routines/handoffs.",
  parameters: BotUpdateParameters,
  success: Schema.Struct({ id: BotId, handle: BotHandle }),
})
  .annotate(Tool.Title, "Update bot")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const BotHatchSetupTool = Tool.make("bot_hatch_setup", {
  ...shared,
  description: "Ensure the built-in @hatch bot and its standing read-only healthcheck routines.",
  parameters: Schema.Struct({
    botId: Schema.optional(BotId),
    projectId: Schema.optional(ProjectId),
  }),
  success: Schema.Struct({
    botId: BotId,
    routines: Schema.Array(Schema.Struct({ id: ScheduledTaskId, created: Schema.Boolean })),
  }),
})
  .annotate(Tool.Title, "Setup Hatch routines")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const BotRoutineNoUpdateTool = Tool.make("bot_routine_no_update", {
  ...shared,
  description: "Mark the current routine/healthcheck run silent so no unread alert is emitted.",
  parameters: Schema.Struct({
    threadId: Schema.optional(ThreadId),
    runId: Schema.optional(RunId),
  }),
  success: Schema.Struct({ markedSilent: Schema.Boolean }),
})
  .annotate(Tool.Title, "Mark routine silent")
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const BotSpawnThreadTool = Tool.make("bot_spawn_thread", {
  ...shared,
  description: "Launch a nested thread owned by a bot in an assigned project.",
  parameters: BotThreadsLaunchInput,
  success: Schema.Struct({ threadId: ThreadId, link: BotManagedThreadLink }),
})
  .annotate(Tool.Title, "Spawn bot thread")
  .annotate(Tool.Destructive, false);

const BotListThreadsTool = Tool.make("bot_list_threads", {
  ...shared,
  description: "List threads linked to a bot.",
  parameters: BotThreadsListInput,
  success: Schema.Struct({ threads: Schema.Array(BotManagedThreadLink) }),
})
  .annotate(Tool.Title, "List bot threads")
  .annotate(Tool.Readonly, true);

const BotMemoryReadTool = Tool.make("bot_memory_read", {
  ...shared,
  description: "Read a bot memory file (IDENTITY.md, MEMORY.md, topics/*.md, playbooks/*.md).",
  parameters: BotMemoryReadInput,
  success: Schema.Struct({ file: Schema.NullOr(BotMemoryFile) }),
})
  .annotate(Tool.Title, "Read bot memory")
  .annotate(Tool.Readonly, true);

const BotMemoryWriteTool = Tool.make("bot_memory_write", {
  ...shared,
  description: "Write a bot memory file with optional expectedSha256 optimistic concurrency.",
  parameters: BotMemoryWriteInput,
  success: Schema.Struct({ file: BotMemoryFile }),
})
  .annotate(Tool.Title, "Write bot memory")
  .annotate(Tool.Destructive, false);

const BotPlaybookListTool = Tool.make("bot_playbook_list", {
  ...shared,
  description: "List playbooks stored for a bot.",
  parameters: BotPlaybookListInput,
  success: Schema.Struct({ playbooks: Schema.Array(BotPlaybook) }),
})
  .annotate(Tool.Title, "List bot playbooks")
  .annotate(Tool.Readonly, true);

const BotPlaybookSaveTool = Tool.make("bot_playbook_save", {
  ...shared,
  description: "Save a Markdown playbook for a bot.",
  parameters: BotPlaybookSaveInput,
  success: Schema.Struct({ playbook: BotPlaybook }),
})
  .annotate(Tool.Title, "Save bot playbook")
  .annotate(Tool.Destructive, false);

const BotHandoffCreateTool = Tool.make("bot_handoff_create", {
  ...shared,
  description: "Create a loop-safe, depth-bounded handoff from one bot to another.",
  parameters: BotHandoffCreateInput,
  success: Schema.Struct({ handoff: BotHandoff }),
})
  .annotate(Tool.Title, "Create bot handoff")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const BotConnectedAppsListTool = Tool.make("bot_connected_apps_list", {
  ...shared,
  description: "List configured and available connected apps for bots.",
  success: Schema.Struct({ apps: Schema.Array(BotConnectedAppCatalogEntry) }),
})
  .annotate(Tool.Title, "List bot connected apps")
  .annotate(Tool.Readonly, true);

const BotManageTool = Tool.make("bot_manage", {
  ...shared,
  description:
    "Manage bots safely (`get`, `delete`, `memory_list`, `memory_delete`, `playbook_delete`, `routines_list`, `routines_upsert`, `routines_delete`, `routines_run_test`, `handoffs_list`, `handoffs_cancel`, `inbox_list`, `inbox_respond`, `inbox_dismiss`, `connected_apps_setup_recipe`, `settings_get`). Deleting a bot needs `approvedByUser: true`; `IDENTITY.md` cannot be deleted; webhook secrets stay redacted.",
  parameters: Schema.Struct({
    action: Schema.Literals([
      "get",
      "delete",
      "memory_list",
      "memory_delete",
      "playbook_delete",
      "routines_list",
      "routines_upsert",
      "routines_delete",
      "routines_run_test",
      "handoffs_list",
      "handoffs_cancel",
      "inbox_list",
      "inbox_respond",
      "inbox_dismiss",
      "connected_apps_setup_recipe",
      "settings_get",
    ]),
    botId: Schema.optional(BotId),
    approvedByUser: Schema.optional(Schema.Boolean),
    relativePath: Schema.optional(TrimmedNonEmptyString),
    slug: Schema.optional(BotSlug),
    scheduledTaskId: Schema.optional(ScheduledTaskId),
    title: Schema.optional(TrimmedNonEmptyString),
    prompt: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(65_536))),
    projectId: Schema.optional(ProjectId),
    schedule: Schema.optional(BotRoutineUpsertInput.fields.schedule),
    enabled: Schema.optional(Schema.Boolean),
    playbookSlug: Schema.optional(Schema.NullOr(BotSlug)),
    handoffId: Schema.optional(BotHandoffId),
    reason: Schema.optional(Schema.String),
    itemId: Schema.optional(BotInboxItemId),
    status: Schema.optional(BotInboxItemStatus),
    decision: Schema.optional(ProviderApprovalDecision),
    answers: Schema.optional(ProviderUserInputAnswers),
    appId: Schema.optional(TrimmedNonEmptyString),
    limit: Schema.optional(BotThreadsListInput.fields.limit),
  }),
  success: Schema.Struct({ result: Schema.Unknown }),
})
  .annotate(Tool.Title, "Manage mncode bots")
  .annotate(Tool.Destructive, true);

export const BotsToolkit = Toolkit.make(
  BotListTool,
  BotDesignGuideTool,
  BotCreateTool,
  BotUpdateTool,
  BotHatchSetupTool,
  BotRoutineNoUpdateTool,
  BotSpawnThreadTool,
  BotListThreadsTool,
  BotMemoryReadTool,
  BotMemoryWriteTool,
  BotPlaybookListTool,
  BotPlaybookSaveTool,
  BotHandoffCreateTool,
  BotConnectedAppsListTool,
  BotManageTool,
);
