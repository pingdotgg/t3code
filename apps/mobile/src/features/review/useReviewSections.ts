import { RegistryContext, useAtom, useAtomValue } from "@effect/atom-react";
import { resolveFilesystemReadAccess } from "@t3tools/client-runtime/state/filesystem";
import {
  branchChangesStatusRevision,
  revisionedQuery,
  workingTreeStatusRevision,
} from "@t3tools/client-runtime/state/revisionedQuery";
import { AsyncResult, Atom } from "effect/reactivity";
import { useContext, useMemo, useState } from "react";
import { msg, useMessages } from "gt-react-native";

import { deriveThreadCheckpointSummaries } from "@t3tools/client-runtime/state/thread-checkpoints";
import type { EnvironmentId, ReviewDiffPreviewSource, ThreadId } from "@t3tools/contracts";

import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useCheckpointDiff } from "../../state/queries";
import { useAtomCommand } from "../../state/use-atom-command";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentConnection } from "../../state/presentation";
import {
  reviewGitRepository,
  reviewRepositoryPathAtom,
} from "@t3tools/client-runtime/state/review";
import { filesystemEnvironment } from "../../state/filesystem";
import { lastReviewGitSectionsAtom, reviewEnvironment } from "../../state/review";
import { reviewTurnDiffText } from "@t3tools/client-runtime/state/thread-repositories";
import { lastReviewTurnDiffsAtom } from "../../state/reviewTurnDiffs";
import { environmentSession } from "../../state/session";
import { useSelectedThreadProjection } from "../../state/use-thread-detail";
import { useSelectedThreadWorktree } from "../../state/use-selected-thread-worktree";
import { useThreadSelection } from "../../state/use-thread-selection";
import { vcsEnvironment } from "../../state/vcs";
import {
  buildReviewSectionItems,
  getReadyReviewCheckpoints,
  getReviewSectionIdForCheckpoint,
  resolveReviewSelectedSectionId,
  reviewDefaultSectionFor,
  reviewTurnDiffsBySectionId,
  type ReviewGitSectionKind,
  type ReviewSectionItem,
} from "./reviewModel";
import { setReviewSelectedSectionId, type ReviewCacheForThread } from "./reviewState";

const NO_GIT_SECTIONS_ATOM = Atom.make<ReadonlyArray<ReviewDiffPreviewSource>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:review:git-sections:null"),
);

export function useReviewSections(input: {
  readonly enabled?: boolean;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly reviewCache: ReviewCacheForThread;
}) {
  const { environmentId, reviewCache, threadId } = input;
  const messages = useMessages();
  const enabled = input.enabled ?? true;
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const defaultSection = AsyncResult.isSuccess(preferences)
    ? preferences.value.reviewDefaultSection
    : undefined;
  const fileAccessSession = useEnvironmentQuery(environmentSession.sessionStateAtom(environmentId));
  const fileEnvironment = useEnvironmentConnection(environmentId);
  const fileAccess = resolveFilesystemReadAccess(
    {
      isCatalogReady: fileEnvironment.isReady,
      connection: fileEnvironment.connection,
      session: fileAccessSession.data,
      sessionError: fileAccessSession.error,
    },
    messages,
  );
  const { canReadFiles } = fileAccess;
  const selectedThread = useSelectedThreadProjection();
  const { selectedThreadCwd, selectedThreadWorktreePath } = useSelectedThreadWorktree();
  const { selectedThreadProject } = useThreadSelection();
  const atomRegistry = useContext(RegistryContext);
  const [savedPath, selectGitRepository] = useAtom(
    reviewRepositoryPathAtom({ environmentId, threadId }),
  );
  const tracksFolders =
    enabled && canReadFiles && (selectedThreadProject?.trackedFolders?.length ?? 0) > 0;
  const task = useEnvironmentQuery(
    tracksFolders && selectedThreadWorktreePath !== null
      ? filesystemEnvironment.taskFolder({
          environmentId,
          input: { worktreePath: selectedThreadWorktreePath },
        })
      : null,
  );
  const projectFolders = useEnvironmentQuery(
    tracksFolders && selectedThreadWorktreePath === null && selectedThreadProject
      ? filesystemEnvironment.listFolders({
          environmentId,
          input: { projectId: selectedThreadProject.id },
        })
      : null,
  );
  const threadStatus = useEnvironmentQuery(
    enabled && selectedThreadCwd !== null
      ? vcsEnvironment.status({ environmentId, input: { cwd: selectedThreadCwd } })
      : null,
  );
  // Disabling the queries on disconnect must not switch the cached diff to the thread folder.
  const scope = JSON.stringify([
    environmentId,
    threadId,
    selectedThreadProject?.id,
    selectedThreadCwd,
    selectedThreadWorktreePath,
  ]);
  const taskFolder = task.data?.taskFolder ?? null;
  const folders = projectFolders.data?.folders ?? null;
  const threadIsRepo = threadStatus.data?.isRepo ?? true;
  const [last, setLast] = useState({ scope, taskFolder, folders, threadIsRepo });
  const previous = last.scope === scope ? last : null;
  // Git status and the folder listing can arrive independently, including with no tracked folders.
  const nextIsRepo = threadStatus.data?.isRepo ?? previous?.threadIsRepo ?? true;
  const hasListing = task.data !== null || projectFolders.data !== null;
  const nextTaskFolder = hasListing ? taskFolder : (previous?.taskFolder ?? null);
  const nextFolders = hasListing ? folders : (previous?.folders ?? null);
  if (
    previous === null ||
    nextTaskFolder !== last.taskFolder ||
    nextFolders !== last.folders ||
    nextIsRepo !== last.threadIsRepo
  ) {
    setLast({ scope, taskFolder: nextTaskFolder, folders: nextFolders, threadIsRepo: nextIsRepo });
  }
  const retain = !enabled && previous !== null && (canReadFiles || fileAccess.isPending);
  const gitRepository = reviewGitRepository({
    projection: canReadFiles ? selectedThread?.projection : undefined,
    threadCwd: selectedThreadCwd,
    threadName: selectedThreadProject?.title ?? messages(msg("Project")),
    threadIsRepo: retain ? last.threadIsRepo : threadIsRepo,
    taskFolder: retain ? last.taskFolder : taskFolder,
    folders: retain ? last.folders : folders,
    listingPending: task.isPending || projectFolders.isPending,
    savedPath,
  });
  const gitCwd = gitRepository.cwd;
  const diffPreviewQuery = (sourceKind: ReviewGitSectionKind) =>
    canReadFiles && enabled && gitCwd !== null
      ? reviewEnvironment.diffPreview({
          environmentId,
          input: { cwd: gitCwd, sourceKind },
        })
      : null;
  const gitStatus = useEnvironmentQuery(
    enabled && canReadFiles && gitCwd !== null
      ? vcsEnvironment.status({ environmentId, input: { cwd: gitCwd } })
      : null,
  );
  const statusRevisionedPreview = (kind: ReviewGitSectionKind) => {
    const query = diffPreviewQuery(kind);
    const detail =
      kind === "working-tree"
        ? workingTreeStatusRevision(gitStatus.data)
        : branchChangesStatusRevision(gitStatus.data);
    return query && revisionedQuery(query, null, detail === undefined ? {} : { detail });
  };
  const workingTreePreview = useEnvironmentQuery(statusRevisionedPreview("working-tree"));
  const branchPreview = useEnvironmentQuery(statusRevisionedPreview("branch-range"));
  const lastGitSections = useAtomValue(
    gitCwd !== null ? lastReviewGitSectionsAtom(environmentId, gitCwd) : NO_GIT_SECTIONS_ATOM,
  );

  const gitSections = (
    [
      ["working-tree", workingTreePreview],
      ["branch-range", branchPreview],
    ] as const
  ).flatMap(([kind, preview]) =>
    (preview.data?.incomplete
      ? lastGitSections
      : (preview.data?.sources ?? lastGitSections)
    ).filter((source) => source.kind === kind),
  );

  const lastTurnDiffs = useAtomValue(lastReviewTurnDiffsAtom(environmentId, threadId));

  const readyCheckpoints = getReadyReviewCheckpoints(
    selectedThread === null ? [] : deriveThreadCheckpointSummaries(selectedThread.projection),
  );
  const checkpointBySectionId = new Map(
    readyCheckpoints.map((checkpoint) => [getReviewSectionIdForCheckpoint(checkpoint), checkpoint]),
  );
  // Turns show their last answered diff; the active turn's live query below overrides it.
  // Section ids and the selection do not depend on the live query, so they are resolved first.
  const cachedSections = buildReviewSectionItems({
    checkpoints: readyCheckpoints,
    gitSections: canReadFiles || fileAccess.isPending ? gitSections : [],
    turnDiffById: reviewTurnDiffsBySectionId(readyCheckpoints, lastTurnDiffs),
    gitSectionStates: {
      "working-tree": gitSectionState(fileAccess.isPending, workingTreePreview),
      "branch-range": gitSectionState(fileAccess.isPending, branchPreview),
    },
    ...(selectedThreadProject ? { rootName: selectedThreadProject.title } : {}),
    resolve: messages,
  });
  const selectedSectionId = resolveReviewSelectedSectionId(
    cachedSections,
    reviewCache.selectedSectionId,
    defaultSection,
  );

  const selectedCheckpoint =
    selectedSectionId === null ? undefined : checkpointBySectionId.get(selectedSectionId);
  const activeCheckpoint = selectedCheckpoint ?? readyCheckpoints[0] ?? null;
  const activeSectionId = activeCheckpoint
    ? getReviewSectionIdForCheckpoint(activeCheckpoint)
    : null;
  const activeTurnDiff = useCheckpointDiff({
    environmentId: enabled ? environmentId : null,
    threadId: enabled ? threadId : null,
    fromTurnCount:
      enabled && activeCheckpoint ? Math.max(0, activeCheckpoint.checkpointTurnCount - 1) : null,
    toTurnCount: enabled ? (activeCheckpoint?.checkpointTurnCount ?? null) : null,
    ignoreWhitespace: false,
  });
  const activeTurnDiffData = activeTurnDiff.data;
  const activeTurnDiffText = useMemo(
    () => (activeTurnDiffData == null ? null : reviewTurnDiffText(activeTurnDiffData)),
    [activeTurnDiffData],
  );

  const reviewSections = cachedSections.map((section): ReviewSectionItem => {
    if (section.kind === "turn") {
      return section.id === activeSectionId
        ? {
            ...section,
            diff: activeTurnDiffText ?? section.diff,
            isLoading: activeTurnDiff.isPending,
          }
        : section;
    }
    // Keep the selected section while its grant loads, without displaying cached host files.
    return fileAccess.isPending ? { ...section, diff: null, isLoading: true } : section;
  });
  const selectedSection =
    reviewSections.find((section) => section.id === selectedSectionId) ?? null;

  const selectedGitPreview =
    selectedSection?.kind === "working-tree"
      ? workingTreePreview
      : selectedSection?.kind === "branch-range"
        ? branchPreview
        : null;

  const refreshSelectedSection = async () => {
    if (!enabled) {
      return;
    }
    if (selectedSection?.kind === "turn") {
      activeTurnDiff.refresh();
      return;
    }
    if (gitCwd !== null) {
      const refreshedKinds =
        selectedSection?.kind === "working-tree" || selectedSection?.kind === "branch-range"
          ? [selectedSection.kind]
          : (["working-tree", "branch-range"] as const);
      for (const sourceKind of refreshedKinds) {
        reviewEnvironment.markDiffPreviewUserRefresh(atomRegistry, {
          environmentId,
          input: { cwd: gitCwd, sourceKind },
        });
      }
    }
    if (selectedGitPreview) {
      selectedGitPreview.refresh();
    } else {
      workingTreePreview.refresh();
      branchPreview.refresh();
    }
  };

  const selectSection = (sectionId: string) => {
    if (reviewCache.threadKey) {
      setReviewSelectedSectionId(reviewCache.threadKey, sectionId);
    }
    const reviewDefaultSection = reviewDefaultSectionFor(cachedSections, sectionId);
    if (reviewDefaultSection !== null && reviewDefaultSection !== defaultSection) {
      void savePreferences({ reviewDefaultSection });
    }
  };

  return {
    error:
      (selectedSection?.kind === "turn"
        ? activeTurnDiff.error
        : (selectedGitPreview?.error ?? null)) ??
      (selectedSection === null && !fileAccess.isPending && !canReadFiles
        ? (fileAccess.error ?? messages(msg("This connection cannot read local diffs.")))
        : null),
    isSelectedSectionPending:
      selectedSection?.kind === "turn"
        ? activeTurnDiff.isPending
        : (selectedGitPreview?.isPending ?? false),
    gitRepository,
    selectGitRepository,
    reviewSections,
    selectedSection,
    refreshSelectedSection,
    selectSection,
  };
}

function gitSectionState(
  isFileAccessPending: boolean,
  preview: { readonly isPending: boolean; readonly error: string | null },
) {
  if (isFileAccessPending || preview.isPending) return "loading";
  return preview.error === null ? null : "failed";
}
