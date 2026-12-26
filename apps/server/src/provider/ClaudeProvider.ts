import { resolveProviderProbeTimeoutMs } from "@t3tools/provider-core/server/snapshotProbe";
import type { ModelCapabilities } from "@t3tools/contracts/model";
import type { ServerProviderResetCredits } from "@t3tools/contracts/providerUsageLimits";
import type {
  ServerProvider,
  ServerProviderModel,
  ServerProviderSlashCommand,
} from "@t3tools/contracts/server";
import type { ClaudeSettings } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { parseCliArgs } from "@t3tools/shared/cliArgs";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as LaunchedChild from "../process/launchedChild.ts";
import * as SpawnWorker from "../process/SpawnWorker.ts";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import type {
  ModelInfo as ClaudeModelInfo,
  Options as ClaudeQueryOptions,
  SlashCommand as ClaudeSlashCommand,
  SDKControlGetUsageResponse,
  SDKUserMessage,
  SettingSource,
  SpawnOptions as ClaudeSpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";

import {
  buildServerProvider,
  COMPACT_SLASH_COMMAND,
  DEFAULT_TIMEOUT_MS,
  isCommandMissingCause,
  parseCliVersionResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  spawnAndCollect,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import type { ClaudeOauthAccount } from "./claudeResetCredits.ts";
import { resolveClaudeSdkExecutablePath } from "./Drivers/ClaudeExecutable.ts";
import {
  claudeSignedOutMessage,
  hasClaudeManagedMcpConfig,
  makeClaudeEnvironment,
} from "./Drivers/ClaudeHome.ts";
import {
  claudeLaunchArgParseOptions,
  customClaudeApiEndpointHost,
  discoverClaudeSkills,
  readClaudeLaunchArgSettings,
  readClaudeSettingsEnv,
  SkillOverrides,
} from "./Drivers/ClaudeSkills.ts";
import type { ProviderWorkspaceSnapshot } from "@t3tools/provider-core/server/driver";
import { makeUnavailableUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import {
  type ClaudeScopedLimitNames,
  claudeUsageResponseToLimits,
  recordClaudeUsageResponse,
} from "./claudeUsageLimits.ts";
import {
  BUNDLED_CLAUDE_MODEL_CATALOG,
  CLAUDE_EFFORT_LEVELS,
  capClaudeCatalogEffort,
  type ClaudeEffortCapSource,
  type ClaudeEffortLevel,
  type ClaudeModelCatalog,
  claudeReportedModels,
  formatClaudeVersionUpgradeMessage,
  resolveClaudeModelsForVersion,
  resolveClaudeUpdateRequiredModels,
  withUltracodeToggle,
} from "./ClaudeModelCatalog.ts";

const DEFAULT_CLAUDE_MODEL_CAPABILITIES: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [],
});

function claudeProviderModels(
  builtInModels: ReadonlyArray<ServerProviderModel>,
  customModels: ClaudeSettings["customModels"],
): ReadonlyArray<ServerProviderModel> {
  return providerModelsFromSettings(
    builtInModels,
    customModels,
    DEFAULT_CLAUDE_MODEL_CAPABILITIES,
  ).map((model) =>
    model.isCustom ? { ...model, capabilities: withUltracodeToggle(model.capabilities) } : model,
  );
}

const CLAUDE_PRESENTATION = {
  displayName: "Claude",
  showInteractionModeToggle: true,
  reportsContextWindow: true,
} as const;

function toTitleCaseWords(value: string): string {
  const parts: Array<string> = [];
  for (const part of value.split(/[\s_-]+/g)) {
    if (part.length > 0) {
      parts.push(part[0]!.toUpperCase() + part.slice(1).toLowerCase());
    }
  }
  return parts.join(" ");
}

// The SDK uses display names and Claude Code stores snake-case tiers. Max 20x is now Ultra.
function claudeSubscriptionPlan(value: unknown) {
  if (typeof value !== "string") return undefined;
  const plan = value
    .toLowerCase()
    .replace(/[\s_-]+/g, "")
    .replace(/^(?:default)?claude/, "")
    .replace(/subscription$/, "");
  switch (plan) {
    case "max":
    case "maxplan":
    case "max5":
    case "max5x":
      return "Max";
    case "max20":
    case "max20x":
    case "ultra":
      return "Ultra";
    case "enterprise":
      return "Enterprise";
    case "team":
      return "Team";
    case "pro":
      return "Pro";
    case "free":
      return "Free";
    default:
      return undefined;
  }
}

function profileSubscriptionPlan(account: ClaudeOauthAccount, sdkPlan: string | undefined) {
  const organization = claudeSubscriptionPlan(account.organizationType);
  // A Console/API organization must not inherit a consumer plan from another field.
  if (!organization && nonEmptyProbeString(account.organizationType)) {
    return undefined;
  }
  // Team and Enterprise seats can share Max quotas. Only Max uses the tier to distinguish Ultra.
  if (organization !== undefined && organization !== "Max") {
    return organization;
  }
  const tier =
    claudeSubscriptionPlan(account.userRateLimitTier) ??
    claudeSubscriptionPlan(account.organizationRateLimitTier) ??
    claudeSubscriptionPlan(account.planDisplayName);
  if (organization === "Max") {
    // Without a Max tier in the profile, the SDK still tells 5x from 20x.
    if (tier === "Ultra" || tier === "Max") return tier;
    return sdkPlan === "Ultra" ? "Ultra" : "Max";
  }
  return tier;
}

function normalizeClaudeAuthMethod(authMethod: string | undefined): string | undefined {
  const normalized = authMethod?.toLowerCase().replace(/[\s_-]+/g, "");
  if (!normalized) return undefined;
  if (
    normalized === "apikey" ||
    normalized === "anthropicapikey" ||
    normalized === "anthropicauthtoken"
  ) {
    return "apiKey";
  }
  return undefined;
}

function formatClaudeSubscriptionAuthLabel(subscriptionType: string): string {
  const subscriptionLabel = toTitleCaseWords(subscriptionType);
  const normalized = subscriptionLabel.toLowerCase().replace(/[\s_-]+/g, "");

  if (normalized.startsWith("claude") && normalized.endsWith("subscription")) {
    return subscriptionLabel;
  }
  if (normalized.startsWith("claude")) {
    return `${subscriptionLabel} Subscription`;
  }
  if (normalized.endsWith("subscription")) {
    return `Claude ${subscriptionLabel}`;
  }
  return `Claude ${subscriptionLabel} Subscription`;
}

function claudeSubscriptionAuth(
  sdkSubscriptionType: string | undefined,
  profile: ClaudeOauthAccount | undefined,
) {
  if (!sdkSubscriptionType) return undefined;
  const sdkPlan = claudeSubscriptionPlan(sdkSubscriptionType);
  const plan = (profile && profileSubscriptionPlan(profile, sdkPlan)) ?? sdkPlan;
  return {
    type: plan?.toLowerCase() ?? sdkSubscriptionType,
    label: formatClaudeSubscriptionAuthLabel(plan ?? sdkSubscriptionType),
  };
}

function hasApiKey(apiKeySource: string | undefined): boolean {
  return Boolean(apiKeySource) && apiKeySource !== "none";
}

function claudeExternalAuth(capabilities: ClaudeCapabilitiesProbe, baseUrl: string | undefined) {
  const { apiProvider } = capabilities;
  const customApiEndpoint = customClaudeApiEndpointHost(baseUrl) !== undefined;
  // A gateway is the custom endpoint itself, unlike a cloud deployment.
  const isCustomGateway = customApiEndpoint && apiProvider === "gateway";
  if (apiProvider !== undefined && apiProvider !== "firstParty" && !isCustomGateway) {
    // Any API provider that is not Anthropic's own is a cloud deployment with its own model names.
    return apiProvider === "bedrock"
      ? { type: "bedrock", label: "Amazon Bedrock" }
      : { type: "cloudProvider", label: "Cloud provider" };
  }
  // The SDK reports a proxy token as an API key. The endpoint identifies its destination.
  if (customApiEndpoint) {
    const endpoint = URL.parse(baseUrl?.trim() ?? "")?.origin;
    return {
      type: "customEndpoint",
      label: "Custom API endpoint",
      ...(endpoint ? { endpoint } : {}),
    };
  }
  if (
    normalizeClaudeAuthMethod(capabilities.tokenSource) === "apiKey" ||
    hasApiKey(capabilities.apiKeySource)
  ) {
    return { type: "apiKey", label: "Claude API Key" };
  }
  return undefined;
}

export const resolveClaudeAuth = Effect.fn("ClaudeProvider.resolveClaudeAuth")(function* (
  capabilities: ClaudeCapabilitiesProbe,
  settings: ClaudeSettings,
  environment: NodeJS.ProcessEnv,
  cwd: string | undefined,
  readAccount: Effect.Effect<
    ClaudeOauthAccount | undefined,
    never,
    FileSystem.FileSystem
  > = Effect.undefined,
) {
  const baseUrl =
    capabilities.settingsBaseUrl ??
    (yield* readClaudeSettingsEnv(settings, cwd, environment)).ANTHROPIC_BASE_URL ??
    environment.ANTHROPIC_BASE_URL;
  const external = claudeExternalAuth(capabilities, baseUrl);
  const { email, apiProvider, tokenSource } = capabilities;
  const sdkSubscriptionType = nonEmptyProbeString(capabilities.subscriptionType);
  const usesSavedOAuth =
    sdkSubscriptionType !== undefined &&
    (apiProvider === undefined || apiProvider === "firstParty") &&
    !external &&
    !capabilities.hasSettingsOAuthToken &&
    !environment.CLAUDE_CODE_OAUTH_TOKEN?.trim() &&
    tokenSource !== "CLAUDE_CODE_OAUTH_TOKEN";
  // Initialization and get_usage can both report the plan at the time the token was issued.
  const account = usesSavedOAuth ? yield* readAccount : undefined;
  const accountEmail = nonEmptyProbeString(account?.emailAddress)?.toLowerCase();
  const sdkEmail = nonEmptyProbeString(email)?.toLowerCase();
  const mismatch =
    accountEmail !== undefined && sdkEmail !== undefined && accountEmail !== sdkEmail;
  const profile = mismatch ? undefined : account;
  const metadata = external ?? claudeSubscriptionAuth(sdkSubscriptionType, profile);
  const auth: ServerProvider["auth"] = {
    status: external?.type === "customEndpoint" ? "authenticated" : claudeAuthStatus(capabilities),
    ...(email ? { email } : {}),
    workspaceId: profile?.organizationUuid?.trim() || undefined,
    ...metadata,
  };
  return {
    auth,
    usesSavedOAuth: usesSavedOAuth && !mismatch,
    customApiEndpoint: customClaudeApiEndpointHost(baseUrl) !== undefined,
  };
});

/** Probe completion only proves Claude started. Only tokenSource: "none" disproves auth. */
function claudeAuthStatus(
  capabilities: Pick<
    ClaudeCapabilitiesProbe,
    "email" | "subscriptionType" | "tokenSource" | "apiKeySource" | "apiProvider"
  >,
): "authenticated" | "unauthenticated" {
  if (capabilities.apiProvider !== undefined && capabilities.apiProvider !== "firstParty") {
    return "authenticated";
  }
  if (capabilities.tokenSource !== "none") return "authenticated";
  // API keys can authenticate with tokenSource: none; also check key and account fields.
  return hasApiKey(capabilities.apiKeySource) || capabilities.email || capabilities.subscriptionType
    ? "authenticated"
    : "unauthenticated";
}

// Bedrock initialization includes backend startup and awsAuthRefresh, taking longer than first-party auth.
const CAPABILITIES_PROBE_TIMEOUT_MS = 25_000;
// Native CLI startup on Windows can exceed the shared probe deadline.
const CLAUDE_VERSION_CHECK_TIMEOUT_MS = 20_000;

const CLAUDE_CAPABILITIES_PROBE_SETTING_SOURCES = [
  "user",
  "project",
  "local",
] as const satisfies ReadonlyArray<SettingSource>;

/**
 * The SDK's own spawn forks the whole server on Linux and hands libuv the workspace as cwd, so a
 * mount that stops answering freezes the server. The server's spawner launches the CLI from the
 * process launcher and enters the cwd in the child.
 */
function spawnClaudeProbeThroughLauncher(launch: LaunchedChild.Spawn, probeSignal: AbortSignal) {
  return ({ command, args, cwd, env, signal }: ClaudeSpawnOptions) => {
    // The probe ignores stderr.
    const child = launch(command, args, {
      cwd,
      env,
      signal,
      stdio: ["pipe", "pipe", "ignore"],
    });
    // The SDK gives an aborted CLI two seconds to exit before it aborts `signal`. One that has not
    // started would spend them queued for a path check, ahead of the next health check.
    probeSignal.addEventListener(
      "abort",
      () => {
        if (child.pid === undefined) child.kill();
      },
      { once: true },
    );
    return child as ReturnType<NonNullable<ClaudeQueryOptions["spawnClaudeCodeProcess"]>>;
  };
}

/** Windows runs CreateProcess on the calling thread, so the probe launches from a launcher thread. */
function spawnClaudeProbeOffThread({ command, args, cwd, env, signal }: ClaudeSpawnOptions) {
  const child = SpawnWorker.spawnPiped(command, args, { cwd, env, signal, windowsHide: true });
  // The probe ignores stderr; drain it so a full pipe cannot stall the CLI.
  child.stderr.resume();
  return child;
}

const CLAUDE_CAPABILITIES_PROBE_SETTINGS = { disableAllHooks: true };

export function buildClaudeCapabilitiesProbeQueryOptions(input: {
  readonly executablePath: string;
  readonly abortController: AbortController;
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string | undefined;
  readonly managedMcpConfig: boolean;
  readonly spawnVia: LaunchedChild.Spawn | "launcher-thread" | undefined;
  readonly settingsFile?: string | undefined;
}): ClaudeQueryOptions {
  const { spawnVia } = input;
  return {
    ...(spawnVia === "launcher-thread"
      ? { spawnClaudeCodeProcess: spawnClaudeProbeOffThread }
      : spawnVia !== undefined
        ? {
            spawnClaudeCodeProcess: spawnClaudeProbeThroughLauncher(
              spawnVia,
              input.abortController.signal,
            ),
          }
        : {}),
    persistSession: false,
    pathToClaudeCodeExecutable: input.executablePath,
    abortController: input.abortController,
    settingSources: [...CLAUDE_CAPABILITIES_PROBE_SETTING_SOURCES],
    // Keep settings for slash-command discovery, but disable hooks so health checks do not run SessionStart repeatedly.
    settings: input.settingsFile ?? CLAUDE_CAPABILITIES_PROBE_SETTINGS,
    allowedTools: [],
    // Exclude filesystem MCP servers; omit strict mode when managed-mcp.json already excludes them and forbids the flag.
    mcpServers: {},
    ...(input.managedMcpConfig ? {} : { strictMcpConfig: true }),
    env: {
      ...providerProbeEnvironment(input.environment),
      // Disable claude.ai MCP separately; it is discovered outside filesystem config.
      ENABLE_CLAUDEAI_MCP_SERVERS: "false",
      // Skipping this avoids a Windows tasklist | findstr process tree on every refresh.
      FORCE_CODE_TERMINAL: undefined,
      CLAUDE_CODE_AUTO_CONNECT_IDE: "0",
      CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1",
    },
    ...(input.cwd ? { cwd: input.cwd } : {}),
    stderr: () => {},
  };
}

// Older Claude Code CLIs send a plugin's unquoted YAML `argument-hint: [a|b]` as an array,
// despite the SDK typing these fields as strings.
function nonEmptyProbeString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const candidate = value.trim();
  return candidate ? candidate : undefined;
}

export type ClaudeCapabilitiesProbe = {
  readonly email: string | undefined;
  readonly subscriptionType: string | undefined;
  readonly tokenSource: string | undefined;
  readonly apiKeySource: string | undefined;
  /** OAuth applies only to firstParty; Bedrock uses external AWS credentials and omits subscription/token fields. */
  readonly apiProvider: string | undefined;
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
  readonly models?: ReadonlyArray<ClaudeModelInfo>;
  /** Undefined means get_usage failed; absent windows on success mean no subscription windows, as with API keys. */
  readonly usage?: Pick<SDKControlGetUsageResponse, "rate_limits_available" | "rate_limits">;
  readonly usageCheckedAt?: string;
  /** Each settings source's `maxEffortLevel` caps; Claude Code clamps every higher effort. */
  readonly effortCapSources?: ReadonlyArray<ClaudeEffortCapSource>;
  /** `ANTHROPIC_BASE_URL` in Claude Code's merged settings (or the launch --settings one when unavailable), so launch and managed settings rank as the CLI ranks them. */
  readonly settingsBaseUrl?: string;
  readonly hasSettingsOAuthToken?: boolean;
};

function claudeEffectiveAuthEnv(settings: { readonly effective?: unknown } | undefined) {
  const env =
    settings?.effective && typeof settings.effective === "object" && "env" in settings.effective
      ? settings.effective.env
      : undefined;
  if (!env || typeof env !== "object") return {};
  return {
    baseUrl:
      "ANTHROPIC_BASE_URL" in env && typeof env.ANTHROPIC_BASE_URL === "string"
        ? env.ANTHROPIC_BASE_URL
        : undefined,
    hasOAuthToken:
      "CLAUDE_CODE_OAUTH_TOKEN" in env && Boolean(nonEmptyProbeString(env.CLAUDE_CODE_OAUTH_TOKEN)),
  };
}

// `getSettings` exists at runtime but is missing from the SDK's `Query` type, and older CLIs
// reject the control request.
type ClaudeSettingsQuery = {
  readonly getSettings?: () => Promise<{
    readonly effective?: unknown;
    readonly sources?: unknown;
  }>;
};

function parseClaudeMaxEffortLevel(value: unknown): ClaudeEffortLevel | undefined {
  return CLAUDE_EFFORT_LEVELS.find((level) => level === value);
}

function parseClaudeModelMaxEffortLevels(
  modelSettings: unknown,
): ReadonlyMap<string, ClaudeEffortLevel> | undefined {
  if (!modelSettings || typeof modelSettings !== "object") return undefined;
  const levels = new Map<string, ClaudeEffortLevel>();
  for (const [model, settings] of Object.entries(modelSettings)) {
    const level = parseClaudeMaxEffortLevel(
      settings && typeof settings === "object"
        ? (settings as { readonly maxEffortLevel?: unknown }).maxEffortLevel
        : undefined,
    );
    if (level) levels.set(model, level);
  }
  return levels.size > 0 ? levels : undefined;
}

function parseClaudeEffortCapSource(settings: unknown): ClaudeEffortCapSource | undefined {
  if (!settings || typeof settings !== "object") return undefined;
  const { maxEffortLevel, modelSettings } = settings as {
    readonly maxEffortLevel?: unknown;
    readonly modelSettings?: unknown;
  };
  const level = parseClaudeMaxEffortLevel(maxEffortLevel);
  const modelMaxEffortLevels = parseClaudeModelMaxEffortLevels(modelSettings);
  return level || modelMaxEffortLevels
    ? {
        ...(level ? { maxEffortLevel: level } : {}),
        ...(modelMaxEffortLevels ? { modelMaxEffortLevels } : {}),
      }
    : undefined;
}

// `sources` holds each settings file's raw settings. CLIs that report only the merged `effective`
// settings are read as a single source.
function parseClaudeEffortCapSources(
  settings: { readonly effective?: unknown; readonly sources?: unknown } | undefined,
): ReadonlyArray<ClaudeEffortCapSource> | undefined {
  const sources = Array.isArray(settings?.sources)
    ? settings.sources.flatMap((source) => {
        const parsed = parseClaudeEffortCapSource(
          source && typeof source === "object"
            ? (source as { readonly settings?: unknown }).settings
            : undefined,
        );
        return parsed ? [parsed] : [];
      })
    : [parseClaudeEffortCapSource(settings?.effective)].filter((source) => source !== undefined);
  return sources.length > 0 ? sources : undefined;
}

function parseClaudeInitializationCommands(
  commands: ReadonlyArray<ClaudeSlashCommand> | undefined,
): ReadonlyArray<ServerProviderSlashCommand> {
  return dedupeSlashCommands(
    (commands ?? []).flatMap((command) => {
      const name = nonEmptyProbeString(command.name);
      if (!name) {
        return [];
      }

      const description = nonEmptyProbeString(command.description);
      const argumentHint = nonEmptyProbeString(command.argumentHint);

      return [
        {
          name,
          ...(description ? { description } : {}),
          ...(argumentHint ? { input: { hint: argumentHint } } : {}),
        } satisfies ServerProviderSlashCommand,
      ];
    }),
  );
}

function dedupeSlashCommands(
  commands: ReadonlyArray<ServerProviderSlashCommand>,
): ReadonlyArray<ServerProviderSlashCommand> {
  const commandsByName = new Map<string, ServerProviderSlashCommand>();

  for (const command of commands) {
    const name = nonEmptyProbeString(command.name);
    if (!name) {
      continue;
    }

    const key = name.toLowerCase();
    const existing = commandsByName.get(key);
    if (!existing) {
      commandsByName.set(key, {
        ...command,
        name,
      });
      continue;
    }

    commandsByName.set(key, {
      ...existing,
      ...(existing.description
        ? {}
        : command.description
          ? { description: command.description }
          : {}),
      ...(existing.input?.hint
        ? {}
        : command.input?.hint
          ? { input: { hint: command.input.hint } }
          : {}),
    });
  }

  return [...commandsByName.values()];
}

function waitForAbortSignal(signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

/**
 * With gateway model discovery on, Claude Code refreshes its model cache in the background after
 * initialization, so the probe subprocess outlives init by Claude Code's discovery timeout.
 */
function claudeGatewayDiscoveryGraceMs(environment: Readonly<Record<string, unknown>>): number {
  const enabled = String(environment.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY ?? "")
    .trim()
    .toLowerCase();
  if (!enabled || enabled === "0" || enabled === "false") return 0;
  if (!String(environment.ANTHROPIC_BASE_URL ?? "").trim()) return 0;
  const configured = Number(environment.CLAUDE_CODE_GATEWAY_MODEL_DISCOVERY_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : 3_000;
}

class ClaudeCapabilitiesProbeSdkError extends Schema.TaggedError<ClaudeCapabilitiesProbeSdkError>()(
  "ClaudeCapabilitiesProbeSdkError",
  { operation: Schema.Literals(["initialize", "usage", "settings"]), cause: Schema.Defect() },
) {
  override get message(): string {
    return `Claude capability probe ${this.operation} failed.`;
  }
}

const CLAUDE_LAUNCH_ARG_AUTH_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
] as const;

// Claude Code drops the whole --settings layer, disableAllHooks included, over any value these
// two decoders reject.
const ProbeEnabledPlugins = Schema.Record(
  Schema.String,
  Schema.Union([Schema.Boolean, Schema.Array(Schema.String)]),
);
const decodeProbeEnabledPlugins = Schema.decodeUnknownOption(ProbeEnabledPlugins);
const decodeProbeSkillOverrides = Schema.decodeUnknownOption(SkillOverrides);

/**
 * What the probe takes from --settings, which chat applies: plugin switches, skill overrides, and
 * the API key, token, and endpoint of an inline, absolute, or `~/` value (a project-relative file's
 * auth is not machine-wide). Nothing else: hooks, helpers, and PATH-like env could run code or
 * change what the probe launches.
 */
const readClaudeLaunchArgProbeSettings = Effect.fn("readClaudeLaunchArgProbeSettings")(function* (
  claudeSettings: ClaudeSettings,
  cwd: string | undefined,
): Effect.fn.Return<
  {
    readonly authEnv: Record<string, string>;
    readonly enabledPlugins: typeof ProbeEnabledPlugins.Type | undefined;
    readonly skillOverrides: typeof SkillOverrides.Type | undefined;
  },
  never,
  FileSystem.FileSystem | Path.Path
> {
  const path = yield* Path.Path;
  const value =
    parseCliArgs(claudeSettings.launchArgs, claudeLaunchArgParseOptions).flags.settings?.trim() ??
    "";
  const machineWide =
    value.startsWith("{") ||
    (value.length > 0 && path.isAbsolute(expandHomePath(value, yield* HostProcess.HomeDirectory)));
  const settings = yield* readClaudeLaunchArgSettings({
    settings: claudeSettings,
    cwd: cwd ?? null,
    fileSystem: yield* FileSystem.FileSystem,
    path,
  }).pipe(Effect.orElseSucceed(() => undefined));
  const env: Partial<Record<string, unknown>> = (machineWide ? settings?.env : undefined) ?? {};
  return {
    authEnv: Object.fromEntries(
      CLAUDE_LAUNCH_ARG_AUTH_ENV.flatMap((name) => {
        const entry = env[name];
        return typeof entry === "string" ? [[name, entry]] : [];
      }),
    ),
    enabledPlugins: Option.getOrUndefined(decodeProbeEnabledPlugins(settings?.enabledPlugins)),
    skillOverrides: Option.getOrUndefined(decodeProbeSkillOverrides(settings?.skillOverrides)),
  };
});

const encodeClaudeProbeSettingsFile = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      disableAllHooks: Schema.Boolean,
      env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
      enabledPlugins: Schema.optionalKey(ProbeEnabledPlugins),
      skillOverrides: Schema.optionalKey(SkillOverrides),
    }),
  ),
);

/** A never-yielding prompt allows local initialization IPC without sending an Anthropic request. */
const probeClaudeCapabilities = (
  claudeSettings: ClaudeSettings,
  environment?: NodeJS.ProcessEnv,
  cwd?: string,
  includeStatus: boolean | "usageOnly" = true,
) => {
  const includeUsage = includeStatus !== false;
  const fullStatus = includeStatus === true;
  const abort = new AbortController();
  const abortProbe = Effect.sync(() => {
    if (!abort.signal.aborted) abort.abort();
  });
  return Effect.gen(function* () {
    const claudeEnvironment = yield* makeClaudeEnvironment(claudeSettings, environment);
    const {
      authEnv: launchAuthEnv,
      enabledPlugins,
      skillOverrides,
    } = yield* readClaudeLaunchArgProbeSettings(claudeSettings, cwd);
    const hasLaunchAuth = Object.keys(launchAuthEnv).length > 0;
    const executablePath = yield* resolveClaudeSdkExecutablePath(
      claudeSettings.binaryPath,
      claudeEnvironment,
    );
    const managedMcpConfig = yield* hasClaudeManagedMcpConfig();
    // Workspace and usage-only probes discard models; the machine probe refreshes the shared cache.
    const graceMs = fullStatus
      ? claudeGatewayDiscoveryGraceMs({
          ...claudeEnvironment,
          ...(yield* readClaudeSettingsEnv(claudeSettings, cwd, claudeEnvironment)),
          ...launchAuthEnv,
        })
      : 0;
    // A private file keeps launch credentials off argv and at --settings precedence, as in chat.
    let settingsFile: string | undefined;
    if (hasLaunchAuth || enabledPlugins !== undefined || skillOverrides !== undefined) {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      settingsFile = path.join(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-probe-" }),
        "settings.json",
      );
      yield* fileSystem.writeFileString(
        settingsFile,
        yield* encodeClaudeProbeSettingsFile({
          ...CLAUDE_CAPABILITIES_PROBE_SETTINGS,
          ...(hasLaunchAuth ? { env: launchAuthEnv } : {}),
          ...(enabledPlugins === undefined ? {} : { enabledPlugins }),
          ...(skillOverrides === undefined ? {} : { skillOverrides }),
        }),
        { mode: 0o600 },
      );
    }
    const platform = yield* HostProcess.Platform;
    const spawnVia =
      platform === "win32"
        ? "launcher-thread"
        : platform === "linux"
          ? LaunchedChild.makeLaunch(yield* ChildProcessSpawner.ChildProcessSpawner)
          : undefined;
    // Load before calling the SDK: a timeout here interrupts the probe before any CLI spawns.
    const { query: claudeQuery } = yield* Effect.tryPromise({
      try: () => import("@anthropic-ai/claude-agent-sdk"),
      catch: (cause) => new ClaudeCapabilitiesProbeSdkError({ operation: "initialize", cause }),
    });
    return yield* Effect.tryPromise({
      try: async () => {
        const q = claudeQuery({
          // oxlint-disable-next-line require-yield -- never yields, so no prompt reaches the API
          prompt: (async function* (): AsyncGenerator<SDKUserMessage> {
            await waitForAbortSignal(abort.signal);
          })(),
          options: buildClaudeCapabilitiesProbeQueryOptions({
            executablePath,
            abortController: abort,
            environment: claudeEnvironment,
            cwd,
            managedMcpConfig,
            spawnVia,
            settingsFile,
          }),
        });
        const init = await q.initializationResult();
        return { q, init, graceMs, launchBaseUrl: launchAuthEnv.ANTHROPIC_BASE_URL };
      },
      catch: (cause) => new ClaudeCapabilitiesProbeSdkError({ operation: "initialize", cause }),
    });
  }).pipe(
    Effect.timeout(
      resolveProviderProbeTimeoutMs("claude", CAPABILITIES_PROBE_TIMEOUT_MS, environment),
    ),
    Effect.flatMap(({ q, init, graceMs, launchBaseUrl }) =>
      Effect.gen(function* () {
        // Usage has its own deadline so a slow optional request cannot discard initialization.
        // Only the rate limits are read, so skip the local transcript scan that fills
        // `behaviors`: with a few GB of transcripts it outlasts the deadline.
        // Both status and usage need the effective endpoint to decide whether saved OAuth applies.
        const usageCheckedAt = DateTime.formatIso(yield* DateTime.now);
        const { getSettings } = q as ClaudeSettingsQuery;
        const [usageResult, settingsResult] = yield* Effect.all(
          [
            includeUsage
              ? Effect.tryPromise({
                  try: () =>
                    q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({
                      skipBehaviors: true,
                    }),
                  catch: (cause) =>
                    new ClaudeCapabilitiesProbeSdkError({ operation: "usage", cause }),
                }).pipe(Effect.timeout(DEFAULT_TIMEOUT_MS), Effect.result)
              : Effect.undefined,
            includeUsage && getSettings
              ? Effect.tryPromise({
                  try: () => getSettings.call(q),
                  catch: (cause) =>
                    new ClaudeCapabilitiesProbeSdkError({ operation: "settings", cause }),
                }).pipe(Effect.timeout(DEFAULT_TIMEOUT_MS), Effect.result)
              : Effect.undefined,
          ],
          { concurrency: "unbounded" },
        );
        const usage =
          usageResult && Result.isSuccess(usageResult)
            ? {
                rate_limits_available: usageResult.success.rate_limits_available,
                rate_limits: usageResult.success.rate_limits,
              }
            : undefined;
        const settings =
          settingsResult && Result.isSuccess(settingsResult) ? settingsResult.success : undefined;
        const effortCapSources = fullStatus ? parseClaudeEffortCapSources(settings) : undefined;
        // Without the CLI's merged settings, the launch endpoint still outranks user files and env.
        const authEnv = claudeEffectiveAuthEnv(settings);
        const settingsBaseUrl = settings ? authEnv.baseUrl : launchBaseUrl;
        const account = init.account as
          | {
              readonly email?: string;
              readonly subscriptionType?: string;
              readonly tokenSource?: string;
              readonly apiKeySource?: string;
              readonly apiProvider?: string;
            }
          | undefined;
        return {
          email: account?.email,
          subscriptionType: account?.subscriptionType,
          tokenSource: account?.tokenSource,
          apiKeySource: account?.apiKeySource,
          apiProvider: account?.apiProvider,
          slashCommands: parseClaudeInitializationCommands(init.commands),
          ...(init.models?.length ? { models: init.models } : {}),
          ...(usage ? { usage, usageCheckedAt } : {}),
          ...(effortCapSources ? { effortCapSources } : {}),
          ...(settingsBaseUrl === undefined ? {} : { settingsBaseUrl }),
          ...(authEnv.hasOAuthToken ? { hasSettingsOAuthToken: true } : {}),
        } satisfies ClaudeCapabilitiesProbe;
      }).pipe(
        Effect.tap(() =>
          graceMs > 0
            ? Effect.sleep(graceMs).pipe(Effect.andThen(abortProbe), Effect.forkDetach)
            : abortProbe,
        ),
      ),
    ),
    Effect.onError(() => abortProbe),
    Effect.tapError((error) =>
      Effect.logWarning("Claude capability probe failed.", { errorTag: error._tag }),
    ),
    Effect.scoped,
  );
};

type ClaudeCapabilitiesProbeError = Effect.Error<ReturnType<typeof probeClaudeCapabilities>>;

const runClaudeCommand = Effect.fn("runClaudeCommand")(function* (
  claudeSettings: ClaudeSettings,
  args: ReadonlyArray<string>,
  environment?: NodeJS.ProcessEnv,
  cwd?: string,
) {
  const claudeEnvironment = yield* makeClaudeEnvironment(claudeSettings, environment);
  const spawnCommand = yield* resolveSpawnCommand(claudeSettings.binaryPath, args, {
    env: claudeEnvironment,
  });
  const command = ChildProcess.make(spawnCommand.command, spawnCommand.args, {
    env: claudeEnvironment,
    shell: spawnCommand.shell,
    ...(cwd ? { cwd } : {}),
  });
  return yield* spawnAndCollect(claudeSettings.binaryPath, command);
});

export const probeClaudeWorkspaceSnapshot = Effect.fn("probeClaudeWorkspaceSnapshot")(function* (
  claudeSettings: ClaudeSettings,
  machineSnapshot: ServerProvider,
  cwd: string,
  environment?: NodeJS.ProcessEnv,
): Effect.fn.Return<
  ProviderWorkspaceSnapshot,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  if (!claudeSettings.enabled) return machineSnapshot;
  const skills = yield* discoverClaudeSkills(claudeSettings, cwd, environment);
  const fileSystem = yield* FileSystem.FileSystem;
  // A deleted worktree can never answer the probe. Pending would make clients rescan it forever.
  const cwdExists = yield* fileSystem.exists(cwd).pipe(Effect.orElseSucceed(() => true));
  const probeResult = cwdExists
    ? yield* probeClaudeCapabilities(claudeSettings, environment, cwd, false).pipe(Effect.result)
    : undefined;
  const capabilities =
    probeResult && Result.isSuccess(probeResult) ? probeResult.success : undefined;
  return {
    ...machineSnapshot,
    skills,
    // With no answer from the workspace (a failed probe or a deleted worktree), the machine
    // probe's commands are the best known list.
    slashCommands: dedupeSlashCommands([
      COMPACT_SLASH_COMMAND,
      ...(capabilities?.slashCommands ?? machineSnapshot.slashCommands),
    ]),
    slashCommandsPending: cwdExists && !capabilities,
  };
});

type ClaudeStatusProbe = ClaudeCapabilitiesProbe & {
  readonly resolvedAuth?: Effect.Success<ReturnType<typeof resolveClaudeAuth>>;
};

const missingClaudeBinary = "Error: claude native binary not installed.";

const isExecFormatError = (cause: unknown) =>
  Predicate.hasProperty(cause, "code") && cause.code === "ENOEXEC";

export const checkClaudeProviderStatus = Effect.fn("checkClaudeProviderStatus")(function* (
  claudeSettings: ClaudeSettings,
  resolveCapabilities?: (
    claudeSettings: ClaudeSettings,
  ) => Effect.Effect<ClaudeStatusProbe | undefined, ClaudeCapabilitiesProbeError>,
  environment?: NodeJS.ProcessEnv,
  cwd?: string,
  modelCatalog: ClaudeModelCatalog = BUNDLED_CLAUDE_MODEL_CATALOG,
  /** Shared with the adapter so turn events reuse the scoped-bucket names this probe saw. */
  scopedLimitNames?: Ref.Ref<ClaudeScopedLimitNames>,
  resolveResetCredits?: (version: string) => Effect.Effect<ServerProviderResetCredits | undefined>,
): Effect.fn.Return<
  ServerProviderDraft,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path | Scope.Scope
> {
  const resolvedEnvironment = environment ?? process.env;
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const allModels = claudeProviderModels(
    modelCatalog.models.map((entry) => entry.model),
    claudeSettings.customModels,
  );

  if (!claudeSettings.enabled) {
    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: false,
      checkedAt,
      models: allModels,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Claude is disabled in T3 Code settings.",
      },
    });
  }

  // Started alongside `--version`; the scope interrupts it on the early returns below.
  const probeFiber = resolveCapabilities
    ? yield* resolveCapabilities(claudeSettings).pipe(Effect.result, Effect.forkScoped)
    : undefined;

  const versionProbe = yield* runClaudeCommand(
    claudeSettings,
    ["--version"],
    providerProbeEnvironment(resolvedEnvironment),
    cwd,
  ).pipe(
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs("claude", CLAUDE_VERSION_CHECK_TIMEOUT_MS, resolvedEnvironment),
    ),
    // Node can throw ENOEXEC synchronously before the launcher produces any stderr.
    Effect.catchDefect((cause) =>
      isExecFormatError(cause)
        ? Effect.fail(
            PlatformError.systemError({
              _tag: "BadResource",
              module: "ChildProcess",
              method: "spawn",
              cause,
            }),
          )
        : Effect.die(cause),
    ),
    Effect.result,
  );

  if (Result.isFailure(versionProbe)) {
    const error = versionProbe.failure;
    const invalidLauncher = error._tag === "PlatformError" && isExecFormatError(error.reason.cause);
    yield* Effect.logWarning("Claude Agent CLI health check failed.", {
      errorTag: invalidLauncher ? "ENOEXEC" : error._tag,
    });
    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: claudeSettings.enabled,
      checkedAt,
      models: allModels,
      probe: {
        installed: !isCommandMissingCause(error),
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: isCommandMissingCause(error)
          ? "Claude Agent CLI (`claude`) was not found on PATH."
          : invalidLauncher
            ? "Claude Agent CLI could not start (ENOEXEC). Check the executable path or reinstall Claude Code for this platform."
            : "Failed to execute Claude Agent CLI health check.",
      },
    });
  }

  if (Option.isNone(versionProbe.success)) {
    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: claudeSettings.enabled,
      checkedAt,
      models: allModels,
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message:
          "Claude Agent CLI is installed but failed to run. Timed out while running command.",
      },
    });
  }

  const version = versionProbe.success.value;
  const parsedVersion = parseCliVersionResult(version);
  if (version.code !== 0) {
    // Wrapper output can contain secrets. Recognize the npm stub without copying its text.
    const missingBinary = version.stderr.split(/\r?\n/, 1)[0] === missingClaudeBinary;
    yield* Effect.logWarning("Claude Agent CLI version probe exited with a non-zero status.", {
      exitCode: version.code,
      missingBinary,
      stdoutLength: version.stdout.length,
      stderrLength: version.stderr.length,
    });
    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: claudeSettings.enabled,
      checkedAt,
      models: allModels,
      probe: {
        installed: true,
        version: parsedVersion,
        status: "error",
        auth: { status: "unknown" },
        message: missingBinary
          ? `${missingClaudeBinary} Reinstall Claude Code with optional dependencies and install scripts enabled.`
          : "Claude Agent CLI is installed but failed to run.",
      },
    });
  }

  const updateRequiredModels = resolveClaudeUpdateRequiredModels(modelCatalog, parsedVersion);
  const versionUpgradeMessage = formatClaudeVersionUpgradeMessage(modelCatalog, parsedVersion);

  const probeResult = probeFiber ? yield* Fiber.join(probeFiber) : undefined;
  const capabilities =
    probeResult && Result.isSuccess(probeResult) ? probeResult.success : undefined;
  const probeFailure =
    probeResult && Result.isFailure(probeResult) ? probeResult.failure : undefined;
  const { models: reportedModels, hasNonCatalogModels } = claudeReportedModels(
    modelCatalog,
    claudeSettings.customModels,
    capabilities?.models,
  );
  const models = capClaudeCatalogEffort(
    modelCatalog,
    claudeProviderModels(
      [...resolveClaudeModelsForVersion(modelCatalog, parsedVersion), ...reportedModels],
      claudeSettings.customModels,
    ),
    capabilities?.effortCapSources ?? [],
  );
  // Skills are scanned per project when a composer asks (probeClaudeWorkspaceSnapshot), not at startup.
  const skills: ServerProvider["skills"] = [];
  const slashCommands = [COMPACT_SLASH_COMMAND, ...(capabilities?.slashCommands ?? [])];
  const dedupedSlashCommands = dedupeSlashCommands(slashCommands);

  if (!capabilities) {
    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: claudeSettings.enabled,
      checkedAt,
      models,
      updateRequiredModels,
      slashCommands: dedupedSlashCommands,
      skills,
      probe: {
        installed: true,
        version: parsedVersion,
        status: "warning",
        auth: { status: "unknown" },
        message: probeFailure
          ? Cause.isTimeoutError(probeFailure)
            ? `Timed out after ${resolveProviderProbeTimeoutMs("claude", CAPABILITIES_PROBE_TIMEOUT_MS, resolvedEnvironment) / 1_000}s while checking Claude account status.`
            : "Claude Agent CLI failed while checking account status."
          : "Could not verify Claude authentication status from initialization result.",
      },
    });
  }

  const { auth, usesSavedOAuth, customApiEndpoint } =
    capabilities.resolvedAuth ??
    (yield* resolveClaudeAuth(capabilities, claudeSettings, resolvedEnvironment, cwd));
  if (auth.status === "unauthenticated") {
    const path = yield* Path.Path;
    const configDir = (yield* makeClaudeEnvironment(claudeSettings, resolvedEnvironment))
      .CLAUDE_CONFIG_DIR;
    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: claudeSettings.enabled,
      checkedAt,
      models,
      updateRequiredModels,
      slashCommands: dedupedSlashCommands,
      skills,
      probe: {
        installed: true,
        version: parsedVersion,
        status: "error",
        auth: { status: "unauthenticated" },
        message:
          configDir === undefined
            ? "Claude Code is not signed in. Sign in to Claude Code in this provider's settings, or run `claude auth login`, then try again."
            : claudeSignedOutMessage({ configDir, cwd: path.resolve(cwd ?? ".") }),
      },
    });
  }

  const usageCheckedAt = capabilities.usageCheckedAt ?? checkedAt;
  const usageLimits = !capabilities.usage
    ? makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" })
    : scopedLimitNames
      ? yield* recordClaudeUsageResponse(scopedLimitNames, {
          response: capabilities.usage,
          checkedAt: usageCheckedAt,
        })
      : claudeUsageResponseToLimits({
          response: capabilities.usage,
          checkedAt: usageCheckedAt,
        }).limits;
  const resetCredits =
    resolveResetCredits && usesSavedOAuth && !usageLimits.unavailable && parsedVersion
      ? yield* resolveResetCredits(parsedVersion)
      : undefined;
  const provider = buildServerProvider({
    presentation: CLAUDE_PRESENTATION,
    enabled: claudeSettings.enabled,
    checkedAt,
    models,
    updateRequiredModels,
    slashCommands: dedupedSlashCommands,
    skills,
    probe: {
      installed: true,
      version: parsedVersion,
      status: "ready",
      auth,
      ...(versionUpgradeMessage ? { message: versionUpgradeMessage } : {}),
      usageLimits: resetCredits ? { ...usageLimits, resetCredits } : usageLimits,
    },
  });
  // Claude Code lists gateway models only while its one gateway cache holds this base URL, and
  // then all of them, including those already configured as custom models. First-party
  // Anthropic has no gateway cache, so its list is complete.
  return customApiEndpoint && !hasNonCatalogModels
    ? { ...provider, modelsIncomplete: true }
    : provider;
}, Effect.scoped);

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

export const makePendingClaudeProvider = Effect.fn("ClaudeProvider.makePendingClaudeProvider")(
  function* (
    claudeSettings: ClaudeSettings,
    modelCatalog: ClaudeModelCatalog = BUNDLED_CLAUDE_MODEL_CATALOG,
  ): Effect.fn.Return<ServerProviderDraft> {
    const checkedAt = yield* nowIso;
    const models = claudeProviderModels(
      modelCatalog.models.map((entry) => entry.model),
      claudeSettings.customModels,
    );

    if (!claudeSettings.enabled) {
      return buildServerProvider({
        presentation: CLAUDE_PRESENTATION,
        enabled: false,
        checkedAt,
        models,
        probe: {
          installed: false,
          version: null,
          status: "warning",
          auth: { status: "unknown" },
          message: "Claude is disabled in T3 Code settings.",
        },
      });
    }

    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: true,
      checkedAt,
      models,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Claude provider status has not been checked in this session yet.",
      },
    });
  },
);

export { probeClaudeCapabilities };
