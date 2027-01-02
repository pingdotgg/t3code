import { reviewTurnDiffSource } from "@t3tools/client-runtime/review-diff-source";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { resolveFilesystemReadAccess } from "@t3tools/client-runtime/state/filesystem";
import {
  branchChangesStatusRevision,
  revisionedQuery,
  workingTreeStatusRevision,
} from "@t3tools/client-runtime/state/revisionedQuery";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useContext, useMemo } from "react";
import { msg, useMessages } from "gt-react-native";

import type { ThreadCheckpointSummary } from "@t3tools/client-runtime/state/thread-checkpoints";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ReviewDiffPreviewSource } from "@t3tools/contracts/review";

import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { diffIgnoreWhitespaceAtom } from "../../state/diff-preferences";
import { useCheckpointDiff } from "../../state/queries";
import { useAtomCommand } from "../../state/use-atom-command";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentConnection } from "../../state/presentation";
import { lastReviewGitSectionsAtom, reviewEnvironment } from "../../state/review";
import {
  resolveThreadGitCheckout,
  reviewRepositoryChoices,
  reviewTurnDiffText,
} from "@t3tools/client-runtime/state/thread-repositories";
import { lastReviewTurnDiffsAtom } from "../../state/reviewTurnDiffs";
import { environmentSession } from "../../state/session";
import { environmentThreadDetails } from "../../state/threads";
import { filesystemEnvironment } from "../../state/filesystem";
import { useThreadOutline } from "../../state/use-thread-detail";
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
const NO_CHECKPOINT_SUMMARIES_ATOM = Atom.make<ReadonlyArray<ThreadCheckpointSummary>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:review:checkpoints:null"),
);
const NO_TURN_DIFFS_ATOM = Atom.make<Readonly<Record<number, string>>>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:review:turn-diffs:null"),
);

export function useReviewSections(input: {
  readonly enabled?: boolean;
  readonly environmentId?: EnvironmentId;
  readonly threadId?: ThreadId;
  readonly reviewCache: ReviewCacheForThread;
  readonly repositoryPath: string | null;
}) {
  const { environmentId, reviewCache, threadId } = input;
  const messages = useMessages();
  const enabled = input.enabled ?? true;
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const defaultSection = AsyncResult.isSuccess(preferences)
    ? preferences.value.reviewDefaultSection
    : undefined;
  const fileAccessSession = useEnvironmentQuery(
    environmentId === undefined ? null : environmentSession.sessionStateAtom(environmentId),
  );
  const fileEnvironment = useEnvironmentConnection(environmentId ?? null);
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
  const ignoreWhitespace = useAtomValue(diffIgnoreWhitespaceAtom);
  const whitespaceInput = ignoreWhitespace ? { ignoreWhitespace } : {};
  const { selectedThreadCwd: threadCwd, selectedThreadWorktreePath: worktreePath } =
    useSelectedThreadWorktree();
  const { selectedThreadDetailRef, selectedThreadProject } = useThreadSelection();
  const thread = useThreadOutline(selectedThreadDetailRef);
  const readFolders = enabled && canReadFiles && environmentId !== undefined;
  const taskFolder = useEnvironmentQuery(
    readFolders && worktreePath !== null
      ? filesystemEnvironment.taskFolder({ environmentId, input: { worktreePath } })
      : null,
  );
  const folders = useEnvironmentQuery(
    readFolders && worktreePath === null && selectedThreadProject?.trackedFolders?.length
      ? filesystemEnvironment.listFolders({
          environmentId,
          input: { projectId: selectedThreadProject.id },
        })
      : null,
  );
  const rootStatus = useEnvironmentQuery(
    enabled && environmentId !== undefined && threadCwd !== null
      ? vcsEnvironment.status({ environmentId, input: { cwd: threadCwd, includeRemote: false } })
      : null,
  );
  const checkout = resolveThreadGitCheckout({
    projection: thread?.projection ?? null,
    taskFolder: taskFolder.data?.taskFolder ?? null,
    folders: folders.data?.folders ?? null,
    threadCwd,
    threadFolderIsRepo: rootStatus.data?.isRepo ?? true,
    repositoryPath: input.repositoryPath,
    discoveryError: taskFolder.error ?? folders.error,
    isPending:
      (taskFolder.isPending && taskFolder.data === null) ||
      (folders.isPending && folders.data === null),
  });
  const { gitCwd, gitRepository } = checkout;
  const gitChoices = reviewRepositoryChoices(
    checkout,
    selectedThreadProject?.title ?? messages(msg("Project")),
  );
  const checkpointSummaries = useAtomValue(
    selectedThreadDetailRef === null
      ? NO_CHECKPOINT_SUMMARIES_ATOM
      : environmentThreadDetails.checkpointSummariesAtom(selectedThreadDetailRef),
  );
  const atomRegistry = useContext(RegistryContext);
  const diffPreviewQuery = (sourceKind: ReviewGitSectionKind) =>
    canReadFiles && enabled && environmentId !== undefined && gitCwd !== null
      ? reviewEnvironment.diffPreview({
          environmentId,
          input: { cwd: gitCwd, sourceKind, ...whitespaceInput },
        })
      : null;
  const repositoryStatus = useEnvironmentQuery(
    enabled && environmentId !== undefined && gitRepository !== null && gitCwd !== null
      ? vcsEnvironment.status({ environmentId, input: { cwd: gitCwd, includeRemote: false } })
      : null,
  );
  const gitStatus = gitRepository === null ? rootStatus : repositoryStatus;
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
    environmentId !== undefined && gitCwd !== null
      ? lastReviewGitSectionsAtom(environmentId, gitCwd, ignoreWhitespace)
      : NO_GIT_SECTIONS_ATOM,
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

  const lastTurnDiffs = useAtomValue(
    environmentId !== undefined && threadId !== undefined
      ? lastReviewTurnDiffsAtom(environmentId, threadId, ignoreWhitespace)
      : NO_TURN_DIFFS_ATOM,
  );

  const readyCheckpoints = getReadyReviewCheckpoints(checkpointSummaries);
  const checkpointBySectionId = new Map(
    readyCheckpoints.map((checkpoint) => [getReviewSectionIdForCheckpoint(checkpoint), checkpoint]),
  );
  // Turns show their last answered diff; the active turn's live query below overrides it.
  // Section ids and the selection do not depend on the live query, so they are resolved first.
  const discoveryState = checkout.gitRepositoryResolving
    ? "loading"
    : checkout.gitRepositoryError
      ? "failed"
      : null;
  const cachedSections = buildReviewSectionItems({
    checkpoints: readyCheckpoints,
    gitSections: canReadFiles || fileAccess.isPending ? gitSections : [],
    turnDiffById: reviewTurnDiffsBySectionId(readyCheckpoints, lastTurnDiffs),
    gitSectionStates: {
      "working-tree": discoveryState ?? gitSectionState(fileAccess.isPending, workingTreePreview),
      "branch-range": discoveryState ?? gitSectionState(fileAccess.isPending, branchPreview),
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
    environmentId: enabled ? (environmentId ?? null) : null,
    threadId: enabled ? (threadId ?? null) : null,
    fromTurnCount:
      enabled && activeCheckpoint ? Math.max(0, activeCheckpoint.checkpointTurnCount - 1) : null,
    toTurnCount: enabled ? (activeCheckpoint?.checkpointTurnCount ?? null) : null,
    ignoreWhitespace,
  });
  const activeTurnDiffData = activeTurnDiff.data;
  const activeTurnDiffText = useMemo(
    () => (activeTurnDiffData == null ? null : reviewTurnDiffText(activeTurnDiffData)),
    [activeTurnDiffData],
  );
  const turnSource =
    canReadFiles && activeTurnDiffData != null
      ? reviewTurnDiffSource(activeTurnDiffData)
      : undefined;

  const reviewSections = cachedSections.map((section): ReviewSectionItem => {
    if (section.kind === "turn") {
      return section.id === activeSectionId
        ? {
            ...section,
            diff: activeTurnDiffText ?? section.diff,
            isLoading: activeTurnDiff.isPending,
            ...(turnSource ? { turnSource } : {}),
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
    if (checkout.gitRepositoryError) {
      if (worktreePath !== null) taskFolder.refresh();
      else folders.refresh();
      return;
    }
    if (environmentId !== undefined && gitCwd !== null) {
      const refreshedKinds =
        selectedSection?.kind === "working-tree" || selectedSection?.kind === "branch-range"
          ? [selectedSection.kind]
          : (["working-tree", "branch-range"] as const);
      for (const sourceKind of refreshedKinds) {
        reviewEnvironment.markDiffPreviewUserRefresh(atomRegistry, {
          environmentId,
          input: { cwd: gitCwd, sourceKind, ...whitespaceInput },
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
        : (checkout.gitRepositoryError ?? selectedGitPreview?.error ?? null)) ??
      (selectedSection === null && !fileAccess.isPending && !canReadFiles
        ? (fileAccess.error ?? messages(msg("This connection cannot read local diffs.")))
        : null),
    isSelectedSectionPending:
      selectedSection?.kind === "turn"
        ? activeTurnDiff.isPending
        : (selectedGitPreview?.isPending ?? false),
    reviewSections,
    gitChoices,
    gitRepository,
    gitCwd,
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
