import { useAtomValue } from "@effect/atom-react";
import { resolveCheckoutBranch } from "@t3tools/client-runtime/checkout-branch";
import { buildHomeProjectScopes } from "@t3tools/client-runtime/state/home-project-scopes";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  resolveWorktreeRepositorySelection,
  type WorktreeRepositoryChoice,
  worktreeRepositoryChoices,
} from "@t3tools/client-runtime/state/thread-repositories";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useMemo } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { composerDraftsAtom } from "../../state/composerDrafts.ts";
import { environmentCatalog } from "../../state/environments.ts";
import { filesystemEnvironment } from "../../state/filesystem.ts";
import {
  defaultWorkspaceModeAtom,
  type NewChatDraft,
  projectSettingsOf,
} from "../../state/newChat.ts";
import { newChatFallbackProject } from "../../state/newThreadProject.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { workspaceConnections } from "../../state/threadList.ts";
import { environmentProjects, environmentThreadShells } from "../../state/threads.ts";
import { vcsEnvironment } from "../../state/vcs.ts";

const NO_RESULT = Atom.make(AsyncResult.initial<never>()).pipe(
  Atom.withLabel("nitro:new-chat:none"),
);

const NO_PROJECT_WORKSPACE_MODE = Atom.make("local" as const).pipe(
  Atom.withLabel("nitro:new-chat:no-project-workspace-mode"),
);

/** Every enabled environment, as apps/mobile's new task offers; an offline one queues the thread. */
export const newChatTargetsAtom = Atom.make((get) =>
  get(workspaceConnections.environmentsAtom).flatMap((environment) =>
    environment.isEnabled
      ? [
          {
            environmentId: environment.environmentId,
            label: environment.environmentLabel,
            connected: environment.connectionState === "connected",
            pinned: environment.isPinned,
          },
        ]
      : [],
  ),
).pipe(Atom.withLabel("nitro:new-chat-targets"));

/**
 * The project's tracked Git folders a new worktree can take, like apps/mobile's
 * useWorktreeRepositoryChoices. `choices` is null while they load or cannot be read; the server
 * then decides, so a worktree it cannot serve fails there rather than in the original checkouts.
 */
function useWorktreeRepositoryChoices(project: EnvironmentProject | null): {
  readonly choices: ReadonlyArray<WorktreeRepositoryChoice> | null;
  readonly tracksGitRepositories: boolean;
  readonly refresh: () => void;
} {
  const tracksFolders = (project?.trackedFolders?.length ?? 0) > 0;
  const canReadFiles = useEnvironmentScope(project?.environmentId ?? null, AuthFilesystemReadScope);
  const foldersAtom =
    project !== null && tracksFolders && canReadFiles
      ? filesystemEnvironment.listFolders({
          environmentId: project.environmentId,
          input: { projectId: project.id },
        })
      : null;
  const folders = AsyncResult.getOrElse(useAtomValue(foldersAtom ?? NO_RESULT), () => null);
  const refresh = () => {
    if (foldersAtom !== null) appAtomRegistry.refresh(foldersAtom);
  };
  if (project === null || !tracksFolders) {
    return { choices: [], tracksGitRepositories: false, refresh };
  }
  if (folders === null) return { choices: null, tracksGitRepositories: true, refresh };
  const choices = worktreeRepositoryChoices({
    folders: folders.folders,
    projectRoot: project.workspaceRoot,
  });
  return {
    choices,
    // A repository with no commit yet is no choice, but the worktree is still the server's to plan.
    tracksGitRepositories: folders.folders.some((folder) => folder.state === "git"),
    refresh,
  };
}

/** Where a new-thread draft runs, resolved against what the environment reports. */
export function useNewChatContext(draft: NewChatDraft) {
  const m = useMessages();
  const useLastProject = useAtomValue(preferencesAtom, (p) => p.useLastProjectForNewThreads);
  const projectGroupingMode = useAtomValue(preferencesAtom, (p) => p.projectGroupingMode);
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const targets = useAtomValue(newChatTargetsAtom);
  const allProjects = useAtomValue(environmentProjects.projectsAtom);
  const targetById = new Map(targets.map((entry) => [entry.environmentId, entry]));
  const defaultTargets = [...catalog.entries.keys()].flatMap((id) => {
    const entry = targetById.get(id);
    return entry !== undefined ? [entry] : [];
  });
  const target =
    (draft.environmentId !== null ? targetById.get(draft.environmentId) : undefined) ??
    defaultTargets.find((entry) => entry.connected) ??
    defaultTargets[0] ??
    null;
  const environmentId = target?.environmentId ?? null;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const environmentAllProjects = allProjects.filter(
    (project) => project.environmentId === environmentId,
  );
  const projects = environmentAllProjects.filter(
    (project) => !isScratchProject(project, config?.scratchWorkspaceRoot),
  );
  const threads = useAtomValue(environmentThreadShells.navigationThreadShellsAtom);
  const fallbackProject = newChatFallbackProject({
    environmentId,
    projects,
    threads,
    useLastProject,
  });
  const hasSavedProject = useAtomValue(
    composerDraftsAtom,
    (drafts) =>
      drafts[`${draft.environmentId}:${draft.threadId}`]?.newChat?.projectId === draft.projectId,
  );
  const explicitProject =
    draft.projectId === null || (hasSavedProject && draft.environmentId !== environmentId)
      ? null
      : (environmentAllProjects.find((entry) => entry.id === draft.projectId) ?? null);
  const project = explicitProject ?? (hasSavedProject ? null : fallbackProject);
  const isScratchDraft =
    project !== null && isScratchProject(project, config?.scratchWorkspaceRoot);
  // The project's name as the thread list groups it (its repository), like apps/mobile's heading.
  const scopes = useMemo(
    () =>
      buildHomeProjectScopes(
        { projects: allProjects, environmentId: null, projectGroupingMode },
        m,
      ),
    [allProjects, projectGroupingMode, m],
  );
  const projectLabel =
    project === null
      ? null
      : (scopes.find((scope) =>
          scope.projectRefs.some(
            (ref) => ref.environmentId === project.environmentId && ref.projectId === project.id,
          ),
        )?.title ?? project.title);
  const scratchOffered = (config?.scratchWorkspaceRoot ?? null) !== null;
  const scratchReady = scratchOffered && target?.connected === true;

  const checkout =
    project !== null && !isScratchDraft && project.workspaceRoot
      ? { environmentId: project.environmentId, input: { cwd: project.workspaceRoot } }
      : null;
  const status = AsyncResult.getOrElse(
    useAtomValue(checkout ? vcsEnvironment.status(checkout) : NO_RESULT),
    () => null,
  );
  const branchesResult = useAtomValue(
    checkout
      ? vcsEnvironment.listRefs({
          environmentId: checkout.environmentId,
          input: { ...checkout.input, limit: 100 },
        })
      : NO_RESULT,
  );
  const branchList = AsyncResult.getOrElse(branchesResult, () => null);
  const knownIsGitRepo = isScratchDraft ? false : (status?.isRepo ?? branchList?.isRepo ?? null);
  // Unread refs count as a repository so a worktree draft does not turn local.
  const isGitRepo = knownIsGitRepo ?? true;
  const currentBranch = isGitRepo
    ? resolveCheckoutBranch(
        status,
        branchList?.refs.find((branch) => !branch.isRemote && branch.current)?.name ?? null,
      )
    : null;
  // The default may only exist as origin/<default>, so remote refs count too.
  const defaultBranch = isGitRepo
    ? (branchList?.refs.find((branch) => branch.isDefault)?.name ?? null)
    : null;
  const repositories = useWorktreeRepositoryChoices(isScratchDraft ? null : project);
  const defaultWorkspaceMode = useAtomValue(
    project === null
      ? NO_PROJECT_WORKSPACE_MODE
      : defaultWorkspaceModeAtom({ environmentId: project.environmentId, projectId: project.id }),
  );
  // A non-Git project folder can still start a worktree of each tracked repository.
  const canWorktree =
    project !== null && !isScratchDraft && (isGitRepo || repositories.tracksGitRepositories);
  const workspaceMode = canWorktree ? (draft.workspaceMode ?? defaultWorkspaceMode) : "local";
  // Live status already identifies the checkout. Only an automatic worktree base needs the full list.
  const needsDefault =
    workspaceMode === "worktree" && isGitRepo && !draft.baseBranch && !draft.pullRequestReference;
  const needsBranches =
    checkout !== null && branchList === null && (status?.isRepo === undefined || needsDefault);
  const baseBranch =
    draft.baseBranch ?? defaultBranch ?? (needsDefault && !branchList ? null : currentBranch);
  const startFromOrigin =
    isGitRepo &&
    (draft.startFromOrigin ?? projectSettingsOf(config, project).newWorktreesStartFromOrigin);
  const repositorySelection = resolveWorktreeRepositorySelection(
    { choices: repositories.choices, chosen: draft.repositories ?? undefined },
    m,
  );

  return {
    targets,
    allProjects,
    target,
    environmentId,
    config,
    projects,
    scratchOffered,
    scratchReady,
    isScratchDraft,
    fallbackProject,
    project,
    projectLabel,
    branchesResult,
    branchList,
    status,
    needsBranches,
    knownIsGitRepo,
    isGitRepo,
    currentBranch,
    defaultBranch,
    canWorktree,
    workspaceMode,
    baseBranch,
    startFromOrigin,
    repositoryChoices: repositories.choices,
    refreshRepositoryChoices: repositories.refresh,
    tracksGitRepositories: repositories.tracksGitRepositories,
    repositorySelection,
  };
}
