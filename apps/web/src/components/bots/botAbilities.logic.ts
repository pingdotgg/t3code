import {
  type AbilityAccessLevel,
  type AbilityCategory,
  type BotAbilitiesState,
  type GatewayAbilityView,
} from "@t3tools/contracts/mcpGateway";
import {
  BOT_FULL_ACCESS_GLOB,
  BOT_SHARED_ALLOW_GLOBS,
  type BotKind,
} from "@t3tools/contracts/bots";
import { type WorkspaceProfile } from "@t3tools/contracts/workspaceProfile";

import { botToolAllowed } from "./botGuardrails.logic";

/** How far a bot may go with one ability; on/off abilities use only `off` and `act`. */
export type BotAbilityLevel = "off" | "read" | "act";

export type BotAbilityId = "files" | "browser" | "botOps";

/** The workspace decides what "files" means: its own notes, or an attached project's code. */
export type BotAbilityWorkspace = "brain" | "project";

const READ_GLOBS = ["Read", "Glob", "Grep"] as const;
const EDIT_GLOBS = ["Write", "Edit"] as const;
const BROWSER_GLOBS = ["mcp__t3-code__preview_*"] as const;
export const BOT_ROUTINES_GLOBS = ["mcp__t3-code__bot_routines"] as const;
const BOT_OPS_GLOBS = [
  ...BOT_ROUTINES_GLOBS,
  "mcp__t3-code__orchestrator_capabilities",
  "mcp__t3-code__delegate_task",
  "mcp__t3-code__task_status",
  "mcp__t3-code__task_cancel",
  "mcp__t3-code__t3_bot_list",
  "mcp__t3-code__t3_bot_create",
  "mcp__t3-code__t3_bot_message",
] as const;

export const BOT_ABILITY_LEVELS: Record<BotAbilityId, ReadonlyArray<BotAbilityLevel>> = {
  files: ["off", "read", "act"],
  browser: ["off", "act"],
  botOps: ["off", "act"],
};

const globsFor = (
  ability: BotAbilityId,
  level: BotAbilityLevel,
  workspace: BotAbilityWorkspace,
): ReadonlyArray<string> => {
  if (level === "off") return [];
  switch (ability) {
    case "files":
      return level === "read"
        ? READ_GLOBS
        : [...READ_GLOBS, ...EDIT_GLOBS, ...(workspace === "project" ? ["Bash"] : [])];
    case "browser":
      return BROWSER_GLOBS;
    case "botOps":
      return BOT_OPS_GLOBS;
  }
};

const ALL_GLOBS: Record<BotAbilityId, ReadonlySet<string>> = {
  files: new Set([...READ_GLOBS, ...EDIT_GLOBS, "Bash"]),
  browser: new Set(BROWSER_GLOBS),
  botOps: new Set(BOT_OPS_GLOBS),
};

/** A tool that stands for each level, checked against the fence like a real call. */
const SAMPLE_TOOLS: Record<BotAbilityId, Partial<Record<BotAbilityLevel, string>>> = {
  files: { read: "Read", act: "Write" },
  browser: { act: "mcp__t3-code__preview_open" },
  botOps: { act: "mcp__t3-code__bot_routines" },
};

/** The highest level whose sample tool the fence allows. */
export function botAbilityLevel(
  ability: BotAbilityId,
  allow: ReadonlyArray<string>,
  deny: ReadonlyArray<string>,
): BotAbilityLevel {
  const samples = SAMPLE_TOOLS[ability];
  const allowed = (level: BotAbilityLevel) => {
    const tool = samples[level];
    return tool !== undefined && botToolAllowed(tool, allow, deny);
  };
  return allowed("act") ? "act" : allowed("read") ? "read" : "off";
}

/** How much of full access a bot keeps: all of it, a narrow preset, or a list of its own. */
export type BotAccessMode = "full" | "files" | "filesShell" | "custom";
export const BOT_ACCESS_MODES: ReadonlyArray<BotAccessMode> = [
  "full",
  "files",
  "filesShell",
  "custom",
];

const FILES_GLOBS = [...READ_GLOBS, ...EDIT_GLOBS];
const MODE_GLOBS: Partial<Record<BotAccessMode, ReadonlyArray<string>>> = {
  files: FILES_GLOBS,
  filesShell: [...FILES_GLOBS, "Bash"],
};

const sameGlobs = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  new Set(left).size === new Set(right).size && left.every((glob) => right.includes(glob));

export function botAccessMode(allow: ReadonlyArray<string>): BotAccessMode {
  if (allow.includes(BOT_FULL_ACCESS_GLOB)) return "full";
  if (sameGlobs(allow, MODE_GLOBS.files!)) return "files";
  if (sameGlobs(allow, MODE_GLOBS.filesShell!)) return "filesShell";
  return "custom";
}

/**
 * Full access spelled out as the abilities this editor shows, every one at its fullest, so turning
 * one down narrows the bot instead of leaving the wildcard to allow it anyway.
 */
const withoutFullAccess = (allow: ReadonlyArray<string>): ReadonlyArray<string> =>
  allow.includes(BOT_FULL_ACCESS_GLOB)
    ? [
        ...new Set([
          ...allow.filter((glob) => glob !== BOT_FULL_ACCESS_GLOB),
          ...BOT_SHARED_ALLOW_GLOBS,
          "Bash",
        ]),
      ]
    : allow;

/** The allow list for a mode; custom starts from the current list, full access spelled out. */
export function allowForAccessMode(
  mode: BotAccessMode,
  allow: ReadonlyArray<string>,
): ReadonlyArray<string> {
  if (mode === "full") return [BOT_FULL_ACCESS_GLOB];
  return MODE_GLOBS[mode] ?? withoutFullAccess(allow);
}

/** Replaces one ability's globs in the allow list and keeps every other line as written. */
export function setBotAbilityLevel(
  allow: ReadonlyArray<string>,
  ability: BotAbilityId,
  level: BotAbilityLevel,
  workspace: BotAbilityWorkspace,
): ReadonlyArray<string> {
  const owned = ALL_GLOBS[ability];
  const kept = withoutFullAccess(allow).filter((glob) => !owned.has(glob));
  const existing = new Set(kept);
  return [...kept, ...globsFor(ability, level, workspace).filter((glob) => !existing.has(glob))];
}

export type BotGlobIssue =
  | { readonly kind: "invalid"; readonly line: number; readonly glob: string }
  | {
      readonly kind: "unattachedServer";
      readonly line: number;
      readonly glob: string;
      readonly server: string;
    };

const GLOB_PATTERN = /^[A-Za-z0-9_\-:.*]+$/;
const BUILT_IN_SERVERS = new Set(["t3-code"]);

/**
 * Instant checks for the Advanced editor. Invalid patterns block saving; a pattern for an MCP
 * server the bot doesn't attach only warns, since that server may be attached later.
 */
export function checkBotGlobs(
  text: string,
  attachedServers: ReadonlyArray<string>,
): ReadonlyArray<BotGlobIssue> {
  const attached = new Set([...BUILT_IN_SERVERS, ...attachedServers]);
  return text.split("\n").flatMap((raw, index): BotGlobIssue[] => {
    const glob = raw.trim();
    const line = index + 1;
    if (glob === "") return [];
    if (!GLOB_PATTERN.test(glob)) return [{ kind: "invalid", line, glob }];
    const server = /^mcp__([^_*][^*]*?)__/.exec(glob)?.[1];
    return server !== undefined && !attached.has(server)
      ? [{ kind: "unattachedServer", line, glob, server }]
      : [];
  });
}

export type BotAbilityLevels = Readonly<Record<BotAbilityId, BotAbilityLevel>>;

export type BotAbilityPreset = "assistant" | "coding" | "triage" | "research" | "blank";
export const BOT_ABILITY_PRESETS: ReadonlyArray<BotAbilityPreset> = [
  "assistant",
  "coding",
  "triage",
  "research",
  "blank",
];

/** The local abilities each template turns on; gateway abilities come from TruSphere. */
const PRESET_LEVELS: Record<BotAbilityPreset, BotAbilityLevels> = {
  assistant: { files: "act", browser: "off", botOps: "act" },
  coding: { files: "act", browser: "act", botOps: "act" },
  triage: { files: "act", browser: "off", botOps: "act" },
  research: { files: "act", browser: "act", botOps: "off" },
  blank: { files: "act", browser: "off", botOps: "off" },
};

export const botPresetLevels = (preset: BotAbilityPreset): BotAbilityLevels =>
  PRESET_LEVELS[preset];

/** Applies every level at once, keeping lines no ability owns. */
export function applyBotAbilityLevels(
  allow: ReadonlyArray<string>,
  levels: BotAbilityLevels,
  workspace: BotAbilityWorkspace,
): ReadonlyArray<string> {
  return (Object.keys(levels) as BotAbilityId[]).reduce(
    (lines, ability) => setBotAbilityLevel(lines, ability, levels[ability], workspace),
    allow,
  );
}

/** Raw globs, server lists and the gateway override are for people who build bots. */
export const canViewBotAdvanced = (profile: WorkspaceProfile | null): boolean =>
  profile === null ||
  profile === "engineer" ||
  profile === "bot_builder" ||
  profile === "org_admin";

/**
 * Local MCP servers skip TruSphere's sealed credentials, so only Personal bots may attach them;
 * a Team bot needs an org admin's exception.
 */
export const botLocalMcpAllowed = (kind: BotKind, orgException: boolean): boolean =>
  kind === "personal" || orgException;

const GATEWAY_CATEGORY_ORDER: ReadonlyArray<AbilityCategory> = [
  "company",
  "personal_apps",
  "dev_ops",
  "restricted",
];

/** Gateway abilities by category; workspace ones are edited locally through the tool fence. */
export function gatewayAbilityGroups(state: BotAbilitiesState): ReadonlyArray<{
  readonly category: AbilityCategory;
  readonly abilities: ReadonlyArray<GatewayAbilityView>;
}> {
  const gateway = state.abilities.filter((ability) => ability.locality === "trusphere_gateway");
  return GATEWAY_CATEGORY_ORDER.flatMap((category) => {
    const abilities = gateway.filter((ability) => ability.category === category);
    return abilities.length === 0 ? [] : [{ category, abilities }];
  });
}

export const gatewayAbilityLevels = (
  ability: GatewayAbilityView,
): ReadonlyArray<AbilityAccessLevel> =>
  ability.supportsReadOnly ? ["off", "read", "read_write"] : ["off", "read_write"];
