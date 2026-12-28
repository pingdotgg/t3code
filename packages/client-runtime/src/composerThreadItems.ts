import { type Bot } from "@t3tools/contracts/bots";
import { type BotAvatarId } from "@t3tools/contracts/bots";
import { type BotId } from "@t3tools/contracts/baseSchemas";
import { type BotKind } from "@t3tools/contracts/bots";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind, ScopedThreadRef } from "@t3tools/contracts/environment";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import { foldSearchQuery, rankSearchItems, scoreThreadSearch } from "@t3tools/shared/paletteSearch";
import { fileBasename } from "@t3tools/shared/path";

import type { EnvironmentProject, EnvironmentThreadShell } from "./state/models.ts";
import { isBotThreadId } from "./state/projects.ts";
import {
  filterWithoutMovedCopies,
  type ThreadOpenLedger,
  type ThreadSearchShell,
} from "./state/threadSearch.ts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

const COMPOSER_BOT_RESULT_LIMIT = 8;
const COMPOSER_THREAD_RESULT_LIMIT = 5;

export type ComposerBotCandidate = Pick<
  Bot,
  "id" | "name" | "kind" | "instructions" | "enabled" | "latestThreadId" | "avatar"
>;

export interface ComposerBotItem {
  readonly id: string;
  readonly type: "bot";
  readonly botId: BotId;
  readonly botName: string;
  readonly botKind: BotKind;
  readonly botAvatar?: BotAvatarId | undefined;
  readonly label: string;
  readonly description: string;
}

function firstInstructionLine(instructions: string): string {
  return (
    instructions
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? ""
  );
}

function botMatchRank(bot: ComposerBotCandidate, query: string): number | null {
  if (query.length === 0) return 0;
  const name = foldSearchQuery(bot.name);
  if (name === query) return 0;
  if (name.startsWith(query)) return 1;
  if (name.includes(` ${query}`)) return 2;
  if (name.includes(query)) return 3;
  if (foldSearchQuery(bot.instructions).includes(query)) return 4;
  return null;
}

/**
 * Enabled bots the user can tag from `@` inside a bot composer, ranked by name first
 * and instructions second, excluding disabled bots and the active bot itself.
 */
export function matchComposerBotItems(
  input: {
    bots: ReadonlyArray<ComposerBotCandidate>;
    excludeBotId: BotId | null;
    excludeThreadId: ThreadId | null;
    query: string;
  },
  resolve: M = mSource,
): ComposerBotItem[] {
  const query = foldSearchQuery(input.query);
  const ranked: Array<{ bot: ComposerBotCandidate; rank: number }> = [];
  for (const bot of input.bots) {
    if (!bot.enabled) continue;
    if (input.excludeBotId !== null && bot.id === input.excludeBotId) continue;
    if (input.excludeThreadId !== null && bot.latestThreadId === input.excludeThreadId) continue;
    const rank = botMatchRank(bot, query);
    if (rank === null) continue;
    ranked.push({ bot, rank });
  }
  ranked.sort(
    (left, right) =>
      left.rank - right.rank ||
      left.bot.name.localeCompare(right.bot.name, undefined, { sensitivity: "base" }),
  );
  return ranked.slice(0, COMPOSER_BOT_RESULT_LIMIT).map(({ bot }) => {
    const kindLabel =
      bot.kind === "team"
        ? resolve(msg({ context: "noun, search result type" })`Team bot`)
        : resolve(msg({ context: "noun, search result type" })`Personal bot`);
    const summary = firstInstructionLine(bot.instructions);
    return {
      id: `bot:${bot.id}`,
      type: "bot",
      botId: bot.id,
      botName: bot.name,
      botKind: bot.kind,
      ...(bot.avatar !== undefined ? { botAvatar: bot.avatar } : {}),
      label: bot.name,
      description: summary.length > 0 ? `${kindLabel} · ${summary}` : kindLabel,
    };
  });
}

export type ComposerProjectCandidate = Pick<
  EnvironmentProject,
  "id" | "environmentId" | "title" | "workspaceRoot" | "archivedAt" | "isScratch" | "isBots"
>;

export function matchComposerProjectItems(input: {
  projects: ReadonlyArray<ComposerProjectCandidate>;
  environmentId: EnvironmentId;
  query: string;
}) {
  const query = foldSearchQuery(input.query);
  if (query.length === 0) return [];
  const exact: ComposerProjectCandidate[] = [];
  const partial: ComposerProjectCandidate[] = [];
  for (const project of input.projects) {
    if (
      project.environmentId !== input.environmentId ||
      project.archivedAt ||
      project.isScratch ||
      project.isBots
    )
      continue;
    const title = foldSearchQuery(project.title);
    // Match the project's own folder; its parent folders are shared with every other project.
    const folder = foldSearchQuery(fileBasename(project.workspaceRoot));
    if (title === query || folder === query) exact.push(project);
    else if (title.includes(query) || folder.includes(query)) partial.push(project);
  }
  return exact
    .concat(partial)
    .slice(0, 5)
    .map((project) => ({
      id: `project:${project.environmentId}:${project.id}`,
      type: "path" as const,
      path: project.workspaceRoot,
      label: project.title,
      description: project.workspaceRoot,
    }));
}

export type ComposerThreadCandidate = ThreadSearchShell &
  Pick<EnvironmentThreadShell, "archivedAt" | "lineage"> &
  Partial<Pick<EnvironmentThreadShell, "delegatedFrom" | "handoff" | "movedFrom">>;

export interface ComposerThreadItem {
  readonly id: string;
  readonly type: "thread";
  readonly thread: ScopedThreadRef;
  readonly label: string;
  readonly description: string;
  /** Found only by allowing for a typo in the query. */
  readonly matchedByTypo: boolean;
}

/**
 * Threads to reference from the composer, matched and ranked like the command
 * palette, without subagent threads or other threads' side chats. The agent reads threads
 * on its own server and on the machines it links to, so candidates stay within those, and a
 * linked machine's threads say which machine they are on.
 */
export function matchComposerThreadItems(
  input: {
    shells: ReadonlyArray<ComposerThreadCandidate>;
    environmentId: EnvironmentId;
    /** The machines the composer's environment links to, by name. */
    linkedEnvironments: ReadonlyMap<EnvironmentId, string>;
    excludeThreadId: ThreadId | null;
    query: string;
    /** Recency is measured against this time. */
    now: number;
    /** This client's own opens, which rank like the palette's. */
    threadOpens: ThreadOpenLedger;
  },
  resolve: M = mSource,
): ComposerThreadItem[] {
  const query = foldSearchQuery(input.query);
  if (query.length === 0) return [];
  // Closing an unused side chat deletes it, so only one with a message is offered.
  const isOwnSideChat = (shell: ComposerThreadCandidate) =>
    shell.lineage.sideChat === true &&
    shell.environmentId === input.environmentId &&
    shell.lineage.parentThreadId === input.excludeThreadId &&
    shell.latestUserMessageAt !== null;
  const candidates = filterWithoutMovedCopies(
    input.shells,
    (shell) =>
      !isBotThreadId(shell.id) &&
      (shell.environmentId === input.environmentId ||
        input.linkedEnvironments.has(shell.environmentId)) &&
      !(shell.environmentId === input.environmentId && shell.id === input.excludeThreadId) &&
      shell.archivedAt === null &&
      shell.delegatedFrom == null &&
      (isListedThreadLineage(shell.lineage) || isOwnSideChat(shell)),
  );
  const score = (shell: ComposerThreadCandidate, options: { readonly typos: boolean }) =>
    scoreThreadSearch(query, input.threadOpens.subject(shell, null), input.now, {
      ...options,
      picks: false,
    });
  return rankSearchItems(candidates, score)
    .slice(0, COMPOSER_THREAD_RESULT_LIMIT)
    .map(({ item: shell }) => {
      const machine =
        shell.environmentId === input.environmentId
          ? undefined
          : input.linkedEnvironments.get(shell.environmentId);
      return {
        id: `thread:${shell.environmentId}:${shell.id}`,
        type: "thread",
        thread: { environmentId: shell.environmentId, threadId: shell.id },
        label: shell.title,
        description: isOwnSideChat(shell)
          ? resolve(msg("Side chat"))
          : machine === undefined
            ? resolve(msg({ context: "noun, search result type" })`Thread`)
            : resolve(msg`Thread on ${{ machine }}`),
        matchedByTypo: score(shell, { typos: false }) === null,
      };
    });
}

export interface ComposerEnvironmentCandidate {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machine: EnvironmentMachineKind;
}

export interface ComposerEnvironmentItem {
  readonly id: string;
  readonly type: "environment";
  readonly environmentId: EnvironmentId;
  readonly machine: EnvironmentMachineKind;
  readonly label: string;
  readonly description: string;
}

/**
 * The machines the `@` picker offers, so the agent can link or work there: the client's paired
 * machines and those the composer's environment links to. The composer's own environment is
 * left out. Like threads, they need a query: bare `@` stays a file picker.
 */
export function matchComposerEnvironmentItems(
  input: {
    environments: ReadonlyArray<ComposerEnvironmentCandidate>;
    /** The machines the composer's environment links to, by name. */
    linkedEnvironments: ReadonlyMap<EnvironmentId, string>;
    environmentId: EnvironmentId;
    query: string;
  },
  resolve: M = mSource,
): ComposerEnvironmentItem[] {
  const query = foldSearchQuery(input.query);
  if (query.length === 0) return [];
  const paired = new Set(input.environments.map((environment) => environment.environmentId));
  const linkedOnly = Array.from(input.linkedEnvironments, ([environmentId, label]) => ({
    environmentId,
    label,
    machine: "server" as const,
  })).filter((environment) => !paired.has(environment.environmentId));
  return [...input.environments, ...linkedOnly]
    .filter(
      (environment) =>
        environment.environmentId !== input.environmentId &&
        foldSearchQuery(environment.label).includes(query),
    )
    .map((environment) => ({
      id: `environment:${environment.environmentId}`,
      type: "environment",
      environmentId: environment.environmentId,
      machine: environment.machine,
      label: environment.label,
      description: resolve(msg({ context: "noun, search result type" })`Machine`),
    }));
}
