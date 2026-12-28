import type {
  Bot,
  BotAccess,
  BotAccessLevel,
  BotOwnerGateway,
  BotAvatarCharacter,
  BotAvatarColor,
  BotAvatarId,
  BotGatewayInput,
  BotKind,
  BotUpsertInput,
} from "@t3tools/contracts/bots";
import type { BotId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerSettings } from "@t3tools/contracts/settings";
import {
  BOT_ACCESS_MAX_PEOPLE,
  DEFAULT_BOT_ACCESS,
  DEFAULT_BOT_ALLOW_GLOBS,
  DEFAULT_BOT_CONFIGURE_TRUHUB,
  DEFAULT_BOT_OWNER_GATEWAY,
  LEGACY_BOT_CONFIGURE_TRUHUB,
  LEGACY_BOT_OWNER_GATEWAY,
} from "@t3tools/contracts/bots";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";

import { botLocalMcpAllowed, checkBotGlobs } from "./botAbilities.logic";

const splitLines = (value: string) =>
  value
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

export const withGlobs = (allowText: string, globs: ReadonlyArray<string>) => {
  const lines = splitLines(allowText);
  const existing = new Set(lines);
  return [...lines, ...globs.filter((glob) => !existing.has(glob))].join("\n");
};

const splitList = (value: string) =>
  value
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter((item) => item !== "");

export interface BotGatewayDraft {
  readonly name: string;
  readonly mcpUrl: string;
  readonly tokenUrl: string;
  readonly clientId: string;
  /** A new secret to store; empty keeps the stored one. */
  readonly clientSecret: string;
  readonly clientSecretSet: boolean;
  readonly subjectTokenType: string;
  /** `name=value`, one per line. */
  readonly extraParams: string;
  readonly originalParams?: BotGatewayInput["extraParams"];
  readonly ownerEmail: string;
}

type BotWorkspaceMode = "brain" | "project";

export interface BotDraft {
  readonly id: BotId | null;
  readonly name: string;
  readonly kind: BotKind;
  readonly avatar: BotAvatarId | null;
  readonly avatarColor: BotAvatarColor | null;
  readonly avatarCharacter: BotAvatarCharacter | null;
  readonly instructions: string;
  readonly modelSelection: ModelSelection | null;
  /** Tried in order when the model hits a limit; empty uses the other signed-in providers. */
  readonly fallbackModelSelections: ReadonlyArray<ModelSelection>;
  readonly runtimeMode: RuntimeMode;
  readonly workspaceMode: BotWorkspaceMode;
  readonly brainPath: string | null;
  readonly projectId: string;
  readonly workspaceStrategy: Bot["workspaceStrategy"];
  readonly allow: string;
  readonly deny: string;
  readonly mcpServers: string;
  /** Attach the owner's MCP gateway (Settings → MCP servers), servers added later included. */
  readonly ownerGatewayInherit: boolean;
  /** Gateway servers the bot never gets. */
  readonly ownerGatewayExclude: ReadonlyArray<string>;
  /** Let turns other people start use the owner's gateway servers too. */
  readonly ownerGatewayShare: boolean;
  /**
   * Whether saving sends the gateway choice. False for a bot made before the setting existed until
   * its owner changes it here, so another edit leaves the server's stored state (and offer) alone.
   */
  readonly ownerGatewayChosen: boolean;
  /** Let the bot change The Hub (settings, connections, its own setup) in its owner's turns. */
  readonly configureTruHub: boolean;
  /** Like `ownerGatewayChosen`: an older bot's unanswered offer stays until this is set here. */
  readonly configureTruHubChosen: boolean;
  readonly wakeMentions: boolean;
  readonly wakeDirectMessages: boolean;
  readonly wakeRoutines: boolean;
  readonly enabled: boolean;
  readonly gateway: BotGatewayDraft | null;
  /** The bot had a gateway when the editor opened, so turning it off removes it. */
  readonly hadGateway: boolean;
  /** Who a team bot serves, and who may drive it like its owner. */
  readonly access: BotAccess;
}

export const EMPTY_GATEWAY: BotGatewayDraft = {
  name: "",
  mcpUrl: "",
  tokenUrl: "",
  clientId: "",
  clientSecret: "",
  clientSecretSet: false,
  subjectTokenType: "",
  extraParams: "",
  ownerEmail: "",
};

const formatParams = (params: BotGatewayInput["extraParams"]) =>
  params.map((param) => `${param.name}=${param.value}`).join("\n");

const parseParams = (value: string) =>
  splitLines(value).flatMap((line) => {
    const at = line.indexOf("=");
    return at <= 0 ? [] : [{ name: line.slice(0, at).trim(), value: line.slice(at + 1).trim() }];
  });

const gatewayToDraft = (gateway: NonNullable<Bot["gateway"]>): BotGatewayDraft => ({
  name: gateway.name,
  mcpUrl: gateway.mcpUrl,
  tokenUrl: gateway.tokenUrl,
  clientId: gateway.clientId,
  clientSecret: "",
  clientSecretSet: gateway.clientSecretSet,
  subjectTokenType: gateway.subjectTokenType,
  extraParams: formatParams(gateway.extraParams),
  originalParams: gateway.extraParams,
  ownerEmail: gateway.ownerEmail ?? "",
});

const gatewayComplete = (gateway: BotGatewayDraft) =>
  [
    gateway.name,
    gateway.mcpUrl,
    gateway.tokenUrl,
    gateway.clientId,
    gateway.subjectTokenType,
  ].every((value) => value.trim() !== "") &&
  (gateway.clientSecretSet || gateway.clientSecret !== "");

const gatewayInput = (gateway: BotGatewayDraft): BotGatewayInput => ({
  name: gateway.name.trim(),
  mcpUrl: gateway.mcpUrl.trim(),
  tokenUrl: gateway.tokenUrl.trim(),
  clientId: gateway.clientId.trim(),
  subjectTokenType: gateway.subjectTokenType.trim(),
  extraParams:
    gateway.originalParams && gateway.extraParams === formatParams(gateway.originalParams)
      ? gateway.originalParams
      : parseParams(gateway.extraParams),
  ...(gateway.ownerEmail.trim() === "" ? {} : { ownerEmail: gateway.ownerEmail.trim() }),
  ...(gateway.clientSecret === "" ? {} : { clientSecret: gateway.clientSecret }),
});

export const EMPTY_BOT_DRAFT: BotDraft = {
  id: null,
  name: "",
  kind: "personal",
  avatar: null,
  avatarColor: null,
  avatarCharacter: null,
  instructions: "",
  modelSelection: null,
  fallbackModelSelections: [],
  runtimeMode: "full-access",
  workspaceMode: "brain",
  brainPath: null,
  projectId: "",
  workspaceStrategy: { type: "root" },
  allow: DEFAULT_BOT_ALLOW_GLOBS.join("\n"),
  deny: "",
  mcpServers: "",
  ownerGatewayInherit: DEFAULT_BOT_OWNER_GATEWAY.inherit,
  ownerGatewayExclude: DEFAULT_BOT_OWNER_GATEWAY.exclude,
  ownerGatewayShare: DEFAULT_BOT_OWNER_GATEWAY.shareWithOthers,
  ownerGatewayChosen: true,
  configureTruHub: DEFAULT_BOT_CONFIGURE_TRUHUB.enabled,
  configureTruHubChosen: true,
  wakeMentions: true,
  wakeDirectMessages: true,
  wakeRoutines: true,
  enabled: true,
  gateway: null,
  hadGateway: false,
  access: DEFAULT_BOT_ACCESS,
};

/**
 * A draft's gateway fields for what the server stores. A bot made before the setting existed stores
 * nothing: off, and not sent on save until its owner changes it.
 */
export const ownerGatewayDraft = (
  stored: BotOwnerGateway | undefined,
): Pick<
  BotDraft,
  "ownerGatewayInherit" | "ownerGatewayExclude" | "ownerGatewayShare" | "ownerGatewayChosen"
> => ({
  ownerGatewayInherit: (stored ?? LEGACY_BOT_OWNER_GATEWAY).inherit,
  ownerGatewayExclude: (stored ?? LEGACY_BOT_OWNER_GATEWAY).exclude,
  ownerGatewayShare: (stored ?? LEGACY_BOT_OWNER_GATEWAY).shareWithOthers,
  ownerGatewayChosen: stored !== undefined,
});

export const botToDraft = (bot: Bot): BotDraft => ({
  id: bot.id,
  name: bot.name,
  kind: bot.kind,
  avatar: bot.avatar ?? null,
  avatarColor: bot.avatarColor ?? null,
  avatarCharacter: bot.avatarCharacter ?? null,
  instructions: bot.instructions,
  modelSelection: bot.modelSelection,
  fallbackModelSelections: bot.fallbackModelSelections ?? [],
  runtimeMode: bot.runtimeMode,
  workspaceMode: bot.brainPath !== undefined ? "brain" : "project",
  brainPath: bot.brainPath ?? null,
  projectId: bot.brainPath !== undefined ? "" : bot.projectId,
  workspaceStrategy: bot.workspaceStrategy,
  allow: bot.toolPolicy.allow.join("\n"),
  deny: bot.toolPolicy.deny.join("\n"),
  mcpServers: bot.toolPolicy.mcpServers.join(", "),
  ...ownerGatewayDraft(bot.toolPolicy.ownerGateway),
  ...configureTruHubDraft(bot.toolPolicy.configureTruHub),
  wakeMentions: bot.wake.mentions,
  wakeDirectMessages: bot.wake.directMessages,
  wakeRoutines: bot.wake.routines,
  enabled: bot.enabled,
  gateway: bot.gateway === undefined ? null : gatewayToDraft(bot.gateway),
  hadGateway: bot.gateway !== undefined,
  access: bot.access ?? DEFAULT_BOT_ACCESS,
});

export function botUpsertInput(
  draft: BotDraft,
  selection: ModelSelection,
  selectedProjectId?: ProjectId,
  saved: Pick<BotDraft, "avatarColor" | "avatarCharacter"> = EMPTY_BOT_DRAFT,
): BotUpsertInput {
  return {
    ...(draft.id ? { id: draft.id } : {}),
    name: draft.name.trim(),
    kind: draft.kind,
    ...(draft.avatar !== null ? { avatar: draft.avatar } : {}),
    // Omitted keeps the stored choice; null clears it.
    ...(draft.avatarColor !== saved.avatarColor ? { avatarColor: draft.avatarColor } : {}),
    ...(draft.avatarCharacter !== saved.avatarCharacter
      ? { avatarCharacter: draft.avatarCharacter }
      : {}),
    instructions: draft.instructions,
    modelSelection: selection,
    fallbackModelSelections:
      draft.fallbackModelSelections.length > 0 ? draft.fallbackModelSelections : null,
    runtimeMode: draft.runtimeMode,
    ...(selectedProjectId !== undefined
      ? {
          projectId: selectedProjectId,
          // A stored strategy belongs to the bot's own project; brain bots store their folder here.
          workspaceStrategy:
            selectedProjectId === draft.projectId ? draft.workspaceStrategy : { type: "root" },
        }
      : {}),
    toolPolicy: {
      mcpServers: splitList(draft.mcpServers),
      allow: splitLines(draft.allow),
      deny: splitLines(draft.deny),
      ...(draft.ownerGatewayChosen
        ? {
            ownerGateway: {
              inherit: draft.ownerGatewayInherit,
              exclude: [...new Set(draft.ownerGatewayExclude)].toSorted(),
              shareWithOthers: draft.ownerGatewayShare,
            },
          }
        : {}),
      ...(draft.configureTruHubChosen && draft.kind === "personal"
        ? { configureTruHub: { enabled: draft.configureTruHub } }
        : {}),
    },
    wake: {
      mentions: draft.wakeMentions,
      directMessages: draft.wakeDirectMessages,
      routines: draft.wakeRoutines,
    },
    enabled: draft.enabled,
    ...(draft.kind === "team" ? { access: draft.access } : {}),
    ...(draft.gateway !== null
      ? { gateway: gatewayInput(draft.gateway) }
      : draft.hadGateway
        ? { gateway: null }
        : {}),
  };
}

/** Adds a fallback at the end, replacing an earlier entry for the same provider instance. */
export function addFallback(
  fallbacks: ReadonlyArray<ModelSelection>,
  selection: ModelSelection,
): ReadonlyArray<ModelSelection> {
  return [...fallbacks.filter((entry) => entry.instanceId !== selection.instanceId), selection];
}

export function moveFallback(
  fallbacks: ReadonlyArray<ModelSelection>,
  index: number,
  offset: -1 | 1,
): ReadonlyArray<ModelSelection> {
  const target = index + offset;
  if (target < 0 || target >= fallbacks.length) return fallbacks;
  const next = [...fallbacks];
  [next[index], next[target]] = [next[target]!, next[index]!];
  return next;
}

export function botToolState(draft: BotDraft) {
  const activeMcpServers = splitList(draft.mcpServers);
  const allowLines = splitLines(draft.allow);
  const denyLines = splitLines(draft.deny);
  const attachedServers = [
    ...activeMcpServers,
    ...(draft.gateway !== null && draft.gateway.name.trim() !== ""
      ? [draft.gateway.name.trim()]
      : []),
  ];
  const allowIssues = checkBotGlobs(draft.allow, attachedServers);
  const denyIssues = checkBotGlobs(draft.deny, attachedServers).filter(
    (issue) => issue.kind === "invalid",
  );
  const globsValid = [...allowIssues, ...denyIssues].every((issue) => issue.kind !== "invalid");
  const localMcpAllowed = botLocalMcpAllowed(draft.kind, false);
  const localMcpBlocked = !localMcpAllowed && activeMcpServers.length > 0;

  return {
    activeMcpServers,
    allowLines,
    denyLines,
    allowIssues,
    denyIssues,
    localMcpAllowed,
    localMcpBlocked,
    valid:
      globsValid && !localMcpBlocked && (draft.gateway === null || gatewayComplete(draft.gateway)),
  };
}

/** T3's own server, which every bot already has under its own rules. */
const T3_MCP_SERVER_NAME = "t3-code";

/**
 * The owner's MCP gateway as a bot in `projectId` would get it: every enabled server in Settings →
 * MCP servers, the project's overrides applied, the same list the server attaches.
 */
export function ownerGatewayServers(
  settings: ServerSettings,
  projectId: ProjectId | null,
): Array<string> {
  return Object.entries(resolveProjectSettings(settings, projectId).settings.mcpServers)
    .filter(([name, server]) => server.enabled && name !== T3_MCP_SERVER_NAME)
    .map(([name]) => name)
    .toSorted((left, right) => left.localeCompare(right));
}

/** Which gateway servers the draft's bot gets, and which it leaves out. */
export function ownerGatewayState(draft: BotDraft, gatewayServers: ReadonlyArray<string>) {
  const excluded = new Set(draft.ownerGatewayExclude);
  const included = draft.ownerGatewayInherit
    ? gatewayServers.filter((name) => !excluded.has(name))
    : [];
  return { included, available: draft.kind === "personal" };
}

/** Includes or excludes one gateway server. */
export const toggleOwnerGatewayServer = (
  draft: BotDraft,
  name: string,
): Pick<BotDraft, "ownerGatewayExclude" | "ownerGatewayChosen"> => ({
  ownerGatewayExclude: draft.ownerGatewayExclude.includes(name)
    ? draft.ownerGatewayExclude.filter((entry) => entry !== name)
    : [...draft.ownerGatewayExclude, name],
  ownerGatewayChosen: true,
});

/** Turns the gateway on or off, a choice the next save sends. */
export const setOwnerGatewayInherit = (
  inherit: boolean,
): Pick<BotDraft, "ownerGatewayInherit" | "ownerGatewayChosen"> => ({
  ownerGatewayInherit: inherit,
  ownerGatewayChosen: true,
});

/**
 * Whether to offer the gateway for a bot made before the setting existed. The server marks the
 * bot until its owner answers; only someone who may change the bot (its owner, on this host) sees it.
 */
export const ownerGatewayOfferShown = (bot: Bot, canOperate: boolean) =>
  canOperate &&
  bot.kind === "personal" &&
  bot.ownerGatewayOffer === true &&
  // Full access includes the gateway, so its offer goes first; one card at a time.
  bot.fullAccessOffer !== true;

/** Like `ownerGatewayDraft`, for whether the bot may change The Hub. */
export const configureTruHubDraft = (
  stored: Bot["toolPolicy"]["configureTruHub"],
): Pick<BotDraft, "configureTruHub" | "configureTruHubChosen"> => ({
  configureTruHub: (stored ?? LEGACY_BOT_CONFIGURE_TRUHUB).enabled,
  configureTruHubChosen: stored !== undefined,
});

/** Like the gateway offer, after it: one card at a time. */
export const configureTruHubOfferShown = (bot: Bot, canOperate: boolean) =>
  canOperate &&
  bot.kind === "personal" &&
  bot.configureTruHubOffer === true &&
  bot.fullAccessOffer !== true &&
  bot.ownerGatewayOffer !== true;

/** Whether to offer full access to a bot made before it was the default; like the gateway offer. */
export const fullAccessOfferShown = (bot: Bot, canOperate: boolean) =>
  canOperate && bot.fullAccessOffer === true;

/** Adds someone to a team bot's list as a user; nobody is listed twice. */
export function addAccessPerson(
  access: BotAccess,
  person: { readonly id: string; readonly displayName: string },
): BotAccess {
  if (
    access.people.some((listed) => listed.personId === person.id) ||
    access.people.length >= BOT_ACCESS_MAX_PEOPLE
  ) {
    return access;
  }
  return {
    ...access,
    people: [
      ...access.people,
      { personId: person.id, displayName: person.displayName.trim() || person.id, level: "user" },
    ],
  };
}

export function removeAccessPerson(access: BotAccess, personId: string): BotAccess {
  return { ...access, people: access.people.filter((person) => person.personId !== personId) };
}

export function setAccessLevel(
  access: BotAccess,
  personId: string,
  level: BotAccessLevel,
): BotAccess {
  return {
    ...access,
    people: access.people.map((person) =>
      person.personId === personId ? { ...person, level } : person,
    ),
  };
}
