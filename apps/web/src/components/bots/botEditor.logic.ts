import type {
  Bot,
  BotAvatarCharacter,
  BotAvatarColor,
  BotAvatarId,
  BotGatewayInput,
  BotId,
  BotKind,
  BotUpsertInput,
  ModelSelection,
  ProjectId,
  RuntimeMode,
} from "@t3tools/contracts";

import { botLocalMcpAllowed, checkBotGlobs, DEFAULT_BOT_ALLOW_GLOBS } from "./botAbilities.logic";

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
  readonly runtimeMode: RuntimeMode;
  readonly workspaceMode: BotWorkspaceMode;
  readonly brainPath: string | null;
  readonly projectId: string;
  readonly workspaceStrategy: Bot["workspaceStrategy"];
  readonly allow: string;
  readonly deny: string;
  readonly mcpServers: string;
  readonly wakeMentions: boolean;
  readonly wakeDirectMessages: boolean;
  readonly wakeRoutines: boolean;
  readonly enabled: boolean;
  readonly gateway: BotGatewayDraft | null;
  /** The bot had a gateway when the editor opened, so turning it off removes it. */
  readonly hadGateway: boolean;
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
  runtimeMode: "full-access",
  workspaceMode: "brain",
  brainPath: null,
  projectId: "",
  workspaceStrategy: { type: "root" },
  allow: DEFAULT_BOT_ALLOW_GLOBS.join("\n"),
  deny: "",
  mcpServers: "",
  wakeMentions: true,
  wakeDirectMessages: true,
  wakeRoutines: true,
  enabled: true,
  gateway: null,
  hadGateway: false,
};

export const botToDraft = (bot: Bot): BotDraft => ({
  id: bot.id,
  name: bot.name,
  kind: bot.kind,
  avatar: bot.avatar ?? null,
  avatarColor: bot.avatarColor ?? null,
  avatarCharacter: bot.avatarCharacter ?? null,
  instructions: bot.instructions,
  modelSelection: bot.modelSelection,
  runtimeMode: bot.runtimeMode,
  workspaceMode: bot.brainPath !== undefined ? "brain" : "project",
  brainPath: bot.brainPath ?? null,
  projectId: bot.brainPath !== undefined ? "" : bot.projectId,
  workspaceStrategy: bot.workspaceStrategy,
  allow: bot.toolPolicy.allow.join("\n"),
  deny: bot.toolPolicy.deny.join("\n"),
  mcpServers: bot.toolPolicy.mcpServers.join(", "),
  wakeMentions: bot.wake.mentions,
  wakeDirectMessages: bot.wake.directMessages,
  wakeRoutines: bot.wake.routines,
  enabled: bot.enabled,
  gateway: bot.gateway === undefined ? null : gatewayToDraft(bot.gateway),
  hadGateway: bot.gateway !== undefined,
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
    },
    wake: {
      mentions: draft.wakeMentions,
      directMessages: draft.wakeDirectMessages,
      routines: draft.wakeRoutines,
    },
    enabled: draft.enabled,
    ...(draft.gateway !== null
      ? { gateway: gatewayInput(draft.gateway) }
      : draft.hadGateway
        ? { gateway: null }
        : {}),
  };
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
