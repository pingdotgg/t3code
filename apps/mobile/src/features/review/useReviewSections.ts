import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { resolveFilesystemReadAccess } from "@t3tools/client-runtime/state/filesystem";
import {
  branchChangesStatusRevision,
  revisionedQuery,
  workingTreeStatusRevision,
} from "@t3tools/client-runtime/state/revisionedQuery";
import { reviewGitSectionState } from "@t3tools/client-runtime/state/review";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { useContext, useMemo, useState } from "react";
import { msg, useMessages } from "gt-react-native";

import { deriveThreadCheckpointSummaries } from "@t3tools/client-runtime/state/thread-checkpoints";
import type {
  EnvironmentId,
  ReviewDiffPreviewResult,
  ReviewDiffPreviewSource,
  ThreadId,
} from "@t3tools/contracts";

import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useCheckpointDiff } from "../../state/queries";
import { useAtomCommand } from "../../state/use-atom-command";
import { type EnvironmentQueryView, useEnvironmentQuery } from "../../state/query";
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
  buildReviewGitSectionItems,
  buildReviewTurnSectionItems,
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
const GIT_SECTION_KINDS = ["working-tree", "branch-range"] as const;
type GitPreviewView = EnvironmentQueryView<ReviewDiffPreviewResult>;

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
  const refreshGitStatus = useAtomCommand(vcsEnvironment.refreshStatus);
  const [gitStatusRefreshError, setGitStatusRefreshError] = useState<string | null>(null);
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
  const { selectedThreadProject } = useThreadSelection();
  const atomRegistry = useContext(RegistryContext);
  const canReadGit =
    canReadFiles && enabled && environmentId !== undefined && selectedThreadCwd !== null;
  const gitStatus = useEnvironmentQuery(
    enabled && environmentId !== undefined && selectedThreadCwd !== null
      ? vcsEnvironment.status({ environmentId, input: { cwd: selectedThreadCwd } })
      : null,
  );
  const isNotRepository = gitStatus.data?.isRepo === false;
  const statusRevisionedPreview = (kind: ReviewGitSectionKind) => {
    if (!canReadGit) return null;
    const detail =
      kind === "working-tree"
        ? workingTreeStatusRevision(gitStatus.data)
        : branchChangesStatusRevision(gitStatus.data);
    return revisionedQuery(
      reviewEnvironment.diffPreview({
        environmentId,
        input: { cwd: selectedThreadCwd, sourceKind: kind },
      }),
      null,
      detail === undefined ? {} : { detail },
    );
  };
  const lastGitSections = useAtomValue(
    environmentId !== undefined && selectedThreadCwd !== null
      ? lastReviewGitSectionsAtom(environmentId, selectedThreadCwd)
      : NO_GIT_SECTIONS_ATOM,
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
  // Turns show their last answered diff; the selected turn's live query below overrides it.
  const turnSections = buildReviewTurnSectionItems({
    checkpoints: readyCheckpoints,
    turnDiffById: reviewTurnDiffsBySectionId(readyCheckpoints, lastTurnDiffs),
    ...(selectedThreadProject ? { rootName: selectedThreadProject.title } : {}),
    resolve: messages,
  });
  const buildSections = (previews: Partial<Record<ReviewGitSectionKind, GitPreviewView>>) => {
    const gitSections = GIT_SECTION_KINDS.flatMap((kind) => {
      const data = previews[kind]?.data;
      const sources =
        data && !data.incomplete ? data.sources : isNotRepository ? [] : lastGitSections;
      return sources.filter((source) => source.kind === kind);
    });
    const state = (kind: ReviewGitSectionKind) => {
      const preview = previews[kind];
      return reviewGitSectionState({
        isAccessPending: fileAccess.isPending,
        canRead: canReadGit,
        status: gitStatus.data,
        preview: preview
          ? { isPending: preview.isPending, isFailed: preview.error !== null }
          : null,
      });
    };
    return [
      ...turnSections,
      ...buildReviewGitSectionItems({
        gitSections: canReadFiles || fileAccess.isPending ? gitSections : [],
        gitSectionStates: {
          "working-tree": state("working-tree"),
          "branch-range": state("branch-range"),
        },
        resolve: messages,
      }),
    ];
  };
  // The selection is resolved before any diff is read, so only the shown section is fetched.
  // Its live answer keeps the section ids, as a readable Git section always stays listed.
  const candidateSections = buildSections({});
  const selectedSectionId = resolveReviewSelectedSectionId(
    candidateSections,
    reviewCache.selectedSectionId,
    defaultSection,
  );
  const selectedKind =
    candidateSections.find((section) => section.id === selectedSectionId)?.kind ?? null;
  const workingTreePreview = useEnvironmentQuery(
    selectedKind === "working-tree" ? statusRevisionedPreview("working-tree") : null,
  );
  const branchPreview = useEnvironmentQuery(
    selectedKind === "branch-range" ? statusRevisionedPreview("branch-range") : null,
  );
  const cachedSections =
    selectedKind === "working-tree"
      ? buildSections({ "working-tree": workingTreePreview })
      : selectedKind === "branch-range"
        ? buildSections({ "branch-range": branchPreview })
        : candidateSections;

  const activeCheckpoint =
    selectedSectionId === null ? null : (checkpointBySectionId.get(selectedSectionId) ?? null);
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
    if (environmentId !== undefined && selectedThreadCwd !== null) {
      const refreshedKinds =
        selectedSection?.kind === "working-tree" || selectedSection?.kind === "branch-range"
          ? [selectedSection.kind]
          : (["working-tree", "branch-range"] as const);
      for (const sourceKind of refreshedKinds) {
        reviewEnvironment.markDiffPreviewUserRefresh(atomRegistry, {
          environmentId,
          input: { cwd: selectedThreadCwd, sourceKind },
        });
      }
    }
    if (selectedGitPreview) {
      selectedGitPreview.refresh();
    } else if (environmentId !== undefined && selectedThreadCwd !== null) {
      // No Git section is listed; ask the server so a repository created since then shows up.
      const result = await refreshGitStatus({
        environmentId,
        input: { cwd: selectedThreadCwd, localOnly: true, omitResult: true },
      });
      setGitStatusRefreshError(
        AsyncResult.isFailure(result)
          ? (errorDisplayMessage(Cause.squash(result.cause), messages) ??
              messages(msg("Failed to refresh git status.")))
          : null,
      );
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
        : null) ??
      (selectedSection === null ? gitStatusRefreshError : null),
    isSelectedSectionPending:
      selectedSection?.kind === "turn"
        ? activeTurnDiff.isPending
        : (selectedGitPreview?.isPending ?? false),
    reviewSections,
    selectedSection,
    refreshSelectedSection,
    selectSection,
  };
}
