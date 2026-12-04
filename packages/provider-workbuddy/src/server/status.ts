// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { createModelCapabilities } from "@t3tools/shared/model";
import { causeErrorTag } from "@t3tools/shared/observability";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import {
  ProviderDriverKind,
  type ModelCapabilities,
  type ServerProvider,
  type ServerProviderModel,
  type ServerProviderSkill,
  type ServerProviderSlashCommand,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";

import {
  brokenVersionDetail,
  noCompatibilityPolicy,
  type ProviderCompatibilityLookup,
} from "@t3tools/provider-core/server/compatibility";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import {
  buildSelectOptionDescriptor,
  buildServerProvider,
  isCommandMissingCause,
  parseCliVersionResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  resolveProviderProbeTimeoutMs,
  spawnAndCollect,
  type ServerProviderDraft,
  type ServerProviderPresentation,
} from "@t3tools/provider-core/server/snapshotProbe";
import { WorkBuddySettings } from "../settings.ts";
import { resolveWorkBuddyHomeDir } from "./memory.ts";

export const WORKBUDDY_DRIVER_KIND = ProviderDriverKind.make("workbuddy");
export const WORKBUDDY_DISPLAY_NAME = "WorkBuddy";

const VERSION_PROBE_TIMEOUT_MS = 10_000;

export const WORKBUDDY_PRESENTATION: ServerProviderPresentation = {
  displayName: WORKBUDDY_DISPLAY_NAME,
  supportsConversationRollback: true,
  showInteractionModeToggle: true,
  reportsContextWindow: true,
  supportedRuntimeModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
};

const EFFORT_LABELS: Readonly<Record<string, string>> = {
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

const DEFAULT_EFFORTS = ["minimal", "low", "medium", "high"] as const;

function workBuddyModelCapabilities(
  efforts: ReadonlyArray<string> = DEFAULT_EFFORTS,
): ModelCapabilities {
  if (efforts.length === 0) {
    return createModelCapabilities({ optionDescriptors: [] });
  }
  const hasMedium = efforts.includes("medium");
  return createModelCapabilities({
    optionDescriptors: [
      buildSelectOptionDescriptor({
        id: "reasoningEffort",
        label: "Reasoning",
        options: efforts.map((effort, index) => ({
          value: effort,
          label: EFFORT_LABELS[effort] ?? effort,
          ...(effort === "medium" || (!hasMedium && index === 0) ? { isDefault: true } : {}),
        })),
      }),
    ],
  });
}

const DEFAULT_WORKBUDDY_CAPABILITIES = workBuddyModelCapabilities(DEFAULT_EFFORTS);

const DEFAULT_WORKBUDDY_MODEL: ServerProviderModel = {
  slug: "default",
  name: "WorkBuddy default",
  isCustom: false,
  isDefault: true,
  capabilities: DEFAULT_WORKBUDDY_CAPABILITIES,
};

/**
 * Fallback catalog used before the CLI has cached its product config. WorkBuddy ships its real
 * model list in the server-delivered product config, so this list goes stale on its own; the
 * cached config (see `loadCachedProductConfigModels`) replaces it whenever it is available.
 */
export const WORKBUDDY_BUILTIN_MODELS: ReadonlyArray<ServerProviderModel> = [
  DEFAULT_WORKBUDDY_MODEL,
  {
    slug: "auto",
    name: "Auto",
    isCustom: false,
    capabilities: workBuddyModelCapabilities([]),
  },
  {
    slug: "max-model",
    name: "Max",
    isCustom: false,
    capabilities: workBuddyModelCapabilities(["high"]),
  },
  {
    slug: "hy4std",
    name: "Hy4",
    isCustom: false,
    capabilities: workBuddyModelCapabilities(["high"]),
  },
  {
    slug: "hy4flash",
    name: "Hy4 flash",
    isCustom: false,
    capabilities: workBuddyModelCapabilities(["high"]),
  },
  {
    slug: "hy4flash-free",
    name: "Hy4 flash",
    isCustom: false,
    capabilities: workBuddyModelCapabilities(["high"]),
  },
  {
    slug: "deepseek-v4.1-flash-sg",
    name: "Deepseek-V4.1-Flash",
    isCustom: false,
    capabilities: workBuddyModelCapabilities(["low", "high", "max"]),
  },
  {
    slug: "gpt-6.2-astra",
    name: "GPT-6.2-Astra",
    isCustom: false,
    capabilities: workBuddyModelCapabilities(["high"]),
  },
  {
    slug: "gpt-6-astra",
    name: "GPT-6-Astra",
    isCustom: false,
    capabilities: workBuddyModelCapabilities(["low", "medium", "high", "xhigh", "max"]),
  },
  {
    slug: "gpt-6.2-sol",
    name: "GPT-6.2-Sol",
    isCustom: false,
    capabilities: workBuddyModelCapabilities(["high"]),
  },
  {
    slug: "gpt-6.1-sol",
    name: "GPT-6.1-Sol",
    isCustom: false,
    capabilities: workBuddyModelCapabilities(["low", "medium", "high", "xhigh", "max"]),
  },
  {
    slug: "gpt-6-sol",
    name: "GPT-6-Sol",
    isCustom: false,
    capabilities: workBuddyModelCapabilities(["low", "medium", "high", "xhigh", "max"]),
  },
  {
    slug: "gpt-6.1-terra",
    name: "GPT-6.1-Terra",
    isCustom: false,
    capabilities: workBuddyModelCapabilities(["high"]),
  },
  {
    slug: "gpt-6-luna",
    name: "GPT-6-Luna",
    isCustom: false,
    capabilities: workBuddyModelCapabilities(["low", "medium", "high", "xhigh", "max"]),
  },
  {
    slug: "gpt-5.6-sol",
    name: "GPT-5.6-Sol",
    isCustom: false,
    capabilities: workBuddyModelCapabilities(["low", "medium", "high", "xhigh", "max"]),
  },
  {
    slug: "gpt-5.6-terra",
    name: "GPT-5.6-Terra",
    isCustom: false,
    capabilities: workBuddyModelCapabilities(["low", "medium", "high", "xhigh", "max"]),
  },
  {
    slug: "gpt-5.6-luna",
    name: "GPT-5.6-Luna",
    isCustom: false,
    capabilities: workBuddyModelCapabilities(["low", "medium", "high", "xhigh", "max"]),
  },
  {
    slug: "grok-4.7",
    name: "Grok-4.7",
    isCustom: false,
    capabilities: workBuddyModelCapabilities(["low", "medium", "high", "xhigh"]),
  },
  {
    slug: "gemini-3.8-flash",
    name: "Gemini-3.8-Flash",
    isCustom: false,
    capabilities: workBuddyModelCapabilities(["low", "medium", "high"]),
  },
  {
    slug: "glm-5.4",
    name: "GLM-5.4",
    isCustom: false,
    capabilities: workBuddyModelCapabilities(["low", "high", "max"]),
  },
  {
    slug: "glm-5.3",
    name: "GLM-5.3",
    isCustom: false,
    capabilities: workBuddyModelCapabilities(["low", "high", "max"]),
  },
  {
    slug: "glm-5.3-flash",
    name: "GLM-5.3-Flash",
    isCustom: false,
    capabilities: workBuddyModelCapabilities(["low", "high", "max"]),
  },
  {
    slug: "kimi-k3.1-pro",
    name: "Kimi-K3.1-Pro",
    isCustom: false,
    capabilities: workBuddyModelCapabilities(["low", "high", "max"]),
  },
  {
    slug: "kimi-k3.1-pro-highspeed",
    name: "Kimi-K3.1-Pro-Highspeed",
    isCustom: false,
    capabilities: workBuddyModelCapabilities(["low", "high", "max"]),
  },
  {
    slug: "kimi-k3",
    name: "Kimi-K3",
    isCustom: false,
    capabilities: workBuddyModelCapabilities(["medium"]),
  },
  {
    slug: "minimax-m3.1-flash",
    name: "MiniMax-M3.1-Flash",
    isCustom: false,
    capabilities: workBuddyModelCapabilities(["low", "medium", "high", "xhigh", "max"]),
  },
];

export function resolveWorkBuddyExecutable(
  settings: WorkBuddySettings,
  homeDir: string,
): { readonly command: string; readonly prefixArgs: ReadonlyArray<string> } {
  const cliEntry = settings.cliEntryPath.trim();
  const expandedCliEntry = cliEntry ? expandHomePath(cliEntry, homeDir) : "";
  const binary = settings.binaryPath.trim();
  if (expandedCliEntry.length > 0) {
    return {
      command: binary.length > 0 ? expandHomePath(binary, homeDir) : process.execPath,
      prefixArgs: [expandedCliEntry],
    };
  }
  return {
    command: binary.length > 0 ? expandHomePath(binary, homeDir) : "codebuddy",
    prefixArgs: [],
  };
}

interface RawWorkBuddyModelEntry {
  readonly id?: unknown;
  readonly slug?: unknown;
  readonly name?: unknown;
  readonly url?: unknown;
  readonly supportsReasoning?: unknown;
  readonly reasoning?: {
    readonly supportedEfforts?: unknown;
  };
}

export function parseWorkBuddyModelsJson(raw: string): ReadonlyArray<ServerProviderModel> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const models: Array<ServerProviderModel> = [];
  for (const entry of parsed as ReadonlyArray<RawWorkBuddyModelEntry>) {
    if (typeof entry !== "object" || entry === null) continue;
    const rawId =
      typeof entry.slug === "string" && entry.slug.trim().length > 0
        ? entry.slug.trim()
        : typeof entry.id === "string" && entry.id.trim().length > 0
          ? entry.id.trim()
          : undefined;
    if (!rawId) continue;
    const slug =
      typeof entry.url === "string" &&
      entry.url.trim().length > 0 &&
      !rawId.includes(":") &&
      !rawId.includes("/")
        ? `custom-local:${rawId}`
        : rawId;
    const name =
      typeof entry.name === "string" && entry.name.trim().length > 0 ? entry.name.trim() : rawId;
    const efforts = Array.isArray(entry.reasoning?.supportedEfforts)
      ? entry.reasoning.supportedEfforts.filter(
          (item): item is string => typeof item === "string" && item.trim().length > 0,
        )
      : undefined;
    const supportsReasoning =
      typeof entry.supportsReasoning === "boolean"
        ? entry.supportsReasoning
        : (efforts?.length ?? 0) > 0;
    models.push({
      slug,
      name,
      isCustom: typeof entry.url === "string" && entry.url.trim().length > 0,
      capabilities: supportsReasoning
        ? workBuddyModelCapabilities(efforts && efforts.length > 0 ? efforts : DEFAULT_EFFORTS)
        : workBuddyModelCapabilities([]),
    });
  }
  return models;
}

interface RawWorkBuddyProductModelEntry {
  readonly id?: unknown;
  readonly name?: unknown;
  readonly maxInputTokens?: unknown;
  readonly maxOutputTokens?: unknown;
  readonly supportsToolCall?: unknown;
  readonly supportsReasoning?: unknown;
  readonly isDefault?: unknown;
  readonly reasoning?: {
    readonly supportedEfforts?: unknown;
    readonly effort?: unknown;
  };
  readonly tags?: unknown;
}

/**
 * The desktop app and CLI cache the server-delivered product config under `cache/`. Its `models`
 * array is the account's real model catalog, so the picker follows WorkBuddy's own releases
 * instead of a list compiled into T3. Media models carry only tags; chat models carry token
 * limits. `quick-answer` reports `supportsToolCall: false`, which an agent turn cannot use.
 */
export function parseWorkBuddyProductConfigModels(raw: string): ReadonlyArray<ServerProviderModel> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const models = (parsed as { models?: unknown } | null)?.models;
  if (!Array.isArray(models)) return [];
  const result: Array<ServerProviderModel> = [];
  for (const entry of models as ReadonlyArray<RawWorkBuddyProductModelEntry>) {
    if (typeof entry !== "object" || entry === null) continue;
    if (typeof entry.id !== "string" || entry.id.trim().length === 0) continue;
    // Instance-local routing groups live only in the cache of the app that created them.
    if (entry.id.startsWith("custom-local:")) continue;
    if (typeof entry.maxInputTokens !== "number") continue;
    if (entry.supportsToolCall === false) continue;
    const rawEfforts = entry.reasoning?.supportedEfforts;
    const efforts = Array.isArray(rawEfforts)
      ? rawEfforts.filter((item): item is string => typeof item === "string" && item.length > 0)
      : typeof entry.reasoning?.effort === "string"
        ? [entry.reasoning.effort]
        : [];
    result.push({
      slug: entry.id.trim(),
      name:
        typeof entry.name === "string" && entry.name.trim().length > 0
          ? entry.name.trim()
          : entry.id.trim(),
      isCustom: false,
      ...(entry.isDefault === true ? { isDefault: true } : {}),
      capabilities:
        entry.supportsReasoning === true || efforts.length > 0
          ? workBuddyModelCapabilities(efforts.length > 0 ? efforts : DEFAULT_EFFORTS)
          : workBuddyModelCapabilities([]),
    });
  }
  return result;
}

/** Newest cached product config wins; a partial or corrupt cache just contributes nothing. */
const loadCachedProductConfigModels = Effect.fnUntraced(function* (configDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const cacheDir = NodePath.join(configDir, "cache");
  const names = yield* fs
    .readDirectory(cacheDir)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const candidates = names.filter(
    (name) => name.startsWith("acc-product-config-v3-") && name.endsWith(".json"),
  );
  let newest: { readonly name: string; readonly mtimeMs: number } | undefined;
  for (const name of candidates) {
    const info = yield* fs.stat(NodePath.join(cacheDir, name)).pipe(Effect.option);
    if (info._tag === "None" || info.value.type !== "File") continue;
    const mtimeMs = info.value.mtime._tag === "Some" ? info.value.mtime.value.getTime() : 0;
    if (newest === undefined || mtimeMs > newest.mtimeMs) newest = { name, mtimeMs };
  }
  if (newest === undefined) return [];
  const raw = yield* fs
    .readFileString(NodePath.join(cacheDir, newest.name))
    .pipe(Effect.orElseSucceed(() => ""));
  return raw.length > 0 ? parseWorkBuddyProductConfigModels(raw) : [];
});

export const loadWorkBuddyCatalogModels = Effect.fn("workbuddy.loadWorkBuddyCatalogModels")(
  function* (configDir: string, settings: WorkBuddySettings) {
    const fs = yield* FileSystem.FileSystem;
    const modelsPath = NodePath.join(configDir, "models.json");
    const raw = yield* fs.readFileString(modelsPath).pipe(Effect.orElseSucceed(() => ""));
    const diskModels = raw.length > 0 ? parseWorkBuddyModelsJson(raw) : [];
    const productModels = yield* loadCachedProductConfigModels(configDir);

    // Precedence: the user's own models.json, then the server-delivered catalog, then the
    // compiled-in fallback for a machine that has never cached a product config.
    const mergedBySlug = new Map<string, ServerProviderModel>();
    for (const model of [DEFAULT_WORKBUDDY_MODEL, ...diskModels, ...productModels]) {
      if (!mergedBySlug.has(model.slug)) {
        mergedBySlug.set(model.slug, model);
      }
    }
    for (const model of WORKBUDDY_BUILTIN_MODELS) {
      if (!mergedBySlug.has(model.slug)) {
        mergedBySlug.set(model.slug, model);
      }
    }

    return providerModelsFromSettings(
      Array.from(mergedBySlug.values()),
      settings.customModels,
      DEFAULT_WORKBUDDY_CAPABILITIES,
    );
  },
);

function parseSkillFrontmatter(content: string): {
  readonly name?: string;
  readonly description?: string;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(content);
  if (!match?.[1]) return {};
  const lines = match[1].split(/\r?\n/u);
  let name: string | undefined;
  let description: string | undefined;
  for (const line of lines) {
    const nameMatch = /^name:\s*(.+)$/iu.exec(line);
    if (nameMatch?.[1]) {
      name = nameMatch[1].trim().replace(/^['"]|['"]$/gu, "");
    }
    const descMatch = /^description:\s*(.+)$/iu.exec(line);
    if (descMatch?.[1]) {
      description = descMatch[1].trim().replace(/^['"]|['"]$/gu, "");
    }
  }
  return { ...(name ? { name } : {}), ...(description ? { description } : {}) };
}

const scanSkillsDirectory = Effect.fn("workbuddy.scanSkillsDirectory")(function* (
  skillsRoot: string,
  scope: "user" | "project",
) {
  const fs = yield* FileSystem.FileSystem;
  const exists = yield* fs.exists(skillsRoot).pipe(Effect.orElseSucceed(() => false));
  if (!exists) return [];
  const entries = yield* fs.readDirectory(skillsRoot).pipe(Effect.orElseSucceed(() => []));
  const skills: Array<ServerProviderSkill> = [];
  for (const entry of entries) {
    const skillDir = NodePath.join(skillsRoot, entry);
    const skillFile = NodePath.join(skillDir, "SKILL.md");
    const hasSkillFile = yield* fs.exists(skillFile).pipe(Effect.orElseSucceed(() => false));
    if (!hasSkillFile) continue;
    const content = yield* fs.readFileString(skillFile).pipe(Effect.orElseSucceed(() => ""));
    const meta = parseSkillFrontmatter(content);
    const name = meta.name || entry;
    skills.push({
      name,
      path: skillFile,
      scope,
      enabled: true,
      ...(meta.description ? { description: meta.description } : {}),
    });
  }
  return skills;
});

export const discoverWorkBuddySkills = Effect.fn("workbuddy.discoverWorkBuddySkills")(function* (
  configDir: string,
  cwd?: string | undefined,
) {
  const userSkills = yield* scanSkillsDirectory(NodePath.join(configDir, "skills"), "user");
  const projectSkills: Array<ServerProviderSkill> = [];
  if (cwd) {
    for (const dirName of [".codebuddy", ".workbuddy"] as const) {
      const found = yield* scanSkillsDirectory(NodePath.join(cwd, dirName, "skills"), "project");
      projectSkills.push(...found);
    }
  }
  const byName = new Map<string, ServerProviderSkill>();
  for (const skill of [...projectSkills, ...userSkills]) {
    if (!byName.has(skill.name)) {
      byName.set(skill.name, skill);
    }
  }
  return Array.from(byName.values());
});

const scanCommandsDirectory = Effect.fn("workbuddy.scanCommandsDirectory")(function* (
  commandsDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const exists = yield* fs.exists(commandsDir).pipe(Effect.orElseSucceed(() => false));
  if (!exists) return [];
  const entries = yield* fs.readDirectory(commandsDir).pipe(Effect.orElseSucceed(() => []));
  const commands: Array<ServerProviderSlashCommand> = [];
  for (const entry of entries) {
    if (!entry.endsWith(".md")) continue;
    const name = entry.slice(0, -".md".length).trim();
    if (!name) continue;
    commands.push({
      name,
      description: `Run /${name}`,
    });
  }
  return commands;
});

export const discoverWorkBuddyCommandsForCwd = Effect.fn(
  "workbuddy.discoverWorkBuddyCommandsForCwd",
)(function* (configDir: string, cwd?: string | undefined) {
  const userCommands = yield* scanCommandsDirectory(NodePath.join(configDir, "commands"));
  const projectCommands: Array<ServerProviderSlashCommand> = [];
  if (cwd) {
    for (const dirName of [".codebuddy", ".workbuddy"] as const) {
      const found = yield* scanCommandsDirectory(NodePath.join(cwd, dirName, "commands"));
      projectCommands.push(...found);
    }
  }
  const builtIns: ReadonlyArray<ServerProviderSlashCommand> = [
    { name: "compact", description: "Compact conversation context" },
    { name: "clear", description: "Clear conversation history" },
    { name: "cost", description: "Show session token and cost usage" },
    { name: "context", description: "Inspect current context usage" },
  ];
  const byName = new Map<string, ServerProviderSlashCommand>();
  for (const cmd of [...projectCommands, ...userCommands, ...builtIns]) {
    if (!byName.has(cmd.name)) {
      byName.set(cmd.name, cmd);
    }
  }
  return Array.from(byName.values());
});

export const buildInitialWorkBuddyProviderSnapshot = Effect.fn(
  "workbuddy.buildInitialWorkBuddyProviderSnapshot",
)(function* (settings: WorkBuddySettings): Effect.fn.Return<ServerProviderDraft> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const models = providerModelsFromSettings(
    WORKBUDDY_BUILTIN_MODELS,
    settings.customModels,
    DEFAULT_WORKBUDDY_CAPABILITIES,
  );
  return buildServerProvider({
    driver: WORKBUDDY_DRIVER_KIND,
    presentation: WORKBUDDY_PRESENTATION,
    enabled: settings.enabled,
    checkedAt,
    models,
    probe: {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: settings.enabled
        ? "Checking WorkBuddy CLI availability..."
        : "WorkBuddy is disabled in T3 Code settings.",
    },
  });
});

export const checkWorkBuddyProviderStatus = Effect.fn("workbuddy.checkWorkBuddyProviderStatus")(
  function* (input: {
    readonly settings: WorkBuddySettings;
    readonly env?: NodeJS.ProcessEnv;
    readonly cwd?: string | undefined;
    readonly compatibility?: ProviderCompatibilityLookup;
  }) {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const homeDir = yield* HostProcess.HomeDirectory;
    const pathService = yield* Path.Path;
    const compatibility = input.compatibility ?? noCompatibilityPolicy;
    const configDir = yield* resolveWorkBuddyHomeDir(input.settings.homePath, input.env);
    const models = yield* loadWorkBuddyCatalogModels(configDir, input.settings);
    const skills = yield* discoverWorkBuddySkills(configDir, input.cwd);
    const slashCommands = yield* discoverWorkBuddyCommandsForCwd(configDir, input.cwd);

    if (!input.settings.enabled) {
      return buildServerProvider({
        driver: WORKBUDDY_DRIVER_KIND,
        presentation: WORKBUDDY_PRESENTATION,
        enabled: false,
        checkedAt,
        models,
        skills,
        slashCommands,
        probe: {
          installed: false,
          version: null,
          status: "warning",
          auth: { status: "unknown" },
          message: "WorkBuddy is disabled in T3 Code settings.",
        },
      });
    }

    const { command, prefixArgs } = resolveWorkBuddyExecutable(input.settings, homeDir);
    const probeEnv = providerProbeEnvironment(input.env ?? {});
    const probeTimeoutMs = resolveProviderProbeTimeoutMs(
      WORKBUDDY_DRIVER_KIND,
      VERSION_PROBE_TIMEOUT_MS,
      input.env,
    );
    const versionResult = yield* Effect.gen(function* () {
      const spawnCommand = yield* resolveSpawnCommand(command, [...prefixArgs, "--version"], {
        env: probeEnv,
      });
      return yield* spawnAndCollect(
        command,
        ChildProcess.make(spawnCommand.command, spawnCommand.args, {
          env: probeEnv,
          shell: spawnCommand.shell,
        }),
      );
    }).pipe(Effect.timeoutOption(probeTimeoutMs), Effect.result);

    if (Result.isFailure(versionResult)) {
      const error = versionResult.failure;
      const missing = isCommandMissingCause(error);
      return buildServerProvider({
        driver: WORKBUDDY_DRIVER_KIND,
        presentation: WORKBUDDY_PRESENTATION,
        enabled: true,
        checkedAt,
        models,
        skills,
        slashCommands,
        probe: {
          installed: !missing,
          version: null,
          status: "error",
          auth: { status: "unknown" },
          message: missing
            ? `WorkBuddy CLI (${pathService.basename(command)}) is not installed or not on PATH.`
            : "Failed to execute WorkBuddy CLI health check.",
        },
      });
    }

    if (Option.isNone(versionResult.success)) {
      return buildServerProvider({
        driver: WORKBUDDY_DRIVER_KIND,
        presentation: WORKBUDDY_PRESENTATION,
        enabled: true,
        checkedAt,
        models,
        skills,
        slashCommands,
        probe: {
          installed: true,
          version: null,
          status: "error",
          auth: { status: "unknown" },
          message: `WorkBuddy CLI (${pathService.basename(command)}) did not respond before probe timeout.`,
        },
      });
    }

    const collected = versionResult.success.value;
    const version = parseCliVersionResult(collected);
    if (collected.code !== 0) {
      return buildServerProvider({
        driver: WORKBUDDY_DRIVER_KIND,
        presentation: WORKBUDDY_PRESENTATION,
        enabled: true,
        checkedAt,
        models,
        skills,
        slashCommands,
        probe: {
          installed: true,
          version,
          status: "error",
          auth: { status: "unknown" },
          message:
            collected.stderr.trim() ||
            `WorkBuddy CLI (${pathService.basename(command)}) failed during health check.`,
        },
      });
    }

    const advisory = version ? yield* compatibility(WORKBUDDY_DRIVER_KIND, version) : undefined;
    const brokenMessage = version
      ? brokenVersionDetail({
          name: WORKBUDDY_DISPLAY_NAME,
          version,
          advisory,
        })
      : undefined;

    return buildServerProvider({
      driver: WORKBUDDY_DRIVER_KIND,
      presentation: WORKBUDDY_PRESENTATION,
      enabled: true,
      checkedAt,
      models,
      skills,
      slashCommands,
      probe: {
        installed: true,
        version,
        status: brokenMessage ? "error" : "ready",
        auth: { status: "authenticated", label: "WorkBuddy" },
        ...(brokenMessage ? { message: brokenMessage } : {}),
      },
    });
  },
);

export const enrichWorkBuddySnapshot = (input: {
  readonly snapshot: ServerProvider;
  readonly maintenanceCapabilities: ProviderMaintenanceCapabilities;
  readonly enableProviderUpdateChecks?: boolean;
  readonly publishSnapshot: (snapshot: ServerProvider) => Effect.Effect<void>;
}): Effect.Effect<
  void,
  never,
  HttpClient.HttpClient | ProviderLatestVersions.ProviderLatestVersions
> =>
  enrichProviderSnapshotWithVersionAdvisory(input.snapshot, input.maintenanceCapabilities, {
    enableProviderUpdateChecks: input.enableProviderUpdateChecks,
  }).pipe(
    Effect.flatMap((enrichedSnapshot) => input.publishSnapshot(enrichedSnapshot)),
    Effect.catchCause((cause) =>
      Effect.logWarning("WorkBuddy version advisory enrichment failed", {
        errorTag: causeErrorTag(cause),
      }),
    ),
    Effect.asVoid,
  );
