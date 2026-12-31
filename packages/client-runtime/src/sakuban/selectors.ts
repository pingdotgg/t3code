import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ThreadSpecOrigin } from "@t3tools/contracts/sakuban";
import { compileContext, resolveStoredRef, type SpecWorkspace } from "@t3tools/shared/sakuban";
import * as DateTime from "effect/DateTime";

import { scopedProjectKey, scopeProjectRef } from "../environment/scoped.ts";
import type { EnvironmentProject, EnvironmentThreadShell } from "../state/models.ts";
import {
  buildProjectGroups,
  derivePhysicalProjectKey,
  type ProjectGroupingSettings,
} from "../state/projectGrouping.ts";
import { effectiveSnoozed } from "../state/threadSettled.ts";
import { resolveThreadListRowStatus, type ThreadListStatus } from "../state/threadStatus.ts";

export interface ProjectCheckoutChoice {
  readonly project: EnvironmentProject;
  readonly environmentLabel: string;
  readonly label: string;
}

export interface ResolvedProjectCheckouts {
  readonly active: EnvironmentProject | null;
  readonly candidates: ReadonlyArray<ProjectCheckoutChoice>;
  readonly displayName: string;
  readonly isAmbiguous: boolean;
}

export interface ResolveProjectCheckoutsInput {
  readonly projectKey: string;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly groupingSettings: ProjectGroupingSettings;
  readonly preferredEnvironmentId: EnvironmentId | null;
  readonly requestedEnvironmentId?: string | undefined;
  readonly requestedProjectId?: string | undefined;
  readonly environmentLabelById?: ReadonlyMap<EnvironmentId, string> | undefined;
}

export function resolveProjectCheckouts(
  input: ResolveProjectCheckoutsInput,
): ResolvedProjectCheckouts {
  const groups = buildProjectGroups({
    projects: input.projects,
    settings: input.groupingSettings,
    preferredEnvironmentId: input.preferredEnvironmentId,
  });

  const matchedGroup = groups.find((group) => group.key === input.projectKey);
  let matchedProjects: ReadonlyArray<EnvironmentProject>;

  if (matchedGroup) {
    matchedProjects = matchedGroup.members.map((member) => member.project);
  } else {
    const directMatch = input.projects.find(
      (project) =>
        scopedProjectKey(scopeProjectRef(project.environmentId, project.id)) === input.projectKey ||
        derivePhysicalProjectKey(project) === input.projectKey ||
        project.id === input.projectKey,
    );
    matchedProjects = directMatch ? [directMatch] : [];
  }

  const candidates: ProjectCheckoutChoice[] = matchedProjects.map((project) => {
    const environmentLabel =
      input.environmentLabelById?.get(project.environmentId) ?? project.environmentId;
    return {
      project,
      environmentLabel,
      label: `${environmentLabel} · ${project.title}`,
    };
  });

  let active: EnvironmentProject | null = null;
  if (input.requestedEnvironmentId !== undefined && input.requestedProjectId !== undefined) {
    active =
      matchedProjects.find(
        (project) =>
          project.environmentId === input.requestedEnvironmentId &&
          project.id === input.requestedProjectId,
      ) ?? null;
  } else if (input.requestedProjectId !== undefined) {
    active = matchedProjects.find((project) => project.id === input.requestedProjectId) ?? null;
  } else if (input.requestedEnvironmentId !== undefined) {
    active =
      matchedProjects.find((project) => project.environmentId === input.requestedEnvironmentId) ??
      null;
  }

  if (active === null) {
    active = matchedGroup?.representative ?? matchedProjects[0] ?? null;
  }

  const displayName = matchedGroup?.label ?? active?.title ?? input.projectKey;
  const isAmbiguous =
    candidates.length > 1 &&
    input.requestedEnvironmentId === undefined &&
    input.requestedProjectId === undefined;

  return {
    active,
    candidates,
    displayName,
    isAmbiguous,
  };
}

export type ThreadWithSpecOrigin = {
  readonly specOrigin?: ThreadSpecOrigin | undefined;
  readonly source?: { readonly specOrigin?: ThreadSpecOrigin | undefined } | undefined;
};

export function getThreadSpecOrigin(thread: ThreadWithSpecOrigin): ThreadSpecOrigin | undefined {
  return thread.specOrigin ?? thread.source?.specOrigin;
}

export function isSpecThreadDrifted(
  thread: ThreadWithSpecOrigin,
  workspace: SpecWorkspace | null,
): boolean {
  const origin = getThreadSpecOrigin(thread);
  if (!origin || workspace === null) return false;
  const compiled = compileContext(workspace, origin.sectionRef, origin.scope);
  return compiled?.revision !== origin.revision;
}

const STEERED_MESSAGE_GRACE_MS = 2_000;

export function isSpecThreadSteered(
  thread: ThreadWithSpecOrigin &
    Pick<EnvironmentThreadShell, "itemCount" | "latestUserAuthoredMessageAt" | "createdAt">,
): boolean {
  if (!getThreadSpecOrigin(thread)) return false;
  if (!thread.latestUserAuthoredMessageAt) return false;
  const authoredMs = Date.parse(thread.latestUserAuthoredMessageAt);
  const createdMs = Date.parse(thread.createdAt);
  if (!Number.isFinite(authoredMs) || !Number.isFinite(createdMs)) return false;
  return authoredMs > createdMs + STEERED_MESSAGE_GRACE_MS;
}

export function isThreadMessagesSteered(userMessageCount: number): boolean {
  return userMessageCount > 1;
}

const ATTENTION_STATUSES = new Set<ThreadListStatus>([
  "approval",
  "input",
  "action",
  "request",
  "failed",
  "limited",
]);

const WORKING_STATUSES = new Set<ThreadListStatus>([
  "preparing",
  "working",
  "waiting",
  "connecting",
  "reconnecting",
]);

function isThreadShellSettled(thread: EnvironmentThreadShell): boolean {
  if (thread.settledOverride === "settled") return true;
  if (thread.settledOverride === "active") return false;
  return thread.settledAt !== null;
}

function isThreadShellAttention(thread: EnvironmentThreadShell): boolean {
  const status = resolveThreadListRowStatus(thread);
  return ATTENTION_STATUSES.has(status) || thread.hasActionableProposedPlan;
}

function isThreadShellWorking(thread: EnvironmentThreadShell): boolean {
  return WORKING_STATUSES.has(resolveThreadListRowStatus(thread));
}

export interface SakubanSectionThreads {
  readonly all: ReadonlyArray<EnvironmentThreadShell>;
  readonly active: ReadonlyArray<EnvironmentThreadShell>;
  readonly needsAttention: ReadonlyArray<EnvironmentThreadShell>;
  readonly working: ReadonlyArray<EnvironmentThreadShell>;
  readonly settled: ReadonlyArray<EnvironmentThreadShell>;
  readonly driftedCount: number;
}

interface MutableSectionThreads {
  all: EnvironmentThreadShell[];
  active: EnvironmentThreadShell[];
  needsAttention: EnvironmentThreadShell[];
  working: EnvironmentThreadShell[];
  settled: EnvironmentThreadShell[];
  driftedCount: number;
}

export function indexThreadsBySection(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  workspace: SpecWorkspace | null,
): ReadonlyMap<string, SakubanSectionThreads> {
  const index = new Map<string, MutableSectionThreads>();

  for (const thread of threads) {
    if (thread.deletedAt !== null || thread.archivedAt !== null) continue;
    const origin = getThreadSpecOrigin(thread);
    if (!origin) continue;

    const sectionRef =
      (workspace && resolveStoredRef(workspace, origin.sectionRef)?.ref) ?? origin.sectionRef;
    let bucket = index.get(sectionRef);
    if (!bucket) {
      bucket = {
        all: [],
        active: [],
        needsAttention: [],
        working: [],
        settled: [],
        driftedCount: 0,
      };
      index.set(sectionRef, bucket);
    }

    bucket.all.push(thread);
    if (isThreadShellSettled(thread)) {
      bucket.settled.push(thread);
    } else {
      bucket.active.push(thread);
      if (isThreadShellAttention(thread)) {
        bucket.needsAttention.push(thread);
      } else if (isThreadShellWorking(thread)) {
        bucket.working.push(thread);
      }
    }
    if (isSpecThreadDrifted(thread, workspace)) {
      bucket.driftedCount += 1;
    }
  }

  return index;
}

export interface ChapterOverviewSummary {
  readonly key: string;
  readonly path: string;
  readonly title: string;
  readonly sectionCount: number;
  readonly doneCount: number;
  readonly inProgressCount: number;
  readonly readyCount: number;
  readonly activeThreadCount: number;
  readonly attentionCount: number;
  readonly firstSectionRef: string | null;
}

export interface ProjectOverviewModel {
  readonly needsAttention: ReadonlyArray<EnvironmentThreadShell>;
  readonly working: ReadonlyArray<EnvironmentThreadShell>;
  readonly recentUnlinked: ReadonlyArray<EnvironmentThreadShell>;
  readonly specChapters: ReadonlyArray<ChapterOverviewSummary>;
  readonly totalLinkedThreads: number;
  readonly totalActiveThreads: number;
}

const RECENT_UNLINKED_LIMIT = 10;

export function buildProjectOverviewModel(input: {
  readonly projectId: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly workspace: SpecWorkspace | null;
  readonly now?: string;
}): ProjectOverviewModel {
  const now = input.now ?? DateTime.formatIso(DateTime.nowUnsafe());
  const projectThreads = input.threads.filter(
    (thread) =>
      thread.environmentId === input.environmentId &&
      thread.projectId === input.projectId &&
      thread.deletedAt === null &&
      thread.archivedAt === null,
  );

  const needsAttention: EnvironmentThreadShell[] = [];
  const working: EnvironmentThreadShell[] = [];
  const unlinked: EnvironmentThreadShell[] = [];
  const chapterCounts = new Map<string, { active: number; attention: number }>();
  let totalLinkedThreads = 0;
  let totalActiveThreads = 0;

  for (const thread of projectThreads) {
    const settled = isThreadShellSettled(thread);
    if (!settled) {
      totalActiveThreads += 1;
    }

    const actionable = !settled && !effectiveSnoozed(thread, { now });
    const attention = actionable && isThreadShellAttention(thread);
    const origin = getThreadSpecOrigin(thread);
    if (origin) {
      totalLinkedThreads += 1;
    } else {
      unlinked.push(thread);
    }

    const section =
      !settled && origin && input.workspace
        ? resolveStoredRef(input.workspace, origin.sectionRef)
        : null;
    if (section) {
      const counts = chapterCounts.get(section.chapterKey) ?? { active: 0, attention: 0 };
      counts.active += 1;
      if (attention) counts.attention += 1;
      chapterCounts.set(section.chapterKey, counts);
    }

    if (attention) {
      needsAttention.push(thread);
    } else if (actionable && isThreadShellWorking(thread)) {
      working.push(thread);
    }
  }

  const recentUnlinked = [...unlinked]
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .slice(0, RECENT_UNLINKED_LIMIT);

  const specChapters: ChapterOverviewSummary[] = (input.workspace?.chapters ?? []).map(
    (chapter) => {
      let doneCount = 0;
      let inProgressCount = 0;
      let readyCount = 0;
      const counts = chapterCounts.get(chapter.key);

      for (const section of chapter.sections) {
        if (section.status === "done") doneCount += 1;
        else if (section.status === "in-progress") inProgressCount += 1;
        else if (section.status === "ready") readyCount += 1;
      }

      return {
        key: chapter.key,
        path: chapter.path,
        title: chapter.title,
        sectionCount: chapter.sections.length,
        doneCount,
        inProgressCount,
        readyCount,
        activeThreadCount: counts?.active ?? 0,
        attentionCount: counts?.attention ?? 0,
        firstSectionRef: chapter.sections[0]?.ref ?? null,
      };
    },
  );

  return {
    needsAttention,
    working,
    recentUnlinked,
    specChapters,
    totalLinkedThreads,
    totalActiveThreads,
  };
}
