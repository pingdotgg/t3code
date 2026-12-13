import {
  CodespacesListResult,
  CodespacesRunInput,
  CodespacesOperation,
  BackgroundActivityProfile,
  BackgroundActivityProfileSelection,
  ExecutionEnvironmentDescriptor,
  HostPressureLevel,
  McpServerName,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  ProjectId,
  ServerSettings,
  SecretRef,
  ServerSettingsPatch,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { Tool, Toolkit } from "effect/ai";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Codespaces from "../../../codespaces/Codespaces.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const PreferenceFields = {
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
};
const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    Codespaces.Codespaces,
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
    "Server identity, settings, machine load. Compare linked machines. Models: orchestrator_capabilities.",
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
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const EnvironmentPreferencesTool = Tool.make("t3_environment_preferences_update", {
  ...shared,
  description:
    "Update environment preferences, live full-access/default only. Omitted fields stay; empty customInstructions clears.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    defaultThreadEnvMode: ServerSettingsPatch.fields.defaultThreadEnvMode,
    newWorktreesStartFromOrigin: ServerSettingsPatch.fields.newWorktreesStartFromOrigin,
    enableProviderUpdateChecks: ServerSettingsPatch.fields.enableProviderUpdateChecks,
    backgroundActivity: Schema.optionalKey(Schema.Struct({ profile: BackgroundActivityProfile })),
    sourceControlWritingStyle: ServerSettingsPatch.fields.sourceControlWritingStyle,
  }),
  success: Schema.Struct(PreferenceFields),
}).annotate(Tool.Destructive, true);
const CodespacesListTool = Tool.make("codespaces_list", {
  ...shared,
  description: "List Codespaces via host GitHub identity without starting compute.",
  success: CodespacesListResult,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const CodespacesRunTool = Tool.make("codespaces_run", {
  ...shared,
  description:
    "Codespaces: create from github/codespaces-blank, projectId copies committed branch (no origin/devcontainer). Setup needs memory caps; failure keeps files. Full-access + opt-in, idle even with force. Start/create bills, delete loses unpushed work. Retry clientRequestId; codespaces_status.",
  parameters: Schema.Struct({
    input: CodespacesRunInput.mapMembers(([create, ...actions]) => [
      create.mapFields(Struct.omit(["projectHost"])),
      ...actions,
    ]),
  }),
  success: CodespacesOperation,
}).annotate(Tool.Destructive, true);
const CodespacesStatusTool = Tool.make("codespaces_status", {
  ...shared,
  description: "Read Codespace operations and identities without credentials or compute changes.",
  success: Schema.Struct({ operations: Schema.Array(CodespacesOperation) }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
// A secret is never a plain value: settings.json holds plain values as written.
const McpValueRead = Schema.Union([Schema.String, Schema.Struct({ stored: Schema.Boolean })]);
const McpValueWrite = Schema.Union([
  Schema.String,
  Schema.Struct({ secretRef: SecretRef, prefix: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ stored: Schema.Literal(true) }),
]);
const mcpServerFields = <Value extends Schema.Top>(value: Value) =>
  Schema.Struct({
    enabled: Schema.optionalKey(Schema.Boolean),
    command: Schema.optionalKey(TrimmedNonEmptyString),
    args: Schema.optionalKey(Schema.Array(Schema.String)),
    env: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, value)),
    url: Schema.optionalKey(TrimmedNonEmptyString),
    headers: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, value)),
    oauth: Schema.optionalKey(
      Schema.Struct({
        clientId: TrimmedNonEmptyString,
        clientSecret: Schema.optionalKey(value),
      }),
    ),
  });
const mcpShared = {
  ...shared,
  dependencies: [...shared.dependencies, SecretRequests.SecretRequests, Project.ProjectService],
};
const McpServersReadTool = Tool.make("t3_mcp_servers_read", {
  ...mcpShared,
  description:
    "List agent MCP servers. projectId scopes to project entries. Secrets show only { stored }.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
  }),
  success: Schema.Struct({
    servers: Schema.Record(McpServerName, mcpServerFields(McpValueRead)),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const McpServerUpdateTool = Tool.make("t3_mcp_server_update", {
  ...mcpShared,
  description:
    "Set agent MCP (null deletes). Live full-access/default. command+args/env or registered OAuth url+headers/oauth. Secrets: ${ENV_VAR}, {secretRef,prefix?} or {stored:true}. projectId scopes; {enabled} toggles inherited server.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
    name: McpServerName,
    server: Schema.NullOr(mcpServerFields(McpValueWrite)),
  }),
  success: Schema.Struct({
    servers: Schema.Record(McpServerName, mcpServerFields(McpValueRead)),
  }),
}).annotate(Tool.Destructive, true);
export const EnvironmentToolkit = Toolkit.make(
  EnvironmentReadTool,
  EnvironmentPreferencesTool,
  McpServersReadTool,
  McpServerUpdateTool,
  CodespacesListTool,
  CodespacesRunTool,
  CodespacesStatusTool,
);
