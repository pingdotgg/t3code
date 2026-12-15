import {
  AppDestination,
  BackgroundActivityProfileSelection,
  ExecutionEnvironmentDescriptor,
  HostPressureLevel,
  McpServerName,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  ProjectId,
  ServerSettings,
  SecretRef,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import * as AppControl from "../../../appControl/AppControl.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as Keybindings from "../../../keybindings.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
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
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ServerEnvironment.ServerEnvironment,
    Settings.ServerSettingsService,
    Keybindings.Keybindings,
    AppControl.AppControl,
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
// Settings and keybindings travel as plain JSON; their full schemas would bloat every tool list.
const SettingsObject = Schema.Record(Schema.String, Schema.Unknown);
const KeybindingFields = {
  key: Schema.String.annotate({
    description: 'e.g. "mod+shift+k"; mod is cmd on macOS, ctrl elsewhere.',
  }),
  command: Schema.String.annotate({ description: "From `t3_keybindings_read`." }),
  when: Schema.optionalKey(Schema.String.annotate({ description: 'e.g. "!terminalFocus".' })),
};
const KeybindingRuleView = Schema.Struct({
  key: Schema.String,
  command: Schema.String,
  when: Schema.optionalKey(Schema.String),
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
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const SettingsReadTool = Tool.make("t3_environment_settings_read", {
  ...shared,
  description:
    "Read this server's settings, as on the Settings page. Secrets come back redacted. Pass `keys` to read only some.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    keys: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
  success: Schema.Struct({ settings: SettingsObject }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const SettingsUpdateTool = Tool.make("t3_environment_settings_update", {
  ...shared,
  description:
    "Change this server's settings. `patch` uses the keys and shapes of `t3_environment_settings_read`; omitted keys are unchanged. Live full-access or default caller thread only. Use `t3_mcp_server_update` for MCP servers. Only the user can grant browser or device access, enable preview tunnels or waive device approval.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    patch: SettingsObject,
  }),
  success: Schema.Struct({ settings: SettingsObject }),
}).annotate(Tool.Destructive, true);
const KeybindingsReadTool = Tool.make("t3_keybindings_read", {
  ...shared,
  description: "List this server's keyboard shortcuts and every command a shortcut can run.",
  parameters: Schema.Struct({ environmentId: OrchestratorMcpEnvironmentTarget }),
  success: Schema.Struct({
    keybindings: Schema.Array(KeybindingRuleView),
    commands: Schema.Array(Schema.String),
    issues: Schema.Array(Schema.String),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const KeybindingUpsertTool = Tool.make("t3_keybinding_upsert", {
  ...shared,
  description:
    "Add a keyboard shortcut, or change one by passing the current binding as `replace`. Live full-access or default caller thread only.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...KeybindingFields,
    replace: Schema.optionalKey(Schema.Struct(KeybindingFields)),
  }),
  success: Schema.Struct({ keybindings: Schema.Array(KeybindingRuleView) }),
}).annotate(Tool.Destructive, true);
const KeybindingRemoveTool = Tool.make("t3_keybinding_remove", {
  ...shared,
  description:
    "Remove a keyboard shortcut, matched exactly as `t3_keybindings_read` lists it. Live full-access or default caller thread only.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...KeybindingFields,
  }),
  success: Schema.Struct({ keybindings: Schema.Array(KeybindingRuleView) }),
}).annotate(Tool.Destructive, true);
const AppCommandTool = Tool.make("t3_app_command", {
  ...shared,
  description:
    "Run a command from `t3_keybindings_read` in the user's T3 Code window, the one they used last, as if they pressed its shortcut. Sending or dictating in their composer stays theirs. Live full-access or default caller thread only.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    command: Schema.String.annotate({ description: 'e.g. "terminal.toggle".' }),
  }),
  success: Schema.Struct({ ran: Schema.Boolean }),
}).annotate(Tool.Destructive, true);
const AppNavigateTool = Tool.make("t3_app_navigate", {
  ...shared,
  description:
    "Show a page in the user's T3 Code window, the one they used last: a thread from this environment, a settings section, usage, or pull requests. Live full-access or default caller thread only.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    to: AppDestination,
  }),
  success: Schema.Struct({ ran: Schema.Boolean }),
});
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
    "List the MCP servers this environment gives agents, or with `projectId` that project's own entries. A secret shows as `{ stored }`.",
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
    "Add, replace or remove (`server: null`) an MCP server this environment gives agents. Live full-access or default caller only. `command` (+ `args`, `env`) or `url` (+ `headers`, `oauth` for a client the user registered with a server that needs one, such as Google's). Values are saved as written, so a secret is `${ENV_VAR}`, `{ secretRef, prefix? }` from `request_secret`, or `{ stored: true }` to keep one. With `projectId`, that project only; there `{ enabled }` alone switches the environment's server.",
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
  SettingsReadTool,
  SettingsUpdateTool,
  KeybindingsReadTool,
  KeybindingUpsertTool,
  KeybindingRemoveTool,
  AppCommandTool,
  AppNavigateTool,

  McpServersReadTool,
  McpServerUpdateTool,
);
