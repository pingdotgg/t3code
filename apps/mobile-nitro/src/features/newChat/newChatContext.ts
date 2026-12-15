import { useAtomValue } from "@effect/atom-react";
import { collectComposerModelMentions } from "@t3tools/client-runtime/composer-model-mentions";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { buildHomeProjectScopes } from "@t3tools/client-runtime/state/home-project-scopes";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  resolveWorktreeRepositorySelection,
  type WorktreeRepositoryChoice,
  worktreeRepositoryChoices,
} from "@t3tools/client-runtime/state/thread-repositories";
import { AuthFilesystemReadScope, type EnvironmentId } from "@t3tools/contracts";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { collectComposerInlineTokens } from "@t3tools/shared/composerInlineTokens";
import { AsyncResult, Atom } from "effect/reactivity";
import { useMemo } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { readDraftAttachments } from "../../state/composerAttachments.ts";
import { readComposerDraft, setComposerDraftText } from "../../state/composerDrafts.ts";
import { pendingReviewCommentsAtom } from "../../state/reviewComments.ts";
import { environmentCatalog } from "../../state/environments.ts";
import { filesystemEnvironment } from "../../state/filesystem.ts";
import {
  defaultWorkspaceMode,
  newChatDraftAtom,
  type NewChatDraft,
  projectSettingsOf,
} from "../../state/newChat.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { workspaceConnections } from "../../state/threadList.ts";
import { environmentProjects, environmentThreadShells } from "../../state/threads.ts";
import { vcsEnvironment } from "../../state/vcs.ts";

// Only a plain prompt can follow a deliberate switch. Recordings and references belong to their host.
export function movePlainPrompt(draft: NewChatDraft, to: EnvironmentId): void {
  const { threadId, environmentId: from } = draft;
  if (!from || from === to || appAtomRegistry.get(newChatDraftAtom) !== draft) return;
  const source = scopedThreadKey({ environmentId: from, threadId });
  const destination = scopedThreadKey({ environmentId: to, threadId });
  const { text } = readComposerDraft(source);
  if (!text || readComposerDraft(destination).text) return;
  for (const environmentId of [from, to]) {
    const ref = { environmentId, threadId };
    const key = scopedThreadKey(ref);
    const draft = readComposerDraft(key);
    if (
      draft.dictatedChat ||
      draft.records.length ||
      readDraftAttachments(key).length ||
      appAtomRegistry.get(pendingReviewCommentsAtom(ref)).length
    )
      return;
  }
  if (
    collectAssistantCitations(text).length ||
    collectComposerContextReferences(text).length ||
    // A confirmed chip survives deleting its trailing space in the composer.
    collectComposerInlineTokens(`${text} `).length ||
    collectComposerModelMentions(text).length
  )
    return;
  setComposerDraftText(destination, text);
  setComposerDraftText(source, "");
}

const NO_RESULT = Atom.make(AsyncResult.initial<never>()).pipe(
  Atom.withLabel("nitro:new-chat:none"),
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

/** The project a draft opens on: the one with the latest thread, else the first listed. */
function useDefaultProject(
  environmentId: EnvironmentId | null,
  projects: ReadonlyArray<EnvironmentProject>,
) {
  const threads = useAtomValue(environmentThreadShells.navigationThreadShellsAtom);
  if (environmentId === null) return null;
  const latest = threads
    .filter((thread) => thread.environmentId === environmentId && thread.archivedAt === null)
    .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))[0];
  return projects.find((project) => project.id === latest?.projectId) ?? projects[0] ?? null;
}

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
  const latestProject = useDefaultProject(environmentId, projects);
  const fallbackProject = useLastProject
    ? latestProject
    : projects.length === 1
      ? (projects[0] ?? null)
      : null;
  const explicitProject =
    draft.projectId === null
      ? null
      : (environmentAllProjects.find((entry) => entry.id === draft.projectId) ?? null);
  const project = explicitProject ?? fallbackProject;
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

  const branchesResult = useAtomValue(
    environmentId !== null && project !== null && !isScratchDraft && project.workspaceRoot !== ""
      ? vcsEnvironment.listRefs({
          environmentId,
          input: { cwd: project.workspaceRoot, limit: 100 },
        })
      : NO_RESULT,
  );
  const branchList = AsyncResult.getOrElse(branchesResult, () => null);
  const isGitRepo = !isScratchDraft && (branchList?.isRepo ?? false);
  const currentBranch =
    branchList?.refs.find((branch) => !branch.isRemote && branch.current)?.name ?? null;
  // The default may only exist as origin/<default>, so remote refs count too.
  const defaultBranch = branchList?.refs.find((branch) => branch.isDefault)?.name ?? null;
  const repositories = useWorktreeRepositoryChoices(isScratchDraft ? null : project);
  // A non-Git project folder can still start a worktree of each tracked repository.
  const canWorktree = !isScratchDraft && (isGitRepo || repositories.tracksGitRepositories);
  const workspaceMode = canWorktree
    ? (draft.workspaceMode ?? defaultWorkspaceMode(config, project))
    : "local";
  // A new worktree starts from the default branch, as apps/mobile's fillNewTaskWorkspaceBranch.
  const baseBranch = draft.baseBranch ?? defaultBranch ?? currentBranch;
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
