import { McpServerName } from "@t3tools/contracts/agentTools";
import {
  ProjectId,
  SecretRef,
  TrimmedNonEmptyString,
  TrimmedString,
} from "@t3tools/contracts/baseSchemas";
import {
  ExecutionEnvironmentDescriptor,
  EnvironmentName,
  ThreadEnvMode,
} from "@t3tools/contracts/environment";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import { HostPressureLevel } from "@t3tools/contracts/resourceTelemetry";
import {
  BackgroundActivityProfile,
  BackgroundActivityProfileSelection,
  ServerSettings,
  SourceControlWritingStyleMode,
} from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { describedField } from "../../advertisedJsonSchema.ts";

const PreferenceFields = {
  environmentName: ServerSettings.fields.environmentName,
  defaultThreadEnvMode: ServerSettings.fields.defaultThreadEnvMode,
  newWorktreesStartFromOrigin: ServerSettings.fields.newWorktreesStartFromOrigin,
  enableProviderUpdateChecks: ServerSettings.fields.enableProviderUpdateChecks,
  backgroundActivity: Schema.Struct({ profile: BackgroundActivityProfileSelection }),
  sourceControlWritingStyle: Schema.Struct({
    mode: Schema.String,
    followChangeRequestTemplates: Schema.Boolean,
    customInstructions: Schema.String,
    truncated: Schema.Boolean,
  }),
  revision: Schema.String,
};
const ExpectedRevision = Schema.optionalKey(
  Schema.String.annotate({
    description: "The `revision` your read returned. If it changed since, nothing is saved.",
  }),
);
const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ServerEnvironment.ServerEnvironment,
    Settings.ServerSettingsService,
    ThreadCommandExecutor.ThreadCommandExecutor,
    HostResources.HostResources,
    McpSignIn.McpSignIn,
  ],
};
const Machine = Schema.Struct({
  pressure: Schema.Struct({
    memory: HostPressureLevel,
    cpu: HostPressureLevel,
    io: HostPressureLevel,
    disk: HostPressureLevel,
  }).annotate({
    description:
      "Whether work here is stalling, by cause. `none` is fine even when busy; `elevated` slows agents; `severe` stalls or fails them.",
  }),
  cpuCount: Schema.Number,
  cpuUsedPercent: Schema.NullOr(Schema.Number),
  memoryAvailableGb: Schema.Number,
  memoryTotalGb: Schema.Number,
  diskFreeGb: Schema.NullOr(Schema.Number),
});
const EnvironmentReadTool = Tool.make("t3_environment_read", {
  ...shared,
  description:
    "Read this server's identity, preferences and current machine load. To pick the least loaded machine, read each linked environment and compare `machine`. Providers and models: `orchestrator_capabilities`.",
  parameters: Schema.Struct({ environmentId: OrchestratorMcpEnvironmentTarget }),
  success: Schema.Struct({
    environmentId: ExecutionEnvironmentDescriptor.fields.environmentId,
    label: Schema.String,
    serverVersion: Schema.String,
    platform: ExecutionEnvironmentDescriptor.fields.platform,
    preferences: Schema.Struct(PreferenceFields),
    /** Absent from older servers. */
    machine: Schema.optionalKey(Machine),
  }),
})
  .annotate(Tool.Title, "Read this environment")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false);
const EnvironmentPreferencesTool = Tool.make("t3_environment_preferences_update", {
  ...shared,
  description:
    "Update environment preferences. Live full-access or default caller only. Omitted fields stay; `''` clears. Returns all preferences after the change; read them first with `t3_environment_read`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    environmentName: Schema.optionalKey(
      describedField(EnvironmentName, "This environment's display name. `''` clears it."),
    ),
    defaultThreadEnvMode: Schema.optionalKey(
      Schema.NullOr(ThreadEnvMode).annotate({
        description: "Where new threads run: the project checkout or a new worktree. null: unset.",
      }),
    ).annotateKey({ advertiseNull: true }),
    newWorktreesStartFromOrigin: Schema.optionalKey(
      Schema.Boolean.annotate({
        description: "New worktrees branch from the remote default branch, not the local one.",
      }),
    ),
    enableProviderUpdateChecks: Schema.optionalKey(
      Schema.Boolean.annotate({ description: "Check provider CLIs for updates." }),
    ),
    backgroundActivity: Schema.optionalKey(
      Schema.Struct({ profile: BackgroundActivityProfile }).annotate({
        description: "How hard background work may use this machine.",
      }),
    ),
    sourceControlWritingStyle: Schema.optionalKey(
      Schema.Struct({
        mode: Schema.optionalKey(SourceControlWritingStyleMode),
        customInstructions: Schema.optionalKey(TrimmedString),
        followChangeRequestTemplates: Schema.optionalKey(Schema.Boolean),
      }).annotate({ description: "How agents write commit messages and pull requests." }),
    ),
    expectedRevision: ExpectedRevision,
  }),
  success: Schema.Struct(PreferenceFields),
})
  .annotate(Tool.Title, "Update environment preferences")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);
// A secret is never a plain value: settings.json holds plain values as written.
const McpValueRead = Schema.Union([Schema.String, Schema.Struct({ stored: Schema.Boolean })]);
const McpValueWrite = Schema.Union([
  Schema.String,
  Schema.Struct({ secretRef: SecretRef, prefix: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ stored: Schema.Literal(true) }),
]);
const mcpServerFields = <Value extends Schema.Top>(value: Value) =>
  Schema.Struct({
    enabled: Schema.optionalKey(Schema.Boolean.annotate({ description: "false: keep, but off." })),
    command: Schema.optionalKey(
      describedField(TrimmedNonEmptyString, "Local server: the program to run."),
    ),
    args: Schema.optionalKey(
      Schema.Array(Schema.String).annotate({ description: "Its arguments." }),
    ),
    eager: Schema.optionalKey(Schema.Boolean),
    env: Schema.optionalKey(
      Schema.Record(TrimmedNonEmptyString, value).annotate({ description: "Its environment." }),
    ),
    url: Schema.optionalKey(
      describedField(TrimmedNonEmptyString, "Remote server: its http(s) URL. May hold `${VAR}`."),
    ),
    headers: Schema.optionalKey(
      Schema.Record(TrimmedNonEmptyString, value).annotate({
        description: "Sent on each request.",
      }),
    ),
    oauth: Schema.optionalKey(
      Schema.Struct({
        clientId: TrimmedNonEmptyString,
        clientSecret: Schema.optionalKey(value),
      }).annotate({ description: "The user's own OAuth client for this server." }),
    ),
  });
const mcpShared = {
  ...shared,
  dependencies: [...shared.dependencies, SecretRequests.SecretRequests, Project.ProjectService],
};
const McpServersReadTool = Tool.make("t3_mcp_servers_read", {
  ...mcpShared,
  description:
    "List the environment's MCP servers, or with `projectId` that project's own. A secret shows as `{ stored }`. Call before `t3_mcp_server_update` to see the names in use.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(
      describedField(ProjectId, "Read this project's entries. Ids: `t3_project_list`."),
    ),
  }),
  success: Schema.Struct({
    servers: Schema.Record(McpServerName, mcpServerFields(McpValueRead)),
    revisions: Schema.Record(McpServerName, Schema.String),
  }),
})
  .annotate(Tool.Title, "Read MCP servers")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false);
const McpServerUpdateTool = Tool.make("t3_mcp_server_update", {
  ...mcpShared,
  description:
    "Add, replace or remove (`server: null`) an environment MCP server. Live full-access or default caller only. `command` (+ `args`, `env`) or `url` (+ `headers`, `oauth` for a client the user registered, as Google's need). `eager`: start `command` with every session, not on first use (watchers, ports). A secret is `${ENV_VAR}`, `{ secretRef, prefix? }` from `request_secret`, or `{ stored: true }` to keep one. With `projectId`, that project's; `{ enabled }` alone switches the environment's there.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(describedField(ProjectId, "Change this project's entry only.")),
    name: describedField(McpServerName, "The server's name, as agents see it."),
    expectedRevision: Schema.optionalKey(
      Schema.String.annotate({
        description:
          "This server's entry in `revisions` from your read. If it changed since, nothing is saved.",
      }),
    ),
    server: Schema.NullOr(mcpServerFields(McpValueWrite)).annotate({
      description: "The entry to save under `name`. null removes it.",
    }),
  }),
  success: Schema.Struct({
    servers: Schema.Record(McpServerName, mcpServerFields(McpValueRead)),
    revisions: Schema.Record(McpServerName, Schema.String),
  }),
})
  .annotate(Tool.Title, "Add, change or remove an MCP server")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, true);
export const EnvironmentToolkit = Toolkit.make(
  EnvironmentReadTool,
  EnvironmentPreferencesTool,
  McpServersReadTool,
  McpServerUpdateTool,
);
