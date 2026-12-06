import {
  type Bot,
  type BotFolder,
  type EnvironmentId,
  isGroupBot,
  isListedThreadLineage,
  type ProjectId,
  resolveBotProjectId,
} from "@t3tools/contracts";

import { scopedProjectKey } from "../environment/scoped.ts";
import type { EnvironmentThreadShell } from "./models.ts";

/** A bot on one environment. Bots belong to the server that runs their chats. */
export interface EnvironmentBot {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  /** The project its chats run in, from its folder; null for an unfiled bot. */
  readonly projectId: ProjectId | null;
}

/** A folder of bots inside one environment's project. */
export interface EnvironmentBotFolder {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly folder: BotFolder;
}

/** One environment's bots and folders, keyed for the client. */
export function collectEnvironmentBots(
  environmentId: EnvironmentId,
  settings: { readonly bots: readonly Bot[]; readonly botFolders: readonly BotFolder[] },
): { readonly bots: EnvironmentBot[]; readonly folders: EnvironmentBotFolder[] } {
  return {
    bots: settings.bots.map((bot) => ({
      key: environmentBotKey(environmentId, bot.id),
      environmentId,
      bot,
      projectId: resolveBotProjectId(settings.botFolders, bot),
    })),
    folders: settings.botFolders.map((folder) => ({
      key: environmentBotKey(environmentId, folder.id),
      environmentId,
      folder,
    })),
  };
}

export function environmentBotKey(environmentId: EnvironmentId, botId: string): string {
  return `${environmentId}:${botId}`;
}

/** The bot whose chat a thread is, or null for an ordinary thread or a deleted bot's chat. */
export function findThreadBot(
  bots: readonly EnvironmentBot[],
  thread: { readonly environmentId: EnvironmentId; readonly botId: string | null },
): EnvironmentBot | null {
  if (thread.botId === null) return null;
  const key = environmentBotKey(thread.environmentId, thread.botId);
  return bots.find((candidate) => candidate.key === key) ?? null;
}

/** A bot's current chat, by bot key: its most recently active listed thread. */
export function resolveBotChats<
  T extends Pick<
    EnvironmentThreadShell,
    "environmentId" | "botId" | "lineage" | "archivedAt" | "updatedAt"
  >,
>(threads: readonly T[]): ReadonlyMap<string, T> {
  const chats = new Map<string, T>();
  for (const thread of threads) {
    if (
      thread.botId === null ||
      thread.archivedAt !== null ||
      !isListedThreadLineage(thread.lineage)
    ) {
      continue;
    }
    const key = environmentBotKey(thread.environmentId, thread.botId);
    const current = chats.get(key);
    if (current === undefined || thread.updatedAt > current.updatedAt) chats.set(key, thread);
  }
  return chats;
}

export interface BotFolderGroup {
  readonly folder: EnvironmentBotFolder;
  readonly bots: readonly EnvironmentBot[];
}

export interface BotTree {
  /** Each project's folders with their bots, by scoped project key, in settings order. */
  readonly foldersByProject: ReadonlyMap<string, readonly BotFolderGroup[]>;
  /** Bots in no folder, or in one that was deleted. */
  readonly unfiled: readonly EnvironmentBot[];
}

export function buildBotTree(
  folders: readonly EnvironmentBotFolder[],
  bots: readonly EnvironmentBot[],
): BotTree {
  const groups = new Map<string, { folder: EnvironmentBotFolder; bots: EnvironmentBot[] }>();
  const foldersByProject = new Map<
    string,
    { folder: EnvironmentBotFolder; bots: EnvironmentBot[] }[]
  >();
  for (const folder of folders) {
    const group = { folder, bots: [] };
    groups.set(folder.key, group);
    const projectKey = scopedProjectKey({
      environmentId: folder.environmentId,
      projectId: folder.folder.projectId,
    });
    const list = foldersByProject.get(projectKey);
    if (list) list.push(group);
    else foldersByProject.set(projectKey, [group]);
  }
  const unfiled: EnvironmentBot[] = [];
  for (const bot of bots) {
    const group =
      bot.bot.folderId === undefined
        ? undefined
        : groups.get(environmentBotKey(bot.environmentId, bot.bot.folderId));
    if (group) group.bots.push(bot);
    else unfiled.push(bot);
  }
  return { foldersByProject, unfiled };
}

/** The bots a group chat may include: single bots in the group's project, or unfiled ones. */
export function groupMemberCandidates(
  bots: readonly EnvironmentBot[],
  group: Pick<EnvironmentBot, "environmentId" | "projectId">,
): readonly EnvironmentBot[] {
  return bots.filter(
    (candidate) =>
      candidate.environmentId === group.environmentId &&
      candidate.projectId === group.projectId &&
      !isGroupBot(candidate.bot),
  );
}

/** A group's members that are still bots on its environment, in member order. */
export function resolveGroupMembers(
  bots: readonly EnvironmentBot[],
  group: EnvironmentBot,
): readonly Bot[] {
  return (group.bot.members ?? []).flatMap((id) => {
    const member = bots.find(
      (candidate) => candidate.environmentId === group.environmentId && candidate.bot.id === id,
    );
    return member ? [member.bot] : [];
  });
}

/** What a bot chat's header shows beside the name: a group's members, otherwise the bot's role. */
export function botChatSubtitle(bots: readonly EnvironmentBot[], chat: EnvironmentBot): string {
  if (!isGroupBot(chat.bot)) return chat.bot.role.trim();
  return resolveGroupMembers(bots, chat)
    .map((member) => member.name)
    .join(", ");
}

/**
 * The bots left after removing some: groups drop removed members, and a group with no
 * members left is no longer a group chat, so it goes too.
 */
export function withoutBots(bots: readonly Bot[], removedIds: ReadonlySet<string>): Bot[] {
  return bots.flatMap((bot) => {
    if (removedIds.has(bot.id)) return [];
    if (!bot.members?.some((id) => removedIds.has(id))) return [bot];
    const members = bot.members.filter((id) => !removedIds.has(id));
    return members.length === 0 ? [] : [{ ...bot, members }];
  });
}
