import {
  type AppAction,
  type McpServerConfig,
  type McpServerProjectOverride,
  type McpServerVariable,
  type SecretRef,
  AppCommand,
  KeybindingRule,
  OrchestratorMcpFailure,
  ProjectId,
  ClientServerSettingsPatch,
  ServerSettings,
  ServerSettingsPatch,
  STATIC_KEYBINDING_COMMANDS,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { compileResolvedKeybindingRule } from "@t3tools/shared/keybindings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AppControl from "../../../appControl/AppControl.ts";
import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as Keybindings from "../../../keybindings.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import { redactMcpServerSecrets } from "../../../mcpServerSecrets.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller, threadNotFound, unavailable } from "../../threadAccess.ts";
import { EnvironmentToolkit } from "./tools.ts";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const MARK = /^\p{M}/u;

// Keep whole grapheme clusters within the code point limit so a flag or joined emoji is never cut.
function cutInstructions(text: string, limit: number) {
  const starts: number[] = [];
  let count = 0;
  for (const { index, segment } of graphemes.segment(text)) {
    count += Array.from(segment).length;
    if (count > limit) {
      // Segmenter splits some dependent vowel signs (Myanmar ါ) off their letter; drop the letter too.
      let end = index;
      while (end > 0 && MARK.test(text.slice(end, end + 2))) end = starts.pop() ?? 0;
      return { text: text.slice(0, end), truncated: true };
    }
    starts.push(index);
  }
  return { text, truncated: false };
}

export function preferences(settings: ServerSettings) {
  const {
    defaultThreadEnvMode,
    newWorktreesStartFromOrigin,
    enableProviderUpdateChecks,
    backgroundActivity,
    sourceControlWritingStyle,
  } = settings;
  const instructions = cutInstructions(sourceControlWritingStyle.customInstructions, 4000);
  return {
    defaultThreadEnvMode,
    newWorktreesStartFromOrigin,
    enableProviderUpdateChecks,
    backgroundActivity: { profile: backgroundActivity.profile },
    sourceControlWritingStyle: {
      ...sourceControlWritingStyle,
      customInstructions: instructions.text,
      truncated: instructions.truncated,
    },
  };
}
type McpServerEntry = McpServerConfig | McpServerProjectOverride;

/** MCP servers as `t3_mcp_servers_read` shows them: a secret only as `{ stored }`. */
function mcpServersView(servers: { readonly [name: string]: McpServerEntry }) {
  const values = (variables: ReadonlyArray<McpServerVariable>) =>
    Object.fromEntries(
      variables.map((variable) => [
        variable.name,
        variable.sensitive ? { stored: variable.value !== "" } : variable.value,
      ]),
    );
  return {
    servers: Object.fromEntries(
      Object.entries(servers).map(([name, { enabled, transport }]) => [
        name,
        transport === undefined
          ? { enabled }
          : transport.type === "stdio"
            ? {
                enabled,
                command: transport.command,
                args: transport.args,
                env: values(transport.env),
              }
            : {
                enabled,
                url: transport.url,
                headers: values(transport.headers),
                ...(transport.oauth === undefined
                  ? {}
                  : {
                      oauth: {
                        clientId: transport.oauth.clientId,
                        ...(transport.oauth.clientSecret === undefined
                          ? {}
                          : {
                              clientSecret: transport.oauth.clientSecret.sensitive
                                ? { stored: transport.oauth.clientSecret.value !== "" }
                                : transport.oauth.clientSecret.value,
                            }),
                      },
                    }),
              },
      ]),
    ),
  };
}

type McpValue =
  | string
  | { readonly secretRef: SecretRef; readonly prefix?: string }
  | { readonly stored: true };
interface McpServerInput {
  readonly enabled?: boolean;
  readonly command?: string;
  readonly args?: ReadonlyArray<string>;
  readonly env?: { readonly [name: string]: McpValue };
  readonly url?: string;
  readonly headers?: { readonly [name: string]: McpValue };
  readonly oauth?: { readonly clientId: string; readonly clientSecret?: McpValue };
}
const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const mcpServerConfig = Effect.fn("EnvironmentToolkit.mcpServerConfig")(function* (
  server: McpServerInput,
  existing: McpServerEntry | undefined,
  projectId: ProjectId | undefined,
) {
  if ((server.command === undefined) === (server.url === undefined)) {
    return yield* invalid("Give either `command` or `url`.");
  }
  if (server.command !== undefined && server.headers !== undefined) {
    return yield* invalid("`headers` go with `url`.");
  }
  if (server.url !== undefined && (server.args !== undefined || server.env !== undefined)) {
    return yield* invalid("`args` and `env` go with `command`.");
  }
  if (server.command !== undefined && server.oauth !== undefined) {
    return yield* invalid("`oauth` goes with `url`.");
  }
  const entries = Object.entries(
    (server.command === undefined ? server.headers : server.env) ?? {},
  );
  // Keys are stored per transport (env or header), so one survives only on the same transport.
  const transport = existing?.transport;
  const sameTransport =
    transport !== undefined && (server.command !== undefined) === (transport.type === "stdio");
  const stored = new Set(
    (!sameTransport ? [] : transport.type === "stdio" ? transport.env : transport.headers).flatMap(
      (variable) => (variable.sensitive && variable.value !== "" ? [variable.name] : []),
    ),
  );
  // Checked before any secretRef is used: each one is good for a single save.
  for (const [name, value] of entries) {
    if (typeof value === "string") continue;
    if ("stored" in value && !stored.has(name)) {
      return yield* invalid(`No secret is stored for ${name}.`);
    }
    if ("secretRef" in value && projectId === undefined) {
      return yield* invalid("A `secretRef` can only be used from the thread that asked for it.");
    }
  }
  const oauthSecret = server.oauth?.clientSecret;
  const storedOAuthSecret =
    transport?.type === "http" &&
    transport.oauth?.clientSecret?.sensitive === true &&
    transport.oauth.clientSecret.value !== "";
  if (oauthSecret !== undefined && typeof oauthSecret !== "string") {
    if ("stored" in oauthSecret && !storedOAuthSecret) {
      return yield* invalid("No OAuth client secret is stored for this server.");
    }
    if ("secretRef" in oauthSecret && projectId === undefined) {
      return yield* invalid("A `secretRef` can only be used from the thread that asked for it.");
    }
  }
  const secretRequests = yield* SecretRequests.SecretRequests;
  const variables = yield* Effect.forEach(
    entries,
    ([name, value]): Effect.Effect<McpServerVariable, OrchestratorMcpFailure> =>
      typeof value === "string"
        ? Effect.succeed({ name, value, sensitive: false })
        : "stored" in value
          ? Effect.succeed({ name, value: "", sensitive: true, valueRedacted: true })
          : secretRequests.consume({ ref: value.secretRef, projectId: projectId! }).pipe(
              Effect.mapError((error) => invalid(error.message)),
              Effect.map((secret) => ({
                name,
                value: (value.prefix ?? "") + secret,
                sensitive: true,
              })),
            ),
  );
  const clientSecret =
    oauthSecret === undefined
      ? undefined
      : typeof oauthSecret === "string"
        ? { value: oauthSecret, sensitive: false }
        : "stored" in oauthSecret
          ? { value: "", sensitive: true, valueRedacted: true }
          : yield* secretRequests
              .consume({ ref: oauthSecret.secretRef, projectId: projectId! })
              .pipe(
                Effect.mapError((error) => invalid(error.message)),
                Effect.map((secret) => ({
                  value: (oauthSecret.prefix ?? "") + secret,
                  sensitive: true,
                })),
              );
  const oauth =
    server.oauth === undefined
      ? {}
      : {
          oauth: {
            clientId: server.oauth.clientId,
            ...(clientSecret === undefined ? {} : { clientSecret }),
          },
        };
  return {
    enabled: server.enabled ?? true,
    transport:
      server.command === undefined
        ? { type: "http" as const, url: server.url!, headers: variables, ...oauth }
        : {
            type: "stdio" as const,
            command: server.command,
            args: server.args ?? [],
            env: variables,
          },
  } satisfies McpServerConfig;
});

/** A project's entry: its own server, or with only `enabled`, a switch on the environment's. */
const projectServerEntry = Effect.fn("EnvironmentToolkit.projectServerEntry")(function* (
  server: McpServerInput,
  existing: McpServerProjectOverride | undefined,
  inherited: McpServerConfig | undefined,
  projectId: ProjectId | undefined,
) {
  if (server.command !== undefined || server.url !== undefined) {
    return yield* mcpServerConfig(server, existing, projectId);
  }
  if (server.args !== undefined || server.env !== undefined || server.headers !== undefined) {
    return yield* invalid(
      "Give `command` or `url`, or only `enabled` to switch the environment's.",
    );
  }
  if (inherited === undefined) {
    return yield* invalid("The environment has no server by that name to switch.");
  }
  return { enabled: server.enabled ?? true } satisfies McpServerProjectOverride;
});

const requireProject = Effect.fn("EnvironmentToolkit.requireProject")(function* (
  projectId: ProjectId,
) {
  const projects = yield* Project.ProjectService;
  const project = yield* projects.getById(projectId).pipe(Effect.mapError(unavailable));
  if (Option.isNone(project)) return yield* invalid("The project was not found.");
});

const GB = 1e9;
const gigabytes = (bytes: number) => Math.round((bytes / GB) * 10) / 10;

const machine = Effect.gen(function* () {
  const hostResources = yield* HostResources.HostResources;
  const [snapshot, pressure] = yield* Effect.all([hostResources.read, hostResources.readPressure], {
    concurrency: "unbounded",
  });
  return {
    pressure: {
      memory: pressure.memory,
      cpu: pressure.cpu,
      io: pressure.io,
      disk: pressure.disk,
    },
    cpuCount: snapshot.cpuCount,
    cpuUsedPercent:
      snapshot.cpuUtilization === null ? null : Math.round(snapshot.cpuUtilization * 100),
    memoryAvailableGb: gigabytes(snapshot.availableMemoryBytes),
    memoryTotalGb: gigabytes(snapshot.totalMemoryBytes),
    diskFreeGb:
      snapshot.diskFreeBytes === undefined || snapshot.diskFreeBytes === null
        ? null
        : gigabytes(snapshot.diskFreeBytes),
  };
});

const SETTINGS_KEYS = new Set(Object.keys(ServerSettings.fields));
// These choices grant agent capabilities or require checks specific to the Settings UI.
const USER_MANAGED_KEYS = new Set([
  "deviceHosts",
  "agentFeedback",
  "workflowsEnabled",
  "threadGroupsEnabled",
  "disabledSkills",
  "disabledAgentMcpServers",
  "setAgentMcpServerOff",
  "mcpGatewayEnabled",
]);
const PATCH_KEYS = new Set(Object.keys(ClientServerSettingsPatch.fields));
// The theme, appearance and sidebar row layout defaults `t3_theme_set` writes.
const THEME_KEYS = new Set(
  Object.keys(ServerSettingsPatch.fields).filter(
    (key) => !PATCH_KEYS.has(key) && key.startsWith("default"),
  ),
);

const decodePatch = Schema.decodeUnknownEffect(ClientServerSettingsPatch);
const encodeSettings = Schema.encodeEffect(ServerSettings);
const decodeKeybinding = Schema.decodeUnknownEffect(KeybindingRule);
const decodeAppCommand = Schema.decodeUnknownEffect(AppCommand);

const settingsView = (settings: ServerSettings, keys: ReadonlyArray<string> | undefined) =>
  encodeSettings(Settings.redactServerSettingsForClient(settings, { secretReferences: true })).pipe(
    Effect.mapError(unavailable),
    Effect.map((encoded) =>
      keys === undefined
        ? encoded
        : Object.fromEntries(Object.entries(encoded).filter(([key]) => keys.includes(key))),
    ),
  );

/** Whether `next` lets agents use a skill, the browser or a device anywhere `current` did not. */
function grantsAgentAccess(current: ServerSettings, next: ServerSettings): boolean {
  const projectIds = new Set([
    ...Object.keys(current.projectSettingsOverrides),
    ...Object.keys(next.projectSettingsOverrides),
  ]);
  return [null, ...[...projectIds].map((id) => ProjectId.make(id))].some((projectId) => {
    const before = resolveProjectSettings(current, projectId).settings;
    const after = resolveProjectSettings(next, projectId).settings;
    return (
      (after.enableAgentBrowserAccess && !before.enableAgentBrowserAccess) ||
      (after.enableAgentDeviceAccess && !before.enableAgentDeviceAccess) ||
      before.disabledSkills.some((name) => !after.disabledSkills.includes(name))
    );
  });
}

/** Whether `next` lets new devices connect unapproved, or other clients reach local ports, where `current` did not. */
function opensConnections(current: ServerSettings, next: ServerSettings): boolean {
  return (
    (current.requireConnectDeviceApproval && !next.requireConnectDeviceApproval) ||
    (!current.enablePreviewTunnel && next.enablePreviewTunnel)
  );
}

/** Every MCP server as a client sees it, keyed by project, with `""` for the environment's own. */
const mcpServersByScope = (settings: ServerSettings) => {
  const { mcpServers, projectSettingsOverrides } = redactMcpServerSecrets(settings);
  return Object.fromEntries(
    [
      ["", mcpServers] as const,
      ...Object.entries(projectSettingsOverrides).map(
        ([projectId, entry]) => [projectId, entry.mcpServers ?? {}] as const,
      ),
    ].filter(([, servers]) => Object.keys(servers).length > 0),
  );
};

/**
 * Whether `next` changes an MCP server. A redacted secret sent back as read compares equal, so an
 * agent can rewrite a project's other overrides as long as it keeps that project's `mcpServers`.
 */
const changesMcpServers = (current: ServerSettings, next: ServerSettings) =>
  !Equal.equals(mcpServersByScope(current), mcpServersByScope(next));

const keybindingsView = (keybindings: ResolvedKeybindingsConfig) =>
  keybindings.map(Keybindings.keybindingRuleText);

/** Rejects a rule the service would store as a broken entry, as the Settings page path does. */
const validRule = (input: unknown) =>
  decodeKeybinding(input).pipe(
    Effect.mapError((error) => invalid(`Invalid shortcut: ${error.message}`)),
    Effect.filterOrFail(
      (rule) => compileResolvedKeybindingRule(rule) !== null,
      () => invalid("Invalid shortcut: the key or `when` does not parse."),
    ),
  );

/** The listed rule a replace or remove target names, however the agent spelled it. */
const listedRule = (
  keybindings: ResolvedKeybindingsConfig,
  target: { readonly key: string; readonly command: string; readonly when?: string | undefined },
) =>
  Effect.fromNullishOr(
    keybindingsView(keybindings).find((rule) => Keybindings.isSameKeybindingRule(rule, target)),
  ).pipe(Effect.mapError(() => invalid("No such shortcut. `t3_keybindings_read` lists them.")));

const access = Effect.gen(function* () {
  const context = yield* readCaller();
  const environment = yield* Environment.ServerEnvironment;
  const descriptor = yield* environment.getDescriptor;
  if (descriptor.environmentId !== context.scope.environmentId)
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This credential belongs to another environment.",
    });
  return {
    ...context,
    descriptor,
    settings: yield* Settings.ServerSettingsService,
    keybindings: yield* Keybindings.Keybindings,
    appControl: yield* AppControl.AppControl,
  };
});

/** Runs an action in the user's window, failing with `refusals` when the window declines it. */
const runInWindow = Effect.fn("EnvironmentTools.runInWindow")(function* (
  appControl: AppControl.AppControl["Service"],
  action: AppAction,
  refusals: Record<"other-environment" | "not-handled", string>,
) {
  const failed = (message: string) =>
    Effect.fail(new OrchestratorMcpFailure({ code: "orchestration_error", message }));
  const result = yield* appControl.run(action).pipe(
    Effect.catchTags({
      AppControlNoWindowError: () =>
        failed("No T3 Code window is open on this environment. Mobile apps don't take commands."),
      AppControlTimeoutError: () =>
        failed(
          "The user's window didn't answer. It may still act when it wakes, so check before retrying.",
        ),
    }),
  );
  if (result !== "ran") return yield* invalid(refusals[result]);
  return { ran: true };
});

/** Runs a write under the caller thread's lock, rechecking access once the lock is held. */
const writeLocked = Effect.fn("EnvironmentTools.writeLocked")(function* <A, R>(
  check: Effect.Effect<unknown, OrchestratorMcpFailure, R>,
  write: Effect.Effect<A, OrchestratorMcpFailure, R>,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  // The turn may have ended, or the thread's modes changed, while this waited for the lock.
  const update = check.pipe(Effect.andThen(write));
  return yield* scope.thread === undefined
    ? update
    : executor.withLock(scope.thread.threadId, update);
});

export const layer = McpToolAccess.toLayer(EnvironmentToolkit, {
  t3_environment_read: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const { descriptor, settings } = yield* access;
      const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      return {
        environmentId: descriptor.environmentId,
        label: descriptor.label,
        serverVersion: descriptor.serverVersion,
        platform: descriptor.platform,
        preferences: preferences(current),
        machine: yield* machine,
      };
    }),
  ),
  t3_environment_settings_read: McpToolAccess.reads(({ keys }) =>
    Effect.gen(function* () {
      const unknown = (keys ?? []).filter((key) => !SETTINGS_KEYS.has(key));
      if (unknown.length > 0) return yield* invalid(`Unknown settings: ${unknown.join(", ")}.`);
      const { settings } = yield* access;
      const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      return { settings: yield* settingsView(current, keys) };
    }),
  ),
  t3_environment_settings_update: McpToolAccess.writesEnvironment(({ patch }, check) =>
    Effect.gen(function* () {
      const keys = Object.keys(patch);
      if (keys.length === 0) return yield* invalid("`patch` is empty.");
      const unknown = keys.filter((key) => !PATCH_KEYS.has(key));
      if (unknown.length > 0)
        return yield* invalid(
          `Unknown or read-only settings: ${unknown.join(", ")}.` +
            (unknown.some((key) => THEME_KEYS.has(key))
              ? " Use `t3_theme_set` for theme, appearance, and sidebar layout defaults."
              : ""),
        );
      const userManaged = keys.find((key) => USER_MANAGED_KEYS.has(key));
      if (userManaged !== undefined)
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `Only the user can change ${userManaged}, in Settings.`,
        });
      const decoded = yield* decodePatch(patch).pipe(
        Effect.mapError((error) => invalid(`Invalid settings: ${error.message}`)),
      );
      return yield* writeLocked(
        check,
        Effect.gen(function* () {
          const { settings } = yield* access;
          const next = yield* settings
            .updateSettings(
              decoded,
              (current, patched): Effect.Effect<void, OrchestratorMcpFailure> => {
                if (grantsAgentAccess(current, patched))
                  return Effect.fail(
                    new OrchestratorMcpFailure({
                      code: "capability_denied",
                      message:
                        "Only the user can grant agents access to skills, browsers or devices in Settings.",
                    }),
                  );
                if (opensConnections(current, patched))
                  return Effect.fail(
                    new OrchestratorMcpFailure({
                      code: "capability_denied",
                      message:
                        "Only the user can let new devices connect without approval or turn on the preview tunnel, in Settings.",
                    }),
                  );
                // `t3_mcp_server_update` enforces how secrets may be supplied and kept.
                if (changesMcpServers(current, patched))
                  return Effect.fail(
                    invalid(
                      "Change MCP servers with `t3_mcp_server_update`. A project's overrides are replaced whole, so send its `mcpServers` back as read.",
                    ),
                  );
                return Effect.void;
              },
            )
            .pipe(Effect.catchTags({ ServerSettingsError: () => Effect.fail(unavailable()) }));
          return { settings: yield* settingsView(next, keys) };
        }),
      );
    }),
  ),
  t3_keybindings_read: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const { keybindings } = yield* access;
      const snapshot = yield* keybindings.getSnapshot.pipe(Effect.mapError(unavailable));
      return {
        keybindings: keybindingsView(snapshot.keybindings),
        commands: [...STATIC_KEYBINDING_COMMANDS],
        issues: snapshot.issues.map((issue) => issue.message),
      };
    }),
  ),
  t3_keybinding_upsert: McpToolAccess.writesEnvironment(({ replace, ...input }, check) =>
    Effect.gen(function* () {
      const rule = yield* validRule(input);
      return yield* writeLocked(
        check,
        Effect.gen(function* () {
          const { keybindings } = yield* access;
          const current = yield* keybindings.getSnapshot.pipe(Effect.mapError(unavailable));
          const target =
            replace === undefined ? undefined : yield* listedRule(current.keybindings, replace);
          const next = yield* keybindings
            .upsertKeybindingRule(target ? { ...rule, replace: target } : rule)
            .pipe(Effect.mapError(unavailable));
          const commands = new Set([rule.command, target?.command]);
          return {
            keybindings: keybindingsView(
              next.keybindings.filter((binding) => commands.has(binding.command)),
            ),
          };
        }),
      );
    }),
  ),
  t3_keybinding_remove: McpToolAccess.writesEnvironment((input, check) =>
    writeLocked(
      check,
      Effect.gen(function* () {
        const { keybindings } = yield* access;
        const current = yield* keybindings.getSnapshot.pipe(Effect.mapError(unavailable));
        const target = yield* listedRule(current.keybindings, input);
        const next = yield* keybindings
          .removeKeybindingRule(target)
          .pipe(Effect.mapError(unavailable));
        return {
          keybindings: keybindingsView(
            next.keybindings.filter((binding) => binding.command === target.command),
          ),
        };
      }),
    ),
  ),
  t3_app_command: McpToolAccess.writesEnvironment(({ command }) =>
    Effect.gen(function* () {
      const appCommand = yield* decodeAppCommand(command).pipe(
        Effect.mapError(() =>
          invalid(
            "Unknown command, or one only the user may run. `t3_keybindings_read` lists them.",
          ),
        ),
      );
      const { appControl } = yield* access;
      return yield* runInWindow(
        appControl,
        { _tag: "command", command: appCommand },
        {
          "other-environment": `\`${command}\` runs only while the user's window shows a thread or draft from this environment.`,
          "not-handled": `Nothing in the user's window handles \`${command}\` right now, such as a thread command outside a thread.`,
        },
      );
    }),
  ),
  t3_app_navigate: McpToolAccess.writesEnvironment(({ to }) =>
    Effect.gen(function* () {
      const { appControl, scope } = yield* access;
      if (to.page === "thread") {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const shell = yield* threads.getThreadShell(to.threadId).pipe(Effect.mapError(unavailable));
        if (shell === null || shell.deletedAt !== null)
          return yield* threadNotFound(
            threads,
            scope,
            to.threadId,
            `Thread ${to.threadId} was not found.`,
          );
      }
      return yield* runInWindow(
        appControl,
        { _tag: "navigate", to },
        {
          "other-environment": "The user's window can't show that page.",
          "not-handled": "The user's window can't show that page.",
        },
      );
    }),
  ),
  t3_mcp_servers_read: McpToolAccess.reads(({ projectId }) =>
    Effect.gen(function* () {
      const { settings } = yield* access;
      const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      if (projectId === undefined) return mcpServersView(current.mcpServers);
      yield* requireProject(projectId);
      return mcpServersView(current.projectSettingsOverrides[projectId]?.mcpServers ?? {});
    }),
  ),
  t3_mcp_server_update: McpToolAccess.writesEnvironment(({ projectId, name, server }, check) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const update = Effect.gen(function* () {
        const { caller } = yield* check;
        const { settings } = yield* access;
        const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
        if (projectId !== undefined) {
          yield* requireProject(projectId);
          const entry =
            server === null
              ? null
              : yield* projectServerEntry(
                  server,
                  current.projectSettingsOverrides[projectId]?.mcpServers?.[name],
                  current.mcpServers[name],
                  caller?.projectId,
                );
          const saved = yield* settings
            .updateProjectMcpServer(projectId, name, entry)
            .pipe(Effect.mapError(unavailable));
          return mcpServersView(saved.projectSettingsOverrides[projectId]?.mcpServers ?? {});
        }
        const config =
          server === null
            ? null
            : yield* mcpServerConfig(server, current.mcpServers[name], caller?.projectId);
        const saved = yield* (yield* McpSignIn.McpSignIn)
          .saveServer({ threadId: scope.thread?.threadId, name, config })
          .pipe(
            Effect.mapError((error) =>
              error._tag === "ProviderMcpSignInError"
                ? new OrchestratorMcpFailure({ code: "orchestration_error", message: error.detail })
                : unavailable(),
            ),
          );
        return mcpServersView(saved.mcpServers);
      });
      return yield* scope.thread === undefined
        ? update
        : executor.withLock(scope.thread.threadId, update);
    }),
  ),
});
