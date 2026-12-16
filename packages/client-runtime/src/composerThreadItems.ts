import {
  isListedThreadLineage,
  type BotIconId,
  type EnvironmentId,
  type EnvironmentMachineKind,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { foldSearchQuery, rankSearchItems, scoreThreadSearch } from "@t3tools/shared/paletteSearch";
import { fileBasename } from "@t3tools/shared/path";

import type { EnvironmentProject, EnvironmentThreadShell } from "./state/models.ts";
import { toServerClock } from "./clock.ts";
import { threadSearchSubject, type ThreadSearchShell } from "./state/threadSearch.ts";
import { resolveThreadActivityTimestamp } from "./state/threadSort.ts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

const COMPOSER_THREAD_RESULT_LIMIT = 5;

export type ComposerProjectCandidate = Pick<
  EnvironmentProject,
  "id" | "environmentId" | "title" | "workspaceRoot" | "archivedAt" | "isScratch"
>;

export function matchComposerProjectItems(input: {
  projects: ReadonlyArray<ComposerProjectCandidate>;
  environmentId: EnvironmentId;
  query: string;
}) {
  const query = foldSearchQuery(input.query);
  if (query.length === 0) return [];
  return input.projects
    .filter(
      (project) =>
        project.environmentId === input.environmentId &&
        !project.archivedAt &&
        !project.isScratch &&
        // Match the project's own folder; its parent folders are shared with every other project.
        (foldSearchQuery(project.title).includes(query) ||
          foldSearchQuery(fileBasename(project.workspaceRoot)).includes(query)),
    )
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
  Pick<
    EnvironmentThreadShell,
    | "archivedAt"
    | "lineage"
    | "runtime"
    | "latestRun"
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "pendingSubagentRequest"
    | "blockedOnThreadWait"
  > &
  Partial<Pick<EnvironmentThreadShell, "delegatedFrom" | "handoff">>;

const THREAD_STATUS_LABELS: Record<
  NonNullable<EnvironmentThreadShell["runtime"]>["status"],
  string
> = {
  preparing: msg("Preparing"),
  queued: msg("Queued"),
  starting: msg("Starting"),
  running: msg("Running"),
  waiting: msg("Waiting"),
  idle: msg("Waiting"),
  completed: msg("Completed"),
  interrupted: msg("Interrupted"),
  failed: msg("Failed"),
  cancelled: msg("Cancelled"),
  rolled_back: msg("Rolled back"),
};

function threadStatusLabel(shell: ComposerThreadCandidate, resolve: M): string {
  if (shell.hasPendingApprovals || shell.pendingSubagentRequest === "approval") {
    return resolve(msg("Needs approval"));
  }
  if (shell.hasPendingUserInput || shell.pendingSubagentRequest === "user_input") {
    return resolve(msg("Needs input"));
  }
  const status = shell.runtime?.status ?? shell.latestRun?.status;
  if (status === "running" && shell.blockedOnThreadWait) return resolve(msg("Waiting"));
  return resolve(status === undefined ? msg("Ready") : THREAD_STATUS_LABELS[status]);
}

function relativeTime(timestamp: string, now: number, resolve: M): string {
  const minutes = Math.max(0, Math.floor((now - Date.parse(timestamp)) / 60_000));
  if (minutes < 1) return resolve(msg("just now"));
  if (minutes < 60) return resolve(msg`${{ count: minutes }}m ago`);
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return resolve(msg`${{ count: hours }}h ago`);
  return resolve(msg`${{ count: Math.floor(hours / 24) }}d ago`);
}

export interface ComposerThreadItem {
  readonly id: string;
  readonly type: "thread";
  readonly thread: ScopedThreadRef;
  readonly label: string;
  readonly description: string;
  readonly isBot?: boolean;
  readonly botIcon?: BotIconId;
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
    environmentLabel?: string | null;
    /** The machines the composer's environment links to, by name. */
    linkedEnvironments: ReadonlyMap<EnvironmentId, string>;
    excludeThreadId: ThreadId | null;
    query: string;
    /** Recency is measured against this time. */
    now: number;
    /** Active Bot on `environmentId`, surfaced first under its custom name or `@bot`. */
    bot?: {
      readonly threadId: ThreadId | null;
      readonly name: string;
      readonly icon?: BotIconId;
    } | null;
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
  const botThreadId = input.bot?.threadId ?? null;
  const candidates = input.shells.filter(
    (shell) =>
      (shell.environmentId === input.environmentId ||
        input.linkedEnvironments.has(shell.environmentId)) &&
      !(shell.environmentId === input.environmentId && shell.id === input.excludeThreadId) &&
      shell.archivedAt === null &&
      shell.handoff?.state !== "departed" &&
      shell.delegatedFrom == null &&
      (isListedThreadLineage(shell.lineage) || isOwnSideChat(shell)),
  );
  const toItem = (shell: ComposerThreadCandidate, isBot: boolean): ComposerThreadItem => {
    const machine =
      shell.environmentId === input.environmentId
        ? (input.environmentLabel ?? resolve(msg("Local machine")))
        : input.linkedEnvironments.get(shell.environmentId);
    const activityTimestamp = resolveThreadActivityTimestamp(shell) ?? shell.createdAt;
    const timestamp =
      Date.parse(shell.updatedAt) > Date.parse(activityTimestamp)
        ? shell.updatedAt
        : activityTimestamp;
    const time = relativeTime(timestamp, toServerClock(shell.environmentId, input.now), resolve);
    const timestampLabel =
      Date.parse(timestamp) > Date.parse(shell.createdAt)
        ? resolve(msg`Last active ${{ time }}`)
        : resolve(msg`Created ${{ time }}`);
    return {
      id: `thread:${shell.environmentId}:${shell.id}`,
      type: "thread",
      thread: { environmentId: shell.environmentId, threadId: shell.id },
      label: isBot && input.bot ? input.bot.name : shell.title,
      description: [
        machine,
        ...(isBot ? [resolve(msg("Bot"))] : []),
        ...(isOwnSideChat(shell) ? [resolve(msg("Side chat"))] : []),
        threadStatusLabel(shell, resolve),
        timestampLabel,
      ].join(" · "),
      ...(isBot
        ? {
            isBot: true,
            ...(input.bot?.icon ? { botIcon: input.bot.icon } : {}),
          }
        : {}),
    };
  };
  const botShell =
    botThreadId === null
      ? undefined
      : candidates.find(
          (shell) => shell.environmentId === input.environmentId && shell.id === botThreadId,
        );
  // The Bot thread can fall outside the bounded shell window, so its mention must not depend on
  // its shell being present; only exclude self-mentions of the Bot thread itself.
  const botMatches =
    input.bot != null &&
    botThreadId !== null &&
    botThreadId !== input.excludeThreadId &&
    (foldSearchQuery(input.bot.name).includes(query) ||
      "bot".includes(query) ||
      (botShell !== undefined &&
        scoreThreadSearch(query, threadSearchSubject(botShell, null), input.now, {
          picks: false,
        }) !== null));
  const ranked = rankSearchItems(
    botMatches
      ? candidates.filter(
          (shell) => !(shell.environmentId === input.environmentId && shell.id === botThreadId),
        )
      : candidates,
    (shell, options) =>
      scoreThreadSearch(query, threadSearchSubject(shell, null), input.now, {
        ...options,
        picks: false,
      }),
  )
    .slice(0, botMatches ? COMPOSER_THREAD_RESULT_LIMIT - 1 : COMPOSER_THREAD_RESULT_LIMIT)
    .map(({ item: shell }) =>
      toItem(shell, shell.environmentId === input.environmentId && shell.id === botThreadId),
    );
  if (!botMatches || !input.bot || botThreadId === null) return ranked;
  const botItem: ComposerThreadItem =
    botShell !== undefined
      ? toItem(botShell, true)
      : {
          id: `thread:${input.environmentId}:${botThreadId}`,
          type: "thread",
          thread: { environmentId: input.environmentId, threadId: botThreadId },
          label: input.bot.name,
          description: [
            input.environmentLabel ?? resolve(msg("Local machine")),
            resolve(msg("Bot")),
            resolve(msg("Ready")),
          ].join(" · "),
          isBot: true,
          ...(input.bot.icon ? { botIcon: input.bot.icon } : {}),
        };
  return [botItem, ...ranked];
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
