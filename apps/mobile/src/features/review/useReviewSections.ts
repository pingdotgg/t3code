import {
  resolveReviewSelectedSectionId,
  reviewDefaultSectionFor,
  reviewGitSectionId,
  reviewRepositoryDiscoveryVisibility,
  resolveReviewRepository,
  reviewGitPreviewInput,
} from "@t3tools/client-runtime/state/review-repositories";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { resolveFilesystemReadAccess } from "@t3tools/client-runtime/state/filesystem";
import {
  branchChangesStatusRevision,
  revisionedQuery,
  workingTreeStatusRevision,
} from "@t3tools/client-runtime/state/revisionedQuery";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useContext, useMemo, useState } from "react";
import { msg, useMessages } from "gt-react-native";

import { deriveThreadCheckpointSummaries } from "@t3tools/client-runtime/state/thread-checkpoints";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ReviewDiffPreviewSource } from "@t3tools/contracts/review";

import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useCheckpointDiff } from "../../state/queries";
import { useAtomCommand } from "../../state/use-atom-command";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentConnection } from "../../state/presentation";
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
  reviewTurnDiffsBySectionId,
  type ReviewGitSectionKind,
  type ReviewSectionItem,
} from "./reviewModel";
import { setReviewSelectedSectionId, type ReviewCacheForThread } from "./reviewState";

const NO_GIT_SECTIONS_ATOM = Atom.make<ReadonlyArray<ReviewDiffPreviewSource>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:review:git-sections:null"),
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
  const selectedThread = useSelectedThreadProjection();
  const { selectedThreadCwd } = useSelectedThreadWorktree();
  const [repositoryChoice, setRepositoryChoice] = useState<{
    threadKey: string | null;
    cwd: string;
  } | null>(null);
  const repositoriesQuery = useEnvironmentQuery(
    canReadFiles && enabled && environmentId && selectedThreadCwd
      ? reviewEnvironment.repositories({ environmentId, input: { cwd: selectedThreadCwd } })
      : null,
  );
  const { selectedThreadProject } = useThreadSelection();
  const requestedCwd =
    repositoryChoice?.threadKey === reviewCache.threadKey ? repositoryChoice.cwd : undefined;
  const {
    repositories,
    selectedRepository,
    repositoryPartial,
    repositoryMissing,
    repositoryUnresolved,
    reviewCwd,
    repositoryPath,
  } = resolveReviewRepository({
    threadCwd: selectedThreadCwd,
    requestedCwd,
    projectName: selectedThreadProject?.title,
    discovery: repositoriesQuery.data,
    settledSuccess: repositoriesQuery.successResult !== null,
  });
  if (repositoryMissing) setRepositoryChoice(null);
  const atomRegistry = useContext(RegistryContext);
  const diffPreviewQuery = (sourceKind: ReviewGitSectionKind) =>
    canReadFiles && enabled && environmentId !== undefined && reviewCwd !== null
      ? reviewEnvironment.diffPreview({
          environmentId,
          input: reviewGitPreviewInput(reviewCwd, sourceKind, repositoryPath),
        })
      : null;
  const gitStatus = useEnvironmentQuery(
    canReadFiles && enabled && environmentId !== undefined && reviewCwd !== null
      ? vcsEnvironment.status({ environmentId, input: { cwd: reviewCwd } })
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
    environmentId !== undefined && reviewCwd !== null
      ? lastReviewGitSectionsAtom(environmentId, reviewCwd)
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
      ? lastReviewTurnDiffsAtom(environmentId, threadId)
      : NO_TURN_DIFFS_ATOM,
  );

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
    repositoryPath,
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
    environmentId: enabled ? (environmentId ?? null) : null,
    threadId: enabled ? (threadId ?? null) : null,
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

  const { showRecovery: repositoryFailureVisible, showError: repositoryErrorVisible } =
    reviewRepositoryDiscoveryVisibility(
      selectedSection,
      reviewCache.selectedSectionId,
      repositoryUnresolved,
    );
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
    repositoriesQuery.refresh();
    if (selectedSection?.kind === "turn") {
      activeTurnDiff.refresh();
      if (!repositoryFailureVisible) return;
    }
    if (environmentId !== undefined && reviewCwd !== null) {
      const refreshedKinds =
        selectedSection?.kind === "working-tree" || selectedSection?.kind === "branch-range"
          ? [selectedSection.kind]
          : (["working-tree", "branch-range"] as const);
      for (const sourceKind of refreshedKinds) {
        reviewEnvironment.markDiffPreviewUserRefresh(atomRegistry, {
          environmentId,
          input: reviewGitPreviewInput(reviewCwd, sourceKind, repositoryPath),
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

  const selectRepository = (cwd: string | null) => {
    const repository = cwd === null ? undefined : repositories.find((repo) => repo.cwd === cwd);
    if (
      cwd !== null &&
      (((requestedCwd ?? selectedThreadCwd) === cwd && selectedSection?.kind !== "turn") ||
        repository === undefined)
    )
      return;
    setRepositoryChoice(
      repository?.path ? { threadKey: reviewCache.threadKey, cwd: repository.cwd } : null,
    );
    if (reviewCache.threadKey) {
      const sectionId =
        defaultSection === "latest-turn"
          ? reviewGitSectionId("branch-range", repository?.path)
          : null;
      setReviewSelectedSectionId(reviewCache.threadKey, sectionId);
    }
  };

  return {
    repositories,
    selectedRepository,
    selectRepository,
    canReviewWorkspaceRepository: repositoryFailureVisible && selectedThreadCwd !== null,
    reviewCwd: selectedSection?.kind === "turn" ? selectedThreadCwd : reviewCwd,
    repositoryPath: selectedSection?.kind === "turn" ? "" : repositoryPath,
    error:
      (repositoryErrorVisible
        ? (repositoriesQuery.error ??
          (repositoryPartial ? messages(msg("Repository discovery is incomplete.")) : null))
        : null) ??
      (selectedSection?.kind === "turn"
        ? activeTurnDiff.error
        : (selectedGitPreview?.error ?? null)) ??
      (selectedSection === null && !fileAccess.isPending && !canReadFiles
        ? (fileAccess.error ?? messages(msg("This connection cannot read local diffs.")))
        : null),
    isSelectedSectionPending:
      (repositoryFailureVisible && repositoriesQuery.isPending) ||
      (selectedSection?.kind === "turn"
        ? activeTurnDiff.isPending
        : (selectedGitPreview?.isPending ?? false)),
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
