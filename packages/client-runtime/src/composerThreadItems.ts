import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind, ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  isListedThreadLineage,
  threadGroupContainsId,
  type ThreadGroup,
} from "@t3tools/contracts/orchestrationV2";
import { foldSearchQuery, rankSearchItems, scoreThreadSearch } from "@t3tools/shared/paletteSearch";
import { fileBasename } from "@t3tools/shared/path";

import type { EnvironmentProject, EnvironmentThreadShell } from "./state/models.ts";
import { canonicalThreadGroupForest, threadGroupBreadcrumb } from "./state/threadGroups.ts";
import {
  filterWithoutMovedCopies,
  isFoundUnderParent,
  type ThreadOpenLedger,
  type ThreadSearchShell,
} from "./state/threadSearch.ts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

const COMPOSER_THREAD_RESULT_LIMIT = 5;
const COMPOSER_THREAD_GROUP_RESULT_LIMIT = 5;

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
  const exact: ComposerProjectCandidate[] = [];
  const partial: ComposerProjectCandidate[] = [];
  for (const project of input.projects) {
    if (project.environmentId !== input.environmentId || project.archivedAt || project.isScratch)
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
  Partial<
    Pick<
      EnvironmentThreadShell,
      "delegatedFrom" | "handoff" | "movedFrom" | "parentMoved" | "settledOverride"
    >
  >;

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
      (shell.environmentId === input.environmentId ||
        input.linkedEnvironments.has(shell.environmentId)) &&
      !(shell.environmentId === input.environmentId && shell.id === input.excludeThreadId) &&
      shell.archivedAt === null &&
      !isFoundUnderParent(shell) &&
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

export interface ComposerThreadGroupCandidate {
  readonly environmentId: EnvironmentId;
  readonly group?: ThreadGroup | null | undefined;
  readonly archivedAt?: string | null | undefined;
  readonly settledOverride?: "settled" | "active" | null | undefined;
  readonly deletedAt?: string | null | undefined;
}

export interface ComposerThreadGroupItem {
  readonly id: string;
  readonly type: "thread-group";
  readonly environmentId: EnvironmentId;
  readonly group: ThreadGroup;
  readonly breadcrumb: string;
  readonly activeThreadCount: number;
  readonly label: string;
  readonly description: string;
}

/**
 * Top-level and nested thread groups to mention from `@`, showing breadcrumb
 * hierarchy and active (non-archived, non-settled, non-deleted) thread count.
 * Requires a non-empty query so bare `@` stays a file picker.
 */
export function matchComposerThreadGroupItems(
  input: {
    threads: ReadonlyArray<ComposerThreadGroupCandidate>;
    environmentId: EnvironmentId;
    query: string;
  },
  resolve: M = mSource,
): ComposerThreadGroupItem[] {
  const query = foldSearchQuery(input.query);
  if (query.length === 0) return [];
  const envThreads = input.threads.filter(
    (thread) => thread.environmentId === input.environmentId && thread.group != null,
  );
  if (envThreads.length === 0) return [];
  const forest = canonicalThreadGroupForest(envThreads);
  const activeThreads = envThreads.filter(
    (thread) =>
      thread.archivedAt == null && thread.settledOverride !== "settled" && thread.deletedAt == null,
  );

  const exactName: Array<{
    readonly node: typeof forest extends ReadonlyMap<string, infer V> ? V : never;
    readonly rank: number;
  }> = [];
  for (const node of forest.values()) {
    const foldedName = foldSearchQuery(node.name);
    const breadcrumb = threadGroupBreadcrumb(node.group);
    const foldedBreadcrumb = foldSearchQuery(breadcrumb);
    let rank = -1;
    if (foldedName === query) rank = 0;
    else if (foldedName.startsWith(query)) rank = 1;
    else if (foldedName.includes(query)) rank = 2;
    else if (foldedBreadcrumb.includes(query)) rank = 3;
    if (rank >= 0) exactName.push({ node, rank });
  }

  return exactName
    .sort((left, right) => {
      if (left.rank !== right.rank) return left.rank - right.rank;
      if (left.node.depth !== right.node.depth) return left.node.depth - right.node.depth;
      return left.node.breadcrumb.localeCompare(right.node.breadcrumb);
    })
    .slice(0, COMPOSER_THREAD_GROUP_RESULT_LIMIT)
    .map(({ node }) => {
      const activeThreadCount = activeThreads.filter((thread) => {
        if (thread.group == null) return false;
        const canonical = forest.get(thread.group.id)?.group ?? thread.group;
        return threadGroupContainsId(canonical, node.id);
      }).length;
      const breadcrumb = threadGroupBreadcrumb(node.group);
      const countText =
        activeThreadCount === 1
          ? resolve(msg("1 active"))
          : resolve(msg`${{ count: activeThreadCount }} active`);
      const description =
        node.parents.length > 0
          ? `${breadcrumb} · ${countText}`
          : `${resolve(msg({ context: "noun, search result type" })`Group`)} · ${countText}`;
      return {
        id: `thread-group:${input.environmentId}:${node.id}`,
        type: "thread-group" as const,
        environmentId: input.environmentId,
        group: node.group,
        breadcrumb,
        activeThreadCount,
        label: node.name,
        description,
      };
    });
}
