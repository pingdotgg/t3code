import { mSource, msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";
import type { CheckpointScopeId, RunId } from "@t3tools/contracts/baseSchemas";
import type { ThreadTurnRepositoryDiff } from "@t3tools/contracts/checkpointDiff";
import type { VcsStatusResult } from "@t3tools/contracts/git";
import {
  repositoryRewindCheckpoint,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2CheckpointFileTotals,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import {
  TASK_FOLDER_DEFAULT_REPOSITORIES_MAX,
  type TaskFolder,
  type WorkspaceFolder,
} from "@t3tools/contracts/workspaceFolders";
import { quoteGitPatchPath, unquoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import { fileBasename, isAbsolutePath } from "@t3tools/shared/path";

type ChangedFiles = OrchestrationV2Checkpoint["files"];

/** One tracked Git repository a thread reaches. */
export interface ThreadRepositoryScope {
  readonly scopeId: CheckpointScopeId;
  /** Display name. */
  readonly name: string;
  /** Stable identity; matches `ThreadTurnDiff.repositories[].repositoryPath`. */
  readonly repositoryPath: string;
  /** The repository folder on the environment's disk; file paths resolve against it. */
  readonly cwd: string;
  /**
   * The repository folder from the thread's folder, `/`-separated; starts with `../` outside it.
   * Absent when the two folders share no root.
   */
  readonly relativePath?: string;
}

/** What one turn changed in one repository. `files` paths are relative to the repository. */
export interface TurnRepositoryChanges extends ThreadRepositoryScope {
  /** May be a prefix of the changed files when `filesTotal` is set. */
  readonly files: ChangedFiles;
  readonly filesTotal?: OrchestrationV2CheckpointFileTotals;
  /** The turn changed this repository, but nothing was recorded before it to compare with. */
  readonly baselineMissing: boolean;
}

interface ChangedFileList {
  readonly files: ChangedFiles;
  readonly filesTotal?: OrchestrationV2CheckpointFileTotals | undefined;
}

/** A turn's own files plus its repositories; `ThreadCheckpointSummary` has this shape. */
export interface TurnChangesSource extends ChangedFileList {
  readonly repositories?: ReadonlyArray<TurnRepositoryChanges> | undefined;
}

export interface TurnChanges {
  /** Files changed in the thread's own folder, relative to it. */
  readonly rootFiles: ChangedFiles;
  readonly repositories: ReadonlyArray<TurnRepositoryChanges>;
  /** Across the thread's folder and every repository. */
  readonly totals: OrchestrationV2CheckpointFileTotals;
}

/** One patch of a turn diff. Its file paths are relative to `relativePath`. */
export interface TurnDiffSection {
  readonly key: string;
  readonly name: string;
  /** Null for the thread's own folder. */
  readonly repositoryPath: string | null;
  /** Empty for the thread's own folder. */
  readonly relativePath: string;
  readonly diff: string;
}

const ROOT_SECTION_KEY = ".";
const NO_REPOSITORY_CHANGES: ReadonlyArray<TurnRepositoryChanges> = Object.freeze([]);
const NO_TURN_REPOSITORY_CHANGES: ReadonlyMap<
  RunId,
  ReadonlyArray<TurnRepositoryChanges>
> = new Map();

export function isRepositoryCheckpointScope(
  scope: Pick<OrchestrationV2CheckpointScope, "repositoryPath">,
): boolean {
  return typeof scope.repositoryPath === "string";
}

/** Scopes whose checkpoints belong to a repository, never to the thread's own timeline. */
export function repositoryCheckpointScopeIds(
  scopes: ReadonlyArray<Pick<OrchestrationV2CheckpointScope, "id" | "repositoryPath">>,
): ReadonlySet<CheckpointScopeId> {
  return new Set(scopes.flatMap((scope) => (isRepositoryCheckpointScope(scope) ? [scope.id] : [])));
}

/**
 * What a rewind to `checkpoint`, the thread's own rewind target, can restore on disk: every file,
 * only the repositories of a task folder whose project folder has no snapshot, or nothing.
 * The server refuses a file rewind this does not offer.
 */
export function rewindFileRestore(input: {
  readonly projection: Pick<OrchestrationV2ThreadProjection, "checkpoints" | "checkpointScopes">;
  readonly checkpoint:
    | Pick<OrchestrationV2Checkpoint, "status" | "appRunOrdinal" | "conversationOnly">
    | undefined;
  readonly taskFolder: Pick<TaskFolder, "projectIsWorktree"> | null | undefined;
}): "files" | "repositories" | null {
  const { checkpoint, projection } = input;
  if (checkpoint === undefined || checkpoint.conversationOnly) return null;
  if (checkpoint.status === "ready") return "files";
  if (checkpoint.status !== "missing" || input.taskFolder?.projectIsWorktree !== false) return null;
  const targetOrdinal = checkpoint.appRunOrdinal ?? 0;
  return projection.checkpointScopes.some(
    (scope) =>
      isRepositoryCheckpointScope(scope) &&
      repositoryRewindCheckpoint(
        projection.checkpoints.filter((candidate) => candidate.scopeId === scope.id),
        targetOrdinal,
      ) !== null,
  )
    ? "repositories"
    : null;
}

function pathSegments(path: string): { root: string; segments: string[] } | undefined {
  // A backslash is a separator on Windows but an ordinary filename character on POSIX.
  if (path.startsWith("/")) return { root: "/", segments: path.split("/").filter(Boolean) };
  const segments = path.replaceAll("\\", "/").split("/").filter(Boolean);
  if (path.startsWith("\\")) return { root: "\\", segments };
  const drive = segments[0];
  if (drive === undefined || !/^[a-zA-Z]:$/.test(drive)) return undefined;
  return { root: drive.toLowerCase(), segments: segments.slice(1) };
}

function relativeFolderPath(from: string, to: string): string | undefined {
  const source = pathSegments(from);
  const target = pathSegments(to);
  if (source === undefined || target === undefined || source.root !== target.root) {
    return undefined;
  }
  const same = (left: string, right: string) =>
    source.root === "/" ? left === right : left.toLowerCase() === right.toLowerCase();
  let shared = 0;
  while (
    shared < source.segments.length &&
    shared < target.segments.length &&
    same(source.segments[shared]!, target.segments[shared]!)
  ) {
    shared += 1;
  }
  return [...source.segments.slice(shared).map(() => ".."), ...target.segments.slice(shared)].join(
    "/",
  );
}

/** Whether a `/`-separated path from `folder` stays inside it; `folder` decides POSIX or Windows. */
export function isRelativePathInsideFolder(relativePath: string, folder?: string): boolean {
  return (
    relativePath !== ".." &&
    !relativePath.startsWith("../") &&
    !(folder?.startsWith("/") ? relativePath.startsWith("/") : isAbsolutePath(relativePath))
  );
}

function repositoryScope(
  scope: OrchestrationV2CheckpointScope,
  repositoryPath: string,
  threadCwd: string | undefined,
): ThreadRepositoryScope {
  const relativePath =
    threadCwd === undefined ? undefined : relativeFolderPath(threadCwd, scope.cwd);
  return {
    scopeId: scope.id,
    name: scope.label ?? fileBasename(scope.cwd),
    repositoryPath,
    cwd: scope.cwd,
    ...(relativePath === undefined ? {} : { relativePath }),
  };
}

function byNameThenPath(left: ThreadRepositoryScope, right: ThreadRepositoryScope): number {
  return (
    left.name.localeCompare(right.name) || left.repositoryPath.localeCompare(right.repositoryPath)
  );
}

/** The repositories a thread reaches, by name and then path. */
export function threadRepositoryScopes(
  projection: Pick<OrchestrationV2ThreadProjection, "checkpointScopes">,
): ReadonlyArray<ThreadRepositoryScope> {
  const scopes = projection.checkpointScopes;
  return scopes
    .flatMap((scope) =>
      scope.repositoryPath === undefined
        ? []
        : [
            repositoryScope(
              scope,
              scope.repositoryPath,
              scopes.find((candidate) => candidate.id === scope.parentScopeId)?.cwd,
            ),
          ],
    )
    .sort(byNameThenPath);
}

// Rows compare a turn's repositories by identity, so an unchanged turn keeps the same objects
// while later turns append checkpoints.
const changesByCheckpoint = new WeakMap<
  OrchestrationV2Checkpoint,
  {
    readonly scope: OrchestrationV2CheckpointScope;
    readonly threadCwd: string | undefined;
    readonly changes: TurnRepositoryChanges;
  }
>();
const turnChangesByFirst = new WeakMap<
  TurnRepositoryChanges,
  ReadonlyArray<TurnRepositoryChanges>
>();

/**
 * Per run, the repositories it changed, by name and then path. A run that changed none has no
 * entry. Unchanged runs keep their array across calls.
 */
export function deriveTurnRepositoryChanges(
  projection: Pick<OrchestrationV2ThreadProjection, "checkpoints" | "checkpointScopes">,
): ReadonlyMap<RunId, ReadonlyArray<TurnRepositoryChanges>> {
  const scopes = projection.checkpointScopes;
  if (!scopes.some(isRepositoryCheckpointScope)) return NO_TURN_REPOSITORY_CHANGES;
  const scopeById = new Map(scopes.map((scope) => [scope.id, scope]));
  const withoutBaseline = new Set<string>();
  for (const checkpoint of projection.checkpoints) {
    if (checkpoint.status === "missing") {
      withoutBaseline.add(`${checkpoint.scopeId}\u0000${checkpoint.ordinalWithinScope + 1}`);
    }
  }
  const byRun = new Map<RunId, TurnRepositoryChanges[]>();
  for (const checkpoint of projection.checkpoints) {
    if (checkpoint.runId === null || checkpoint.status !== "ready") continue;
    const scope = scopeById.get(checkpoint.scopeId);
    if (scope?.repositoryPath === undefined) continue;
    const baselineMissing =
      checkpoint.files.length === 0 &&
      withoutBaseline.has(`${checkpoint.scopeId}\u0000${checkpoint.ordinalWithinScope}`);
    if (checkpoint.files.length === 0 && !baselineMissing) continue;
    const threadCwd =
      scope.parentScopeId === null ? undefined : scopeById.get(scope.parentScopeId)?.cwd;
    const cached = changesByCheckpoint.get(checkpoint);
    let changes = cached?.changes;
    if (
      cached === undefined ||
      changes === undefined ||
      cached.scope !== scope ||
      cached.threadCwd !== threadCwd ||
      changes.baselineMissing !== baselineMissing
    ) {
      changes = {
        ...repositoryScope(scope, scope.repositoryPath, threadCwd),
        files: checkpoint.files,
        ...(checkpoint.filesTotal === undefined ? {} : { filesTotal: checkpoint.filesTotal }),
        baselineMissing,
      };
      changesByCheckpoint.set(checkpoint, { scope, threadCwd, changes });
    }
    const forRun = byRun.get(checkpoint.runId);
    if (forRun === undefined) byRun.set(checkpoint.runId, [changes]);
    else forRun.push(changes);
  }
  const stable = new Map<RunId, ReadonlyArray<TurnRepositoryChanges>>();
  for (const [runId, repositories] of byRun) {
    repositories.sort(byNameThenPath);
    const first = repositories[0]!;
    const previous = turnChangesByFirst.get(first);
    if (
      previous !== undefined &&
      previous.length === repositories.length &&
      previous.every((entry, index) => entry === repositories[index])
    ) {
      stable.set(runId, previous);
    } else {
      turnChangesByFirst.set(first, repositories);
      stable.set(runId, repositories);
    }
  }
  return stable;
}

/** Totals for a file list that may be a prefix of what changed. */
function changedFileTotals(list: ChangedFileList): OrchestrationV2CheckpointFileTotals {
  if (list.filesTotal !== undefined) return list.filesTotal;
  let additions = 0;
  let deletions = 0;
  for (const file of list.files) {
    additions += file.additions;
    deletions += file.deletions;
  }
  return { count: list.files.length, additions, deletions };
}

/** A turn's changed files: the thread folder's own, then each repository's, with totals. */
export function turnChanges(turn: TurnChangesSource): TurnChanges {
  const repositories = turn.repositories ?? NO_REPOSITORY_CHANGES;
  const totals = { ...changedFileTotals(turn) };
  for (const repository of repositories) {
    const repositoryTotals = changedFileTotals(repository);
    totals.count += repositoryTotals.count;
    totals.additions += repositoryTotals.additions;
    totals.deletions += repositoryTotals.deletions;
  }
  return { rootFiles: turn.files, repositories, totals };
}

/**
 * Whether a turn has changes to show. The thread folder's own checkpoint need not be ready: a
 * plain folder holding repositories never has one, and its turns still change those repositories.
 */
export function turnHasChanges(turn: TurnChangesSource): boolean {
  return turn.files.length > 0 || (turn.repositories?.length ?? 0) > 0;
}

/** A repository file's path from the thread's folder, as the turn diff sections name it. */
export function repositoryFilePath(relativePath: string, filePath: string): string {
  return relativePath === "" || relativePath === "." ? filePath : `${relativePath}/${filePath}`;
}

/**
 * The patches of a turn diff, the thread folder's own first. Empty patches are left out, so a
 * diff without repositories gives its one patch or nothing.
 */
export function turnDiffSections(
  diff: {
    readonly diff: string;
    readonly repositories?: ReadonlyArray<ThreadTurnRepositoryDiff> | undefined;
  },
  rootName: string,
): ReadonlyArray<TurnDiffSection> {
  const root: ReadonlyArray<TurnDiffSection> =
    diff.diff.trim() === ""
      ? []
      : [
          {
            key: ROOT_SECTION_KEY,
            name: rootName,
            repositoryPath: null,
            relativePath: "",
            diff: diff.diff,
          },
        ];
  return [
    ...root,
    ...(diff.repositories ?? []).flatMap((repository) =>
      repository.diff.trim() === ""
        ? []
        : [
            {
              key: repository.repositoryPath,
              name: repository.name,
              repositoryPath: repository.repositoryPath,
              relativePath: repository.relativePath,
              diff: repository.diff,
            },
          ],
    ),
  ];
}

/**
 * The repository section a thread-relative path belongs to, and the path inside that repository.
 * Null for a file of the thread's own folder.
 */
export function repositorySectionForPath(
  sections: ReadonlyArray<TurnDiffSection>,
  filePath: string,
): { readonly section: TurnDiffSection; readonly path: string } | null {
  let match: { readonly section: TurnDiffSection; readonly path: string } | null = null;
  for (const section of sections) {
    if (section.repositoryPath === null || section.relativePath === "") continue;
    const prefix = `${section.relativePath}/`;
    if (!filePath.startsWith(prefix)) continue;
    if (match === null || section.relativePath.length > match.section.relativePath.length) {
      match = { section, path: filePath.slice(prefix.length) };
    }
  }
  return match;
}

/** How many repository sections a thread shows before the rest fold behind "Show N more". */
export const THREAD_REPOSITORY_SECTIONS_VISIBLE = 4;

/** A tracked repository the user asked to see in a thread, besides those the thread changed. */
export interface PinnedThreadRepository {
  /** The tracked folder's path; matches `ThreadRepositoryScope.repositoryPath`. */
  readonly repositoryPath: string;
  readonly name: string;
}

/** One repository a thread shows Git state and actions for. */
export interface ThreadRepositorySection {
  /** Stable across renders and reorders; the repository's path. */
  readonly key: string;
  readonly name: string;
  /** The folder Git commands run in. */
  readonly cwd: string;
  /**
   * Pinned sections can be removed; changed ones stay for as long as the thread has them. A
   * `worktree` section is the thread's own worktree of that repository.
   */
  readonly origin: "pinned" | "changed" | "worktree";
}

export interface ThreadRepositorySections {
  readonly visible: ReadonlyArray<ThreadRepositorySection>;
  /** Folded away until the user asks for them. Clients render and subscribe for none of these. */
  readonly hidden: ReadonlyArray<ThreadRepositorySection>;
}

const NO_SECTIONS: ThreadRepositorySections = Object.freeze({
  visible: Object.freeze([]),
  hidden: Object.freeze([]),
});

/**
 * The repositories a thread changed, most recently changed first. A repository no turn has a
 * checkpoint for yet sorts last, by name.
 */
export function threadChangedRepositories(
  projection: Pick<OrchestrationV2ThreadProjection, "checkpoints" | "checkpointScopes">,
): ReadonlyArray<ThreadRepositoryScope> {
  const scopes = threadRepositoryScopes(projection);
  if (scopes.length < 2) return scopes;
  const lastChange = new Map<CheckpointScopeId, number>();
  // A repository scope's ordinal is the run's; a loaded snapshot is not in capture order.
  for (const checkpoint of projection.checkpoints) {
    if (checkpoint.runId === null) continue;
    const latest = lastChange.get(checkpoint.scopeId) ?? -1;
    if (checkpoint.ordinalWithinScope > latest) {
      lastChange.set(checkpoint.scopeId, checkpoint.ordinalWithinScope);
    }
  }
  // `scopes` is by name already, and the sort is stable.
  return [...scopes].sort(
    (left, right) => (lastChange.get(right.scopeId) ?? -1) - (lastChange.get(left.scopeId) ?? -1),
  );
}

/** A repository whose uncommitted and branch changes a thread can show. */
export type ThreadGitRepository = Pick<ThreadRepositoryScope, "repositoryPath" | "name" | "cwd">;

// Checkpoints keep their original cwd for turn diffs. Only nested checkouts in the
// current worktree may supply additional live Git controls after a handoff.
function insideWorktree(root: string | null, cwd: string): boolean {
  if (root === null) return false;
  const relative = relativeFolderPath(root, cwd);
  return relative !== undefined && relative !== "" && isRelativePathInsideFolder(relative, root);
}

/**
 * Every repository a thread can read Git changes of: the ones it changed first, then the rest of
 * its task folder's worktrees, or of the project's tracked repositories when it runs in place.
 */
export function threadGitRepositories(input: {
  readonly changed: ReadonlyArray<ThreadGitRepository>;
  readonly taskFolder: Pick<TaskFolder, "repositories"> | null;
  /** The project's folders, for a thread in the project folder itself; null otherwise. */
  readonly folders: ReadonlyArray<Pick<WorkspaceFolder, "path" | "name" | "state">> | null;
  readonly threadCwd: string | null;
  readonly isWorktree?: boolean | undefined;
}): ReadonlyArray<ThreadGitRepository> {
  const reached: ReadonlyArray<ThreadGitRepository> =
    input.taskFolder !== null
      ? input.taskFolder.repositories.map((repository) => ({
          repositoryPath: repository.repositoryPath,
          name: repository.name,
          cwd: repository.worktreePath,
        }))
      : (input.isWorktree ? [] : (input.folders ?? [])).flatMap((folder) =>
          folder.state === "git" && folder.path !== input.threadCwd
            ? [{ repositoryPath: folder.path, name: folder.name, cwd: folder.path }]
            : [],
        );
  // A checkpoint scope keeps the folder it was captured in, which a moved thread has left.
  const reachedByPath = new Map(
    reached.map((repository) => [repository.repositoryPath, repository]),
  );
  const changed =
    input.taskFolder !== null || input.isWorktree
      ? input.changed.filter(
          (repository) =>
            reachedByPath.has(repository.repositoryPath) ||
            insideWorktree(input.threadCwd, repository.cwd),
        )
      : input.changed;
  if (reached.length === 0) return changed;
  const listed = new Set(changed.map((repository) => repository.repositoryPath));
  return [
    ...changed.map((repository) => reachedByPath.get(repository.repositoryPath) ?? repository),
    ...reached.filter((repository) => !listed.has(repository.repositoryPath)),
  ];
}

/** Git previews use the selected checkout, while turn diffs always belong to the thread. */
export function resolveThreadGitCheckout(input: {
  readonly projection: Pick<
    OrchestrationV2ThreadProjection,
    "checkpoints" | "checkpointScopes"
  > | null;
  readonly taskFolder: TaskFolder | null;
  readonly folders: ReadonlyArray<WorkspaceFolder> | null;
  readonly threadCwd: string | null;
  readonly isWorktree?: boolean | undefined;
  readonly threadFolderIsRepo: boolean;
  readonly repositoryPath: string | null;
  readonly isPending: boolean;
  readonly discoveryError: string | null;
}) {
  const gitRepositories = threadGitRepositories({
    changed: input.projection ? threadChangedRepositories(input.projection) : [],
    taskFolder: input.taskFolder,
    folders: input.folders,
    threadCwd: input.threadCwd,
    isWorktree: input.isWorktree,
  });
  const threadFolderIsRepo =
    input.threadFolderIsRepo && input.taskFolder?.projectIsWorktree !== false;
  const saved = gitRepositories.find(
    (repository) => repository.repositoryPath === input.repositoryPath,
  );
  // A checkpoint can still name the checkout a moved thread left. Wait for the current listing.
  const needsListing = input.repositoryPath !== null || !threadFolderIsRepo;
  const gitRepositoryResolving = input.isPending && needsListing;
  const gitRepositoryError = needsListing ? input.discoveryError : null;
  const gitRepository = saved ?? (threadFolderIsRepo ? null : (gitRepositories[0] ?? null));
  const gitCwd =
    gitRepositoryResolving || gitRepositoryError !== null
      ? null
      : (gitRepository?.cwd ?? (threadFolderIsRepo ? input.threadCwd : null));
  return {
    gitRepositories,
    threadFolderIsRepo,
    gitRepository,
    gitCwd,
    gitRepositoryResolving,
    gitRepositoryError,
  };
}

/** The thread folder is a Git choice only when it has its own checkout. */
export function reviewRepositoryChoices(
  checkout: ReturnType<typeof resolveThreadGitCheckout>,
  rootName: string,
) {
  const choices = checkout.gitRepositories.map(({ repositoryPath, name }) => ({
    repositoryPath,
    name,
    selected: checkout.gitRepository?.repositoryPath === repositoryPath,
  }));
  return checkout.threadFolderIsRepo && choices.length > 0
    ? [
        { repositoryPath: null, name: rootName, selected: checkout.gitRepository === null },
        ...choices,
      ]
    : choices;
}

/** Keep viewed files and pending comments on identically named files in different checkouts apart. */
export function reviewSectionForRepository<
  T extends { readonly kind: string; readonly id: string; readonly title: string },
>(section: T, repository: ThreadGitRepository | null): T {
  return repository === null || section.kind === "turn"
    ? section
    : {
        ...section,
        id: JSON.stringify([section.id, repository.cwd]),
        // The agent receives the title and checkout-relative file path, but not the section ID.
        title: `${section.title} · ${repository.cwd}`,
      };
}

/**
 * A task folder's repositories, each bound to its worktree: changed ones first, then the rest.
 * A changed repository inside one of those worktrees, such as a submodule, follows them.
 */
function taskFolderSections(
  taskFolder: Pick<TaskFolder, "repositories" | "root">,
  changed: ReadonlyArray<ThreadRepositoryScope>,
): ThreadRepositorySection[] {
  const byPath = new Map(
    taskFolder.repositories.map((repository) => [repository.repositoryPath, repository]),
  );
  const ordered = new Set<string>();
  for (const scope of changed) {
    if (byPath.has(scope.repositoryPath)) ordered.add(scope.repositoryPath);
  }
  for (const repository of taskFolder.repositories) ordered.add(repository.repositoryPath);
  const worktrees = [...ordered].map((repositoryPath) => {
    const repository = byPath.get(repositoryPath)!;
    return {
      key: repositoryPath,
      name: repository.name,
      cwd: repository.worktreePath,
      origin: "worktree" as const,
    };
  });
  const inside = changed.flatMap((scope) => {
    return byPath.has(scope.repositoryPath) || !insideWorktree(taskFolder.root, scope.cwd)
      ? []
      : [
          {
            key: scope.repositoryPath,
            name: scope.name,
            cwd: scope.cwd,
            origin: "changed" as const,
          },
        ];
  });
  return [...worktrees, ...inside];
}

/**
 * The repository sections of a thread: pinned ones in the order they were pinned, then the ones
 * the thread changed. `threadCwd` is the thread's own folder, which has its own Git controls.
 *
 * A thread with a `taskFolder` lists that folder's repositories instead, changed or not, and
 * never a pin or a changed repository outside it: those would be someone else's checkout.
 */
export function threadRepositorySections(input: {
  readonly changed: ReadonlyArray<ThreadRepositoryScope>;
  readonly pinned: ReadonlyArray<PinnedThreadRepository>;
  readonly threadCwd: string | null;
  readonly isWorktree?: boolean | undefined;
  readonly showAll: boolean;
  readonly taskFolder?: Pick<TaskFolder, "repositories" | "root"> | null | undefined;
  /**
   * False for a thread that reaches no tracked repository: a project that tracks none, or a
   * single worktree. It lists what it changed, such as a submodule, and no pin.
   */
  readonly reachesTracked?: boolean | undefined;
}): ThreadRepositorySections {
  const sections: ThreadRepositorySection[] = [];
  if (input.taskFolder != null) {
    sections.push(...taskFolderSections(input.taskFolder, input.changed));
  } else {
    const seen = new Set<string>(input.threadCwd === null ? [] : [input.threadCwd]);
    const add = (section: ThreadRepositorySection) => {
      if (seen.has(section.key)) return;
      seen.add(section.key);
      sections.push(section);
    };
    for (const pin of input.isWorktree || input.reachesTracked === false ? [] : input.pinned) {
      add({ key: pin.repositoryPath, name: pin.name, cwd: pin.repositoryPath, origin: "pinned" });
    }
    for (const scope of input.changed) {
      if (input.isWorktree && !insideWorktree(input.threadCwd, scope.cwd)) continue;
      add({ key: scope.repositoryPath, name: scope.name, cwd: scope.cwd, origin: "changed" });
    }
  }
  if (sections.length === 0) return NO_SECTIONS;
  if (input.showAll || sections.length <= THREAD_REPOSITORY_SECTIONS_VISIBLE) {
    return { visible: sections, hidden: NO_SECTIONS.hidden };
  }
  return {
    visible: sections.slice(0, THREAD_REPOSITORY_SECTIONS_VISIBLE),
    hidden: sections.slice(THREAD_REPOSITORY_SECTIONS_VISIBLE),
  };
}

/** Adds a pin at the end; pinning a repository twice keeps its place. */
export function pinThreadRepository(
  pinned: ReadonlyArray<PinnedThreadRepository>,
  repository: PinnedThreadRepository,
): ReadonlyArray<PinnedThreadRepository> {
  return pinned.some((entry) => entry.repositoryPath === repository.repositoryPath)
    ? pinned
    : [...pinned, repository];
}

export function unpinThreadRepository(
  pinned: ReadonlyArray<PinnedThreadRepository>,
  repositoryPath: string,
): ReadonlyArray<PinnedThreadRepository> {
  const next = pinned.filter((entry) => entry.repositoryPath !== repositoryPath);
  return next.length === pinned.length ? pinned : next;
}

/** The tracked Git repositories a thread can still add: not its own folder, not shown yet. */
export function pinnableThreadRepositories(input: {
  readonly folders: ReadonlyArray<Pick<WorkspaceFolder, "path" | "name" | "state">>;
  readonly sections: ThreadRepositorySections;
  readonly threadCwd: string | null;
}): ReadonlyArray<PinnedThreadRepository> {
  const shown = new Set(
    [...input.sections.visible, ...input.sections.hidden].map((section) => section.key),
  );
  return input.folders.flatMap((folder) =>
    folder.state !== "git" || folder.path === input.threadCwd || shown.has(folder.path)
      ? []
      : [{ repositoryPath: folder.path, name: folder.name }],
  );
}

/** The tracked Git repositories a task folder has no worktree for yet. */
export function addableTaskFolderRepositories(input: {
  readonly folders: ReadonlyArray<Pick<WorkspaceFolder, "path" | "name" | "state">>;
  readonly taskFolder: Pick<TaskFolder, "projectRoot" | "repositories">;
}): ReadonlyArray<PinnedThreadRepository> {
  const present = new Set(
    input.taskFolder.repositories.map((repository) => repository.repositoryPath),
  );
  return input.folders.flatMap((folder) =>
    folder.state !== "git" ||
    folder.path === input.taskFolder.projectRoot ||
    present.has(folder.path)
      ? []
      : [{ repositoryPath: folder.path, name: folder.name }],
  );
}

/** A tracked Git repository a new worktree thread can get a worktree of. */
export interface WorktreeRepositoryChoice {
  /** The tracked folder's path; what `workspaceStrategy.repositories[].path` takes. */
  readonly repositoryPath: string;
  readonly name: string;
  /** The folder from the project folder, `/`-separated, when it sits inside it. */
  readonly relativePath?: string;
}

/**
 * A project's tracked Git folders, in the project's order. One with no commit yet has nothing to
 * check out, and the server leaves it out of a new worktree.
 */
export function worktreeRepositoryChoices(input: {
  readonly folders: ReadonlyArray<Pick<WorkspaceFolder, "path" | "name" | "state" | "hasCommits">>;
  readonly projectRoot: string;
}): ReadonlyArray<WorktreeRepositoryChoice> {
  return input.folders.flatMap((folder) => {
    if (folder.state !== "git" || folder.hasCommits === false) return [];
    const relativePath = relativeFolderPath(input.projectRoot, folder.path);
    return [
      {
        repositoryPath: folder.path,
        name: folder.name,
        ...(relativePath === undefined ||
        relativePath === "" ||
        !isRelativePathInsideFolder(relativePath, input.projectRoot)
          ? {}
          : { relativePath }),
      },
    ];
  });
}

export interface WorktreeRepositorySelection {
  /** Chosen tracked paths, in the choices' order. */
  readonly selected: ReadonlyArray<string>;
  /** Short text for the control that opens the checklist. */
  readonly label: string;
  /** Nothing is selected only because the project tracks too many to take them all by default. */
  readonly needsChoice: boolean;
  /**
   * What the launch sends as `workspaceStrategy.repositories`. Undefined until the user chooses,
   * so the server applies its own default.
   */
  readonly strategyRepositories: ReadonlyArray<{ readonly path: string }> | undefined;
}

/**
 * Which repositories a new worktree thread takes. Without a choice it mirrors the server: all of
 * them up to `TASK_FOLDER_DEFAULT_REPOSITORIES_MAX`, none above. Chosen paths the project no
 * longer tracks are dropped once its folders are known.
 */
export function resolveWorktreeRepositorySelection(
  input: {
    /** Null while the project's tracked folders are still loading. */
    readonly choices: ReadonlyArray<WorktreeRepositoryChoice> | null;
    readonly chosen: ReadonlyArray<string> | undefined;
  },
  resolve: M = mSource,
): WorktreeRepositorySelection {
  const { choices, chosen } = input;
  if (choices === null) {
    const selected = chosen ?? [];
    return {
      selected,
      label: resolve(msg("Repositories")),
      needsChoice: false,
      strategyRepositories: chosen?.map((path) => ({ path })),
    };
  }
  const takesAllByDefault = choices.length <= TASK_FOLDER_DEFAULT_REPOSITORIES_MAX;
  const wanted = chosen === undefined ? null : new Set(chosen);
  const selected = choices.flatMap((choice) =>
    (wanted === null ? takesAllByDefault : wanted.has(choice.repositoryPath))
      ? [choice.repositoryPath]
      : [],
  );
  const needsChoice = chosen === undefined && !takesAllByDefault;
  return {
    selected,
    label: needsChoice
      ? resolve(msg("Choose repositories"))
      : selected.length === 0
        ? resolve(msg("No repositories"))
        : selected.length !== 1 && selected.length === choices.length
          ? resolve(msg("All repositories"))
          : resolve(
              msg`${plural(
                { count: selected.length },
                {
                  one: part`${{ count: selected.length }} repository`,
                  other: part`${{ count: selected.length }} repositories`,
                },
              )}`,
            ),
    needsChoice,
    strategyRepositories: chosen === undefined ? undefined : selected.map((path) => ({ path })),
  };
}

/** What a collapsed repository section shows; null until the first status arrives. */
export interface RepositorySectionSummary {
  /** Null on a detached HEAD. */
  readonly branch: string | null;
  readonly isRepository: boolean;
  readonly changedFiles: number;
  /** The branch's pull request, from the last remote read anyone made of this folder. */
  readonly pullRequest: NonNullable<VcsStatusResult["pr"]> | null;
}

export function repositorySectionSummary(
  status: VcsStatusResult | null | undefined,
): RepositorySectionSummary | null {
  if (status == null) return null;
  return {
    branch: status.refName,
    isRepository: status.isRepo,
    changedFiles: status.workingTree.fileCount ?? status.workingTree.files.length,
    pullRequest: status.pr,
  };
}

const TRUNCATION_MARKER = /(?:\r?\n){1,2}\[truncated\]\s*$/;
const QUOTED_PATH = String.raw`"(?:[^"\\]|\\.)*"`;
const GIT_HEADER_PATHS = new RegExp(`^(${QUOTED_PATH}|a/.*?) (${QUOTED_PATH}|b/.*)$`);
const HEADER_PATH_LINES = [
  ["--- ", "a/"],
  ["+++ ", "b/"],
  ["rename from ", ""],
  ["rename to ", ""],
  ["copy from ", ""],
  ["copy to ", ""],
] as const;

function pathInFolder(token: string, folder: string, side: "a/" | "b/" | ""): string {
  const quoted = token.length >= 2 && token.startsWith('"') && token.endsWith('"');
  const path = quoted ? unquoteGitPatchPath(token) : token;
  if (path === "/dev/null" || !path.startsWith(side)) return token;
  return quoteGitPatchPath(`${side}${folder}/${path.slice(side.length)}`);
}

function gitHeaderPaths(
  paths: string,
  lines: readonly string[],
  index: number,
): readonly [string, string] | null {
  // An unchanged name is repeated, which settles where a name holding " b/" ends.
  const middle = (paths.length - 1) / 2;
  if (
    Number.isInteger(middle) &&
    paths.startsWith("a/") &&
    paths.startsWith(" b/", middle) &&
    paths.slice(2, middle) === paths.slice(middle + 3)
  ) {
    return [paths.slice(0, middle), paths.slice(middle + 1)];
  }
  // A renamed source may itself contain " b/". Its metadata gives the exact boundary.
  if (paths.startsWith("a/") && paths.includes(" b/")) {
    for (let i = index + 1; i < lines.length; i++) {
      const line = lines[i]!;
      if (line.startsWith("diff --git ") || line.startsWith("@@") || line === "GIT binary patch")
        break;
      const from = /^(?:rename|copy) from (.+)$/.exec(line);
      if (!from) continue;
      const source = `a/${from[1]}`;
      if (paths.startsWith(`${source} `)) return [source, paths.slice(source.length + 1)];
      break;
    }
  }
  const match = GIT_HEADER_PATHS.exec(paths);
  return match ? [match[1]!, match[2]!] : null;
}

function patchInFolder(patch: string, folder: string): string {
  let inHeader = false;
  let paths: readonly [string, string] | null = null;
  return patch
    .split("\n")
    .map((line, index, lines) => {
      if (line.startsWith("diff --git ")) {
        inHeader = true;
        paths = gitHeaderPaths(line.slice("diff --git ".length), lines, index);
        return paths === null
          ? line
          : `diff --git ${pathInFolder(paths[0], folder, "a/")} ${pathInFolder(paths[1], folder, "b/")}`;
      }
      if (!inHeader) return line;
      if (line.startsWith("@@") || line === "GIT binary patch") {
        inHeader = false;
        return line;
      }
      for (const [lead, side] of HEADER_PATH_LINES) {
        if (!line.startsWith(lead)) continue;
        const tab = line.endsWith("\t") ? "\t" : "";
        const token = line.slice(lead.length, line.length - tab.length);
        return `${lead}${pathInFolder(token, folder, side)}${tab}`;
      }
      if (!paths || !line.startsWith("Binary files ")) return line;
      // A filename can contain " and ". Use the paths from this file's diff header.
      const before =
        line === `Binary files /dev/null and ${paths[1]} differ` ? "/dev/null" : paths[0];
      const after =
        line === `Binary files ${paths[0]} and /dev/null differ` ? "/dev/null" : paths[1];
      return line === `Binary files ${before} and ${after} differ`
        ? // oxlint-disable-next-line t3code/no-untranslated-copy -- a line of Git patch text, parsed as a diff
          `Binary files ${pathInFolder(before, folder, "a/")} and ${pathInFolder(after, folder, "b/")} differ`
        : line;
    })
    .join("\n");
}

/**
 * A turn diff as the one patch review shows. Each tracked repository's files are renamed from
 * the thread's folder, so the same path in two repositories stays two files and a review comment
 * names a path the agent can open.
 */
export function reviewTurnDiffText(diff: Parameters<typeof turnDiffSections>[0]): string {
  const sections = turnDiffSections(diff, "");
  if (sections.every((section) => section.repositoryPath === null)) return diff.diff;
  let truncated = false;
  const patches = sections.map((section) => {
    const marker = TRUNCATION_MARKER.exec(section.diff);
    truncated ||= marker !== null;
    const text = marker === null ? section.diff : section.diff.slice(0, marker.index);
    const patch =
      section.relativePath === "" || section.relativePath === "."
        ? text
        : patchInFolder(text, section.relativePath);
    return patch.endsWith("\n") ? patch : `${patch}\n`;
  });
  return `${patches.join("")}${truncated ? "\n[truncated]" : ""}`;
}
