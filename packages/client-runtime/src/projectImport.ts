import {
  type AgentSessionImportResult,
  type AgentSessionProjectCandidate,
  type AgentSessionScanResult,
  AgentSessionSource,
} from "@t3tools/contracts/agentSessions";
import { CommandId, type EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg } from "gt-i18n";

import { findProjectByPath, normalizeProjectPathForComparison } from "./state/projects.ts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "./state/runtime.ts";

export const IMPORT_SCAN_LIMIT_MESSAGE = msg(
  "Scan limit reached. Some projects or conversations may be missing.",
);

export const IMPORT_PERMISSION_MESSAGE = msg(
  "This connection cannot import projects or thread history.",
);

export const IMPORT_SOURCE_NAMES: Record<AgentSessionSource, string> = {
  claudeAgent: "Claude Code",
  codex: "Codex",
  pi: "Pi",
};

/** The agents whose history a scan reads: only those turned on. */
export function importSourceNames(
  providers:
    | ReadonlyArray<{ readonly enabled: boolean; readonly driver: string }>
    | null
    | undefined,
): ReadonlyArray<string> {
  return AgentSessionSource.literals
    .filter((source) =>
      providers?.some((provider) => provider.enabled && provider.driver === source),
    )
    .map((source) => IMPORT_SOURCE_NAMES[source]);
}

const RECENT_PROJECT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_SELECTION_MIN_THREADS = 3;

/** Treat candidates missing git as repositories for servers predating git scans. */
export function partitionOnboardingProjects<T extends AgentSessionProjectCandidate>(
  candidates: ReadonlyArray<T>,
  now: number,
) {
  const cutoff = now - RECENT_PROJECT_WINDOW_MS;

  return {
    available: candidates,
    recent: candidates.filter((candidate) => {
      if (candidate.git === null) return false;
      if (candidate.threadCount < DEFAULT_SELECTION_MIN_THREADS) return false;
      if (candidate.lastActiveAt === null) return false;
      const lastActiveAt = Date.parse(candidate.lastActiveAt);
      return lastActiveAt >= cutoff && lastActiveAt <= now;
    }),
  };
}

export interface OnboardingProjectGroup<T> {
  readonly key: string;
  readonly label: string;
  readonly repository: string | null;
  readonly candidates: ReadonlyArray<T>;
  readonly threadCount: number;
  readonly lastActiveAt: string | null;
}

function latestActivity(left: string | null, right: string | null): string | null {
  if (left === null) return right;
  if (right === null) return left;
  return left > right ? left : right;
}

export function groupOnboardingProjects<
  T extends Pick<
    AgentSessionProjectCandidate,
    "path" | "title" | "git" | "threadCount" | "lastActiveAt"
  >,
>(candidates: ReadonlyArray<T>) {
  const groups = new Map<string, OnboardingProjectGroup<T> & { candidates: Array<T> }>();
  const other: Array<T> = [];

  for (const candidate of candidates) {
    if (candidate.git === null) {
      other.push(candidate);
      continue;
    }
    const git = candidate.git ?? { remoteKey: null, repository: null };
    const key = git.remoteKey === null ? `path:${candidate.path}` : `remote:${git.remoteKey}`;
    const existing = groups.get(key);
    if (existing === undefined) {
      groups.set(key, {
        key,
        label: git.repository ?? candidate.title,
        repository: git.repository,
        candidates: [candidate],
        threadCount: candidate.threadCount,
        lastActiveAt: candidate.lastActiveAt,
      });
      continue;
    }
    existing.candidates.push(candidate);
    groups.set(key, {
      ...existing,
      threadCount: existing.threadCount + candidate.threadCount,
      lastActiveAt: latestActivity(existing.lastActiveAt, candidate.lastActiveAt),
    });
  }

  const repositories = [...groups.values()].sort((left, right) => {
    if (left.lastActiveAt === right.lastActiveAt) return left.label.localeCompare(right.label);
    if (left.lastActiveAt === null) return 1;
    if (right.lastActiveAt === null) return -1;
    return right.lastActiveAt.localeCompare(left.lastActiveAt);
  });

  return { repositories, other };
}

/** Use the server's project match before the client snapshot, which can lag behind the scan. */
export function resolveOnboardingProjectId(
  projects: ReadonlyArray<{
    readonly id: ProjectId;
    readonly environmentId: EnvironmentId;
    readonly workspaceRoot: string;
  }>,
  environmentId: EnvironmentId,
  candidate: Pick<AgentSessionProjectCandidate, "path" | "projectId">,
): ProjectId | null {
  if (candidate.projectId !== undefined) return candidate.projectId;
  const environmentProjects = projects.filter((project) => project.environmentId === environmentId);
  const currentRootMatch = findProjectByPath(environmentProjects, candidate.path);
  if (currentRootMatch !== undefined) return currentRootMatch.id;
  return null;
}

/**
 * Whether a candidate is not a project yet, by the same rules as `resolveOnboardingProjectId`.
 * It reads the project list once, so a long candidate list costs one pass, not one per candidate.
 */
export function isNewOnboardingProject(
  projects: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly workspaceRoot: string;
  }>,
) {
  const roots = new Set(
    projects.map(
      (project) =>
        `${project.environmentId}\u0000${normalizeProjectPathForComparison(project.workspaceRoot)}`,
    ),
  );
  return (
    environmentId: EnvironmentId,
    candidate: Pick<AgentSessionProjectCandidate, "path" | "projectId">,
  ) => {
    if (candidate.projectId !== undefined) return false;
    const path = normalizeProjectPathForComparison(candidate.path);
    return path.length === 0 || !roots.has(`${environmentId}\u0000${path}`);
  };
}

export function resolveOnboardingLandingProject<T>(
  selection: ReadonlyArray<string>,
  projectsWithImportedHistory: ReadonlyMap<string, T>,
  completedProjects: ReadonlyMap<string, T>,
): T | undefined {
  for (const path of selection) {
    const project = projectsWithImportedHistory.get(path);
    if (project !== undefined) return project;
  }
  for (const path of selection) {
    const project = completedProjects.get(path);
    if (project !== undefined) return project;
  }
  return undefined;
}

export function splitOnboardingProjectPath(path: string): {
  readonly name: string;
  readonly parent: string;
} {
  if (/^[A-Za-z]:[\\/]+$/.test(path) || /^[\\/]{2}[^\\/]+[\\/][^\\/]+[\\/]*$/.test(path)) {
    return { name: path, parent: "" };
  }
  const trimmed = path.replace(/[\\/]+$/, "");
  const separatorIndex = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (trimmed.length === 0) return { name: path, parent: "" };
  if (separatorIndex < 0) return { name: trimmed, parent: "" };
  return { name: trimmed.slice(separatorIndex + 1), parent: trimmed.slice(0, separatorIndex + 1) };
}

export function onboardingProjectKey(environmentId: EnvironmentId, path: string): string {
  return JSON.stringify([environmentId, path]);
}

/** A project's id and command id, kept across retries so a retry can't create it twice. */
export type ProjectImportAttempts = Map<
  string,
  { readonly projectId: ProjectId; readonly commandId: CommandId }
>;

export interface ProjectImportCandidate extends AgentSessionProjectCandidate {
  readonly environmentId: EnvironmentId;
  readonly key: string;
}

export interface ProjectImportCommands {
  readonly createProject: (input: {
    readonly environmentId: EnvironmentId;
    readonly input: {
      readonly projectId: ProjectId;
      readonly commandId: CommandId;
      readonly title: string;
      readonly workspaceRoot: string;
      readonly createWorkspaceRootIfMissing: false;
      readonly defaultModelSelection: null;
    };
  }) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly importThreads: (input: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly projectId: ProjectId; readonly expectedWorkspaceRoot: string };
  }) => Promise<AtomCommandResult<AgentSessionImportResult, unknown>>;
}

type ImportOutcome =
  /** `canContinue` said no. */
  | { readonly status: "stopped" }
  | { readonly status: "interrupted" }
  | { readonly status: "failed"; readonly error: unknown }
  | ({ readonly status: "imported"; readonly projectId: ProjectId } & AgentSessionImportResult);

/** Creates one project unless it exists, then imports its threads. */
export async function importProject(input: {
  readonly candidate: ProjectImportCandidate;
  readonly projects: Parameters<typeof resolveOnboardingProjectId>[0];
  readonly attempts: ProjectImportAttempts;
  readonly newProjectId: () => ProjectId;
  readonly commands: ProjectImportCommands;
  /** Asked before the threads: the run may be over, or the permission gone. */
  readonly canContinue: () => boolean;
}): Promise<ImportOutcome> {
  const { attempts, candidate, commands } = input;
  const { environmentId } = candidate;
  const fail = (
    result: Extract<AtomCommandResult<unknown, unknown>, { readonly _tag: "Failure" }>,
  ): ImportOutcome => {
    if (isAtomCommandInterrupted(result)) return { status: "interrupted" };
    attempts.delete(candidate.key);
    return { status: "failed", error: squashAtomCommandFailure(result) };
  };
  let projectId = resolveOnboardingProjectId(input.projects, environmentId, candidate);
  if (projectId === null) {
    let attempt = attempts.get(candidate.key);
    if (attempt === undefined) {
      const nextProjectId = input.newProjectId();
      attempt = {
        projectId: nextProjectId,
        commandId: CommandId.make(`onboarding:project:create:${nextProjectId}`),
      };
      attempts.set(candidate.key, attempt);
    }
    projectId = attempt.projectId;
    const created = await commands.createProject({
      environmentId,
      input: {
        projectId,
        commandId: attempt.commandId,
        title: candidate.title,
        workspaceRoot: candidate.path,
        createWorkspaceRootIfMissing: false,
        defaultModelSelection: null,
      },
    });
    if (!input.canContinue()) return { status: "stopped" };
    if (created._tag === "Failure") return fail(created);
  }
  const imported = await commands.importThreads({
    environmentId,
    input: { projectId, expectedWorkspaceRoot: candidate.path },
  });
  if (imported._tag === "Failure") return fail(imported);
  return { status: "imported", projectId, ...imported.value };
}

export interface ProjectImportRun {
  /** The picked candidates, or null while the suggested ones are picked. */
  readonly picked: ReadonlySet<string> | null;
  readonly running: { readonly done: number; readonly total: number } | null;
  /** What the last run did, or null before one. */
  readonly result: {
    readonly threads: number;
    readonly skippedThreads: number;
    /** Why a project was not imported, by candidate key. */
    readonly failures: ReadonlyMap<string, string>;
  } | null;
}

/** An environment's import, kept while the app runs so leaving the page doesn't cut it off. */
export const projectImportRunAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make<ProjectImportRun>({ picked: null, running: null, result: null }).pipe(
    Atom.keepAlive,
    Atom.withLabel(`project-import-run:${environmentId}`),
  ),
);

const attemptsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((): ProjectImportAttempts => new Map()).pipe(
    Atom.keepAlive,
    Atom.withLabel(`project-import-attempts:${environmentId}`),
  ),
);

/** Imports the picked projects of one environment. Those that fail stay picked for a retry. */
export async function runProjectImport(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly environmentId: EnvironmentId;
  readonly selection: ReadonlyArray<ProjectImportCandidate>;
  readonly readProjects: () => Parameters<typeof resolveOnboardingProjectId>[0];
  readonly newProjectId: () => ProjectId;
  readonly commands: ProjectImportCommands;
  readonly hasAccess: () => boolean;
  /** `null` stands for a dropped connection. */
  readonly errorText: (error: unknown) => string;
  readonly refreshScan: () => void;
}): Promise<void> {
  const { registry, selection } = input;
  const runAtom = projectImportRunAtom(input.environmentId);
  if (registry.get(runAtom).running !== null || selection.length === 0) return;
  const update = (patch: Partial<ProjectImportRun>) =>
    registry.set(runAtom, { ...registry.get(runAtom), ...patch });
  const failures = new Map<string, string>();
  const unfinished = new Set<string>();
  let threads = 0;
  let skippedThreads = 0;
  for (const [index, candidate] of selection.entries()) {
    update({ running: { done: index, total: selection.length }, result: null });
    if (!input.hasAccess()) {
      for (const { key } of selection.slice(index)) unfinished.add(key);
      break;
    }
    const outcome = await importProject({
      candidate,
      projects: input.readProjects(),
      attempts: registry.get(attemptsAtom(input.environmentId)),
      newProjectId: input.newProjectId,
      commands: input.commands,
      canContinue: input.hasAccess,
    });
    if (outcome.status === "imported") {
      threads += outcome.importedCount;
      skippedThreads += outcome.skippedCount;
      if (outcome.skippedCount > 0) unfinished.add(candidate.key);
      continue;
    }
    unfinished.add(candidate.key);
    if (outcome.status !== "stopped") {
      failures.set(
        candidate.key,
        input.errorText(outcome.status === "failed" ? outcome.error : null),
      );
    }
  }
  if (failures.size > 0) input.refreshScan();
  update({ picked: unfinished, running: null, result: { threads, skippedThreads, failures } });
}

export interface ProjectImportRow {
  readonly candidate: ProjectImportCandidate;
  readonly label: string;
  readonly isNew: boolean;
  readonly picked: boolean;
}

/** What an environment's scan offers to import, newest repositories first, then plain folders. */
export function projectImportRows(input: {
  readonly environmentId: EnvironmentId;
  readonly scan: AgentSessionScanResult;
  readonly projects: Parameters<typeof isNewOnboardingProject>[0];
  readonly picked: ReadonlySet<string> | null;
}): {
  readonly repositories: ReadonlyArray<ProjectImportRow>;
  readonly folders: ReadonlyArray<ProjectImportRow>;
} {
  const isNew = isNewOnboardingProject(input.projects);
  const candidates = input.scan.candidates.map((candidate) => ({
    ...candidate,
    environmentId: input.environmentId,
    key: onboardingProjectKey(input.environmentId, candidate.path),
  }));
  // Projects already in T3 Code are listed, but their history is only imported when picked.
  const picked =
    input.picked ??
    new Set(
      partitionOnboardingProjects(candidates, Date.parse(input.scan.scannedAt))
        .recent.filter((candidate) => isNew(input.environmentId, candidate))
        .map((candidate) => candidate.key),
    );
  const row = (candidate: ProjectImportCandidate, label: string): ProjectImportRow => ({
    candidate,
    label,
    isNew: isNew(input.environmentId, candidate),
    picked: picked.has(candidate.key),
  });
  const { repositories, other } = groupOnboardingProjects(candidates);
  return {
    // Several folders of one repository tell themselves apart by folder name.
    repositories: repositories.flatMap((group) =>
      group.candidates.map((candidate) =>
        row(
          candidate,
          group.candidates.length === 1
            ? group.label
            : splitOnboardingProjectPath(candidate.path).name,
        ),
      ),
    ),
    folders: other.map((candidate) =>
      row(candidate, splitOnboardingProjectPath(candidate.path).name),
    ),
  };
}
