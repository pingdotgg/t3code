import { useAtomValue } from "@effect/atom-react";
import { deriveThreadCheckpointSummaries } from "@t3tools/client-runtime/state/thread-checkpoints";
import {
  repositoryInlineComment,
  resolveReviewRepository,
  resolveReviewSelectedSectionId,
  reviewDefaultSectionFor,
  reviewGitPreviewInput,
  reviewGitSectionId,
  reviewRepositoryDiscoveryVisibility,
  reviewRepositoryLabel,
} from "@t3tools/client-runtime/state/review-repositories";
import {
  repositoryFilePath,
  reviewTurnDiffText,
} from "@t3tools/client-runtime/state/thread-repositories";
import { buildCheckpointDiffTargets } from "@t3tools/client-runtime/state/threads";
import {
  branchChangesStatusRevision,
  revisionedQuery,
  workingTreeStatusRevision,
} from "@t3tools/client-runtime/state/revisionedQuery";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { VcsStatusResult } from "@t3tools/contracts/git";
import {
  buildReviewCommentTarget,
  formatReviewSelectedRangeLabel,
  getSelectedReviewCommentLines,
} from "@t3tools/shared/reviewCommentFormat";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, plural, part } from "gt-i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import { Platform } from "nitro-ui-core";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import {
  SplitInspector,
  type SplitInspectorConfig,
  useCanUseSplitInspector,
  useOptionalSplitView,
} from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { useFilesystemReadAccess } from "../../state/filesystem.ts";
import { formatQueryError } from "../../state/forge.ts";
import { useOptionalAtomValue } from "../../state/optionalAtom.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { reviewEnvironment } from "../../state/review.ts";
import { vcsEnvironment } from "../../state/vcs.ts";
import {
  addReviewComment,
  pendingReviewCommentsAtom,
  relocateReviewComments,
} from "../../state/reviewComments.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { preferencesAtom, readPreferences, savePreferences } from "../../state/preferences.ts";
import { useTheme } from "../../ui/theme.ts";
import { alert, chooseOption } from "../../ui/uikit.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { useThreadWorkspace } from "../files/threadWorkspace.ts";
import { ChangedFilesInspectorPane } from "./ChangedFilesInspectorPane.tsx";
import { getCachedNativeReviewDiffData } from "./nativeReviewDiffAdapter.ts";
import {
  EMPTY_REVIEW_COMMENT_SELECTION,
  inlineReviewComment,
  isSameReviewCommentSelectionScope,
  reviewCommentSelectionAtom,
} from "./reviewCommentSelection.ts";
import { type ReviewDiffHandle, ReviewDiffView } from "./ReviewDiffView.tsx";
import {
  applyReviewDiffMetadata,
  buildReviewSectionItems,
  getCachedReviewParsedDiff,
  getReadyReviewCheckpoints,
  getReviewSectionIdForCheckpoint,
  type ReviewGitSectionKind,
} from "./reviewModel.ts";
import { useFloatingBottom } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";

/**
 * A Git preview of the selected repository, or nothing while it cannot be read. It follows Git
 * status too: a checkout, pull or reset outside a turn moves no workspace mutation id.
 */
function useGitPreview(
  environmentId: EnvironmentId,
  cwd: string | null,
  repositoryPath: string,
  sourceKind: ReviewGitSectionKind,
  status: VcsStatusResult | null,
) {
  const detail =
    sourceKind === "working-tree"
      ? workingTreeStatusRevision(status)
      : branchChangesStatusRevision(status);
  const atom =
    cwd === null
      ? null
      : revisionedQuery(
          reviewEnvironment.diffPreview({
            environmentId,
            input: reviewGitPreviewInput(cwd, sourceKind, repositoryPath),
          }),
          null,
          detail === undefined ? {} : { detail },
        );
  return { atom, result: useOptionalAtomValue(atom) };
}

export interface ThreadReviewInspectorProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly onMaximize: () => void;
}

/**
 * apps/mobile's ReviewSheet for a thread: each turn's diff, its branch's changes and its
 * uncommitted files in the native diff. Tapping a line (or a long press, then the range's end)
 * comments on it; comments wait in the thread's next message.
 */
export function ThreadReviewScreen(props?: { readonly inspector?: ThreadReviewInspectorProps }) {
  const m = useMessages();
  const locale = useLocale();
  const theme = useTheme();
  const insets = useSafeArea("top", "left", "right");
  const selectionBarBottom = useFloatingBottom(12);
  const quoteBarBottom = useFloatingBottom(16);
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const routeParams = useRoute().params as DetailRoutes["ThreadReview"];
  const inspector = props?.inspector;
  const environmentId = inspector?.environmentId ?? routeParams.environmentId;
  const threadId = inspector?.threadId ?? routeParams.threadId;
  const canUseInspector = useCanUseSplitInspector() && inspector === undefined;
  const split = useOptionalSplitView();
  const [threadRef] = useState<ScopedThreadRef>(() => ({
    environmentId,
    threadId,
  }));
  const { thread, cwd, projectName } = useThreadWorkspace(threadRef);
  const access = useFilesystemReadAccess(environmentId);
  const [requestedCwd, setRequestedCwd] = useState<string>();
  const discoveryAtom =
    access.canReadFiles && cwd !== null
      ? reviewEnvironment.repositories({ environmentId, input: { cwd } })
      : null;
  const discovery = useOptionalAtomValue(discoveryAtom);
  const {
    repositories,
    selectedRepository,
    repositoryMissing,
    repositoryPartial,
    repositoryUnresolved,
    repositoryPath,
    reviewCwd,
  } = resolveReviewRepository({
    threadCwd: cwd,
    requestedCwd,
    projectName,
    discovery: discovery === null ? null : AsyncResult.getOrElse(discovery, () => null),
    settledSuccess: discovery?._tag === "Success" && !discovery.waiting,
  });
  if (repositoryMissing) setRequestedCwd(undefined);
  const gitCwd = access.canReadFiles ? reviewCwd : null;
  const statusResult = useOptionalAtomValue(
    gitCwd === null ? null : vcsEnvironment.status({ environmentId, input: { cwd: gitCwd } }),
  );
  const status = statusResult === null ? null : AsyncResult.getOrElse(statusResult, () => null);
  const workingTree = useGitPreview(environmentId, gitCwd, repositoryPath, "working-tree", status);
  const branch = useGitPreview(environmentId, gitCwd, repositoryPath, "branch-range", status);
  const previewFor = (kind: ReviewGitSectionKind) =>
    kind === "working-tree" ? workingTree : branch;
  const gitSections = [workingTree, branch].flatMap(
    ({ result }) =>
      AsyncResult.getOrElse(result ?? AsyncResult.initial(), () => null)?.sources ?? [],
  );
  const gitState = (kind: ReviewGitSectionKind) => {
    if (access.isPending) return "loading" as const;
    const { result } = previewFor(kind);
    if (result === null) return null;
    if (result._tag === "Failure") return "failed" as const;
    return result._tag === "Initial" || result.waiting ? ("loading" as const) : null;
  };

  const checkpoints = useMemo(
    () =>
      getReadyReviewCheckpoints(
        thread === null ? [] : deriveThreadCheckpointSummaries(thread.projection),
      ),
    [thread],
  );
  // A file link's Open diff names a turn and a file in it; the selection starts on that turn.
  const target = inspector === undefined ? routeParams : null;
  const [storedSectionId, setStoredSectionId] = useState<string | null>(() =>
    target?.turnCount === undefined
      ? null
      : getReviewSectionIdForCheckpoint({ checkpointTurnCount: target.turnCount }),
  );
  const baseSections = buildReviewSectionItems({
    repositoryPath,
    checkpoints,
    gitSections,
    turnDiffById: {},
    gitSectionStates: {
      "working-tree": gitState("working-tree"),
      "branch-range": gitState("branch-range"),
    },
    rootName: projectName,
    resolve: m,
  });
  const defaultSection = useAtomValue(preferencesAtom, (p) => p.reviewDefaultSection);
  const selectedId = resolveReviewSelectedSectionId(baseSections, storedSectionId, defaultSection);
  const checkpoint =
    checkpoints.find((item) => getReviewSectionIdForCheckpoint(item) === selectedId) ?? null;

  const turnAtom = useMemo(() => {
    const targets = buildCheckpointDiffTargets({
      environmentId,
      threadId,
      fromTurnCount: checkpoint === null ? null : Math.max(0, checkpoint.checkpointTurnCount - 1),
      toTurnCount: checkpoint?.checkpointTurnCount ?? null,
      ignoreWhitespace: false,
    });
    return targets.fullThread !== null
      ? orchestrationEnvironment.fullThreadDiff(targets.fullThread)
      : targets.turn !== null
        ? orchestrationEnvironment.turnDiff(targets.turn)
        : null;
  }, [checkpoint, environmentId, threadId]);
  const turnResult = useOptionalAtomValue(turnAtom);
  const turnDiff = turnResult === null ? null : AsyncResult.getOrElse(turnResult, () => null);
  const turnText = useMemo(
    () => (turnDiff === null ? null : reviewTurnDiffText(turnDiff)),
    [turnDiff],
  );

  const baseSection = baseSections.find((item) => item.id === selectedId) ?? null;
  const section =
    baseSection?.kind === "turn" && turnText !== null
      ? { ...baseSection, diff: turnText }
      : baseSection;
  const isTurn = section?.kind === "turn";
  const commentRepositoryPath = isTurn ? "" : repositoryPath;
  const sectionKey = `${(isTurn ? cwd : gitCwd) ?? ""}:${section?.id ?? "none"}`;
  const diffText = section?.diff;
  const files = section?.files;
  const truncated = section?.truncated;
  const source = section?.source;
  const parsed = useMemo(
    () =>
      applyReviewDiffMetadata(
        getCachedReviewParsedDiff(diffText, sectionKey, m, locale),
        {
          ...(files === undefined ? {} : { files }),
          ...(truncated === undefined ? {} : { truncated }),
          ...(source === undefined ? {} : { source }),
        },
        m,
      ),
    [diffText, files, truncated, source, sectionKey, m, locale],
  );
  const pending = useAtomValue(pendingReviewCommentsAtom(threadRef));
  const sectionId = section?.id;
  // Pending comments live in an app atom; a refreshed diff moves the lines they quote.
  useEffect(() => {
    if (sectionId === undefined || parsed.kind !== "files") return;
    relocateReviewComments(threadRef, sectionId, parsed.files, commentRepositoryPath);
  }, [parsed, sectionId, threadRef, commentRepositoryPath]);
  const comments = useMemo(
    () =>
      pending
        .filter(
          (comment) =>
            comment.record.sectionId === section?.id && comment.record.text.trim().length > 0,
        )
        .map((comment) =>
          repositoryInlineComment(inlineReviewComment(comment), commentRepositoryPath),
        ),
    [pending, section?.id, commentRepositoryPath],
  );
  const data = useMemo(
    () => getCachedNativeReviewDiffData({ parsedDiff: parsed, comments, locale, resolve: m }),
    [parsed, comments, locale, m],
  );

  const defaultWordWrap = useAtomValue(preferencesAtom, (p) => p.codeWordBreak);
  const [wordWrapOverride, setWordWrapOverride] = useState<boolean | null>(null);
  const wordWrap = wordWrapOverride ?? defaultWordWrap;
  const setWordWrap = (update: (current: boolean) => boolean) =>
    setWordWrapOverride((current) => update(current ?? defaultWordWrap));
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [collapsedComments, setCollapsedComments] = useState<ReadonlySet<string>>(new Set());
  // Like apps/mobile's review sheet, viewed marks are the reader's own and last for the screen.
  const [viewed, setViewed] = useState<ReadonlySet<string>>(new Set());
  const handle = useRef<ReviewDiffHandle | null>(null);

  const scope =
    section === null
      ? null
      : {
          key: JSON.stringify([environmentId, threadId, section.id]),
          content: section.source?.diffHash ?? section.diff,
        };
  const storedSelection = useAtomValue(reviewCommentSelectionAtom);
  const selection = isSameReviewCommentSelectionScope(storedSelection.scope, scope)
    ? storedSelection
    : EMPTY_REVIEW_COMMENT_SELECTION;
  const rangeTarget =
    selection.target !== null && selection.target.startIndex !== selection.target.endIndex
      ? selection.target
      : null;
  const selectedRowIds = rangeTarget
    ? getSelectedReviewCommentLines(rangeTarget).flatMap((line) => {
        const rowId = data.rowIdByCommentLineId.get(line.id);
        return rowId === undefined ? [] : [rowId];
      })
    : selection.pending
      ? [selection.pending.rowId]
      : [];
  const openComment = () => navigation.push("ThreadReviewComment", { ...threadRef });
  const clearSelection = () =>
    appAtomRegistry.set(reviewCommentSelectionAtom, EMPTY_REVIEW_COMMENT_SELECTION);
  const [quotedCount, setQuotedCount] = useState(0);
  useEffect(() => {
    if (quotedCount === 0) return;
    const timer = setTimeout(() => setQuotedCount(0), 2200);
    return () => clearTimeout(timer);
  }, [quotedCount]);
  const quoteRange = () => {
    if (rangeTarget === null) return;
    if (!addReviewComment(threadRef, rangeTarget, "")) {
      alert(
        m(msg("Too many context items")),
        m(msg("Remove some context from the draft and try again.")),
      );
      return;
    }
    clearSelection();
    setQuotedCount((count) => count + 1);
  };
  const quoteIcon = Platform.OS === "ios" ? "quote.bubble" : "text.bubble";

  const onPressLine = (rowId: string, gesture: "tap" | "longPress") => {
    if (section === null || scope === null) return;
    const target = data.commentTargetsByRowId.get(rowId);
    if (target === undefined) return;
    const base = {
      sectionId: section.id,
      sectionTitle: section.title,
      filePath: repositoryFilePath(commentRepositoryPath, target.filePath),
      lines: target.lines,
    };
    if (gesture === "longPress") {
      appAtomRegistry.set(reviewCommentSelectionAtom, {
        scope,
        target: null,
        pending: { ...base, lineIndex: target.lineIndex, rowId },
      });
      return;
    }
    const pendingRange = selection.pending;
    if (pendingRange !== null && pendingRange.filePath === base.filePath) {
      appAtomRegistry.set(reviewCommentSelectionAtom, {
        scope,
        target: buildReviewCommentTarget(pendingRange, pendingRange.lineIndex, target.lineIndex),
        pending: pendingRange,
      });
      return;
    }
    appAtomRegistry.set(reviewCommentSelectionAtom, {
      scope,
      target: { ...base, startIndex: target.lineIndex, endIndex: target.lineIndex },
      pending: null,
    });
    openComment();
  };

  const { showRecovery, showError } = reviewRepositoryDiscoveryVisibility(
    section,
    storedSectionId,
    repositoryUnresolved,
  );
  const discoveryError = !showError
    ? null
    : discovery?._tag === "Failure"
      ? formatQueryError(discovery.cause)
      : repositoryPartial
        ? m(msg("Repository discovery is incomplete."))
        : null;
  const loading =
    section?.kind === "turn"
      ? turnResult === null || turnResult._tag === "Initial" || turnResult.waiting
      : section !== null && (section.isLoading || access.isPending);
  const error =
    section?.kind === "turn"
      ? turnResult?._tag === "Failure"
        ? formatQueryError(turnResult.cause)
        : null
      : section !== null
        ? (() => {
            const { result } = previewFor(section.kind);
            return result?._tag === "Failure" ? formatQueryError(result.cause) : null;
          })()
        : !access.canReadFiles && !access.isPending
          ? (access.error ?? m(msg("This connection cannot read local diffs.")))
          : null;
  const empty =
    data.rows.length === 0
      ? error
        ? {
            icon: "exclamationmark.triangle",
            title: m(msg("Couldn't load changes")),
            detail: error,
          }
        : section === null && cwd === null
          ? { icon: "ellipsis", title: m(msg("Loading the thread's folder")), detail: "" }
          : loading ||
              (showRecovery && discovery?.waiting) ||
              (section === null && access.isPending)
            ? { icon: "ellipsis", title: m(msg("Loading changes")), detail: "" }
            : section === null
              ? { icon: "checkmark.circle", title: m(msg("No changes")), detail: "" }
              : {
                  icon: "checkmark.circle",
                  title:
                    section.kind === "working-tree"
                      ? m(msg("No uncommitted changes"))
                      : m(msg("No changes")),
                  detail: section.subtitle ?? "",
                }
      : null;

  const [selectedFileId, setSelectedFileId] = useState<string | null>(null);
  const scrollToChangedFile = (fileId: string) => {
    setSelectedFileId(fileId);
    setCollapsed((current) => {
      const next = new Set(current);
      next.delete(fileId);
      return next;
    });
    handle.current?.scrollToFile(fileId);
  };
  const jumpToFile = () => {
    if (canUseInspector && split !== null && data.files.length > 0) {
      if (split.isInspectorVisible) split.hideInspector();
      else split.showInspector();
      return;
    }
    void chooseOption(
      m(msg("Jump to file")),
      data.files.map((file) => ({
        title: `${file.path}  +${file.additions} −${file.deletions}`,
        selected: viewed.has(file.id),
      })),
    ).then((index) => {
      const file = data.files[index];
      if (file === undefined) return;
      scrollToChangedFile(file.id);
    });
  };
  const filesRevision = `${sectionKey}:${data.files.length}:${viewed.size}:${selectedFileId ?? ""}`;
  const inspectorConfig: SplitInspectorConfig | null =
    !canUseInspector || data.files.length === 0
      ? null
      : {
          active: "changes",
          revealKey: `${environmentId}:${threadId}`,
          revision: filesRevision,
          panes: [
            {
              key: "changes",
              title: m(msg("Changed files")),
              render: () => (
                <ChangedFilesInspectorPane
                  files={data.files}
                  viewedIds={viewed}
                  selectedFileId={selectedFileId}
                  onSelectFile={scrollToChangedFile}
                />
              ),
            },
          ],
        };

  const selectRepository = (repository: typeof selectedRepository) => {
    if (repository && repository.cwd === (requestedCwd ?? cwd) && !isTurn) return;
    clearSelection();
    setRequestedCwd(repository?.path ? repository.cwd : undefined);
    setStoredSectionId(
      defaultSection === "latest-turn"
        ? reviewGitSectionId("branch-range", repository?.path)
        : null,
    );
  };
  const refresh = () => {
    if (discoveryAtom !== null) appAtomRegistry.refresh(discoveryAtom);
    if (section?.kind === "turn") {
      if (turnAtom !== null) appAtomRegistry.refresh(turnAtom);
      return;
    }
    const { atom } = section === null ? branch : previewFor(section.kind);
    if (atom !== null) appAtomRegistry.refresh(atom);
  };

  const commentCount = pending.length;
  const subtitle = [
    repositories.length > 1 && !isTurn && selectedRepository
      ? reviewRepositoryLabel(selectedRepository)
      : null,
    section?.subtitle,
    commentCount > 0
      ? m(
          msg`${plural({ count: commentCount }, { one: part`${{ count: commentCount }} comment`, other: part`${{ count: commentCount }} comments` })}`,
        )
      : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const selectionTitle = rangeTarget
    ? m(msg`Comment on ${{ range: formatReviewSelectedRangeLabel(rangeTarget) }}`)
    : selection.pending
      ? m(msg("Select range end"))
      : null;

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.codeBackground }}>
      {canUseInspector ? <SplitInspector config={inspectorConfig} /> : null}
      <NavigationBar
        title={{
          text: section?.title ?? m(msg("Review changes")),
          ...(subtitle ? { subtitle } : {}),
        }}
        actions={{
          items:
            inspector === undefined
              ? [{ id: "files", title: m(msg("Jump to file")), systemImage: "list.bullet" }]
              : [
                  {
                    id: "maximize",
                    title: m(msg("Expand")),
                    systemImage: "arrow.up.left.and.arrow.down.right",
                  },
                ],
          onSelect: (id) => {
            if (id === "maximize") inspector?.onMaximize();
            else jumpToFile();
          },
        }}
        androidMenuButtons
        menus={
          repositories.length > 1
            ? [
                {
                  id: "repository",
                  title: m(msg("Select Git repository")),
                  icon: "folder",
                  items: repositories.map((repo) => ({
                    id: repo.cwd,
                    title: reviewRepositoryLabel(repo),
                    subtitle: repo.path || m(msg("Workspace repository")),
                    icon: "folder",
                    selected: repo.cwd === selectedRepository?.cwd,
                    onPress: () => selectRepository(repo),
                  })),
                },
              ]
            : []
        }
        filters={{
          items: [
            ...baseSections.map((option) => ({
              id: option.id,
              title: option.title,
              ...(option.subtitle ? { subtitle: option.subtitle } : {}),
              group: m(msg({ context: "menu section, diff selection" })`Diff`),
              on: option.id === selectedId,
            })),
            {
              id: "word-wrap",
              title: m(msg("Word wrap")),
              group: m(msg({ context: "menu section, display options" })`View`),
              on: wordWrap,
            },
          ],
          onSelect: (id) => {
            if (id === "word-wrap") return setWordWrap((wrap) => !wrap);
            if (baseSections.some((option) => option.id === id)) {
              clearSelection();
              setStoredSectionId(id);
              const reviewDefaultSection = reviewDefaultSectionFor(baseSections, id);
              if (
                reviewDefaultSection !== null &&
                readPreferences().reviewDefaultSection !== reviewDefaultSection
              ) {
                void savePreferences({ reviewDefaultSection });
              }
            }
          },
        }}
      />
      {discoveryError ? (
        <View layout={{ gap: 8, padding: 12, paddingTop: insets.top + 12 }}>
          <Text fontSize={14} color={theme.secondary}>
            {discoveryError}
          </Text>
          {showRecovery ? (
            <Button
              compact
              tone="secondary"
              label={m(msg("Review the thread's repository"))}
              onPress={() => selectRepository(undefined)}
            />
          ) : null}
          <Button compact tone="text" label={m(msg("Retry"))} onPress={refresh} />
        </View>
      ) : null}
      {empty && discoveryError && !section ? null : empty ? (
        <ListMessage
          {...empty}
          {...(!loading && !discoveryError && discoveryAtom !== null
            ? { actionLabel: m(msg("Refresh current diff")), onAction: refresh }
            : {})}
        />
      ) : (
        <ReviewDiffView
          data={data}
          contentResetKey={sectionKey}
          hasHeader={discoveryError !== null}
          initialFileId={
            target?.path !== undefined &&
            target.turnCount !== undefined &&
            section?.id ===
              getReviewSectionIdForCheckpoint({ checkpointTurnCount: target.turnCount })
              ? data.files.find((file) => file.path === target.path)?.id
              : undefined
          }
          collapsedFileIds={[...collapsed]}
          viewedFileIds={[...viewed]}
          selectedRowIds={selectedRowIds}
          collapsedCommentIds={[...collapsedComments]}
          wordWrap={wordWrap}
          extraBottomInset={selectionTitle !== null ? 80 : 0}
          handle={handle}
          refreshing={loading}
          onPressLine={onPressLine}
          onToggleComment={(commentId) =>
            setCollapsedComments((current) => toggled(current, commentId))
          }
          onToggleFile={(fileId) => setCollapsed((current) => toggled(current, fileId))}
          onToggleViewedFile={(fileId) => {
            const marking = !viewed.has(fileId);
            setViewed((current) => toggled(current, fileId));
            // Marking a file viewed closes it; unmarking opens it again.
            setCollapsed((current) =>
              marking === current.has(fileId) ? current : toggled(current, fileId),
            );
          }}
          onPullToRefresh={refresh}
        />
      )}
      {selectionTitle === null ? null : (
        <View
          layout={{
            position: "absolute",
            left: insets.left + 16,
            right: insets.right + 16,
            bottom: selectionBarBottom,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingLeft: 16,
            paddingRight: 8,
            paddingTop: 8,
            paddingBottom: 8,
          }}
          style={{ background: theme.groupedCard, cornerRadius: 28 }}
        >
          <Text
            fontSize={15}
            fontWeight="medium"
            color={theme.foreground}
            numberOfLines={1}
            iosRenderer="core-text"
            layout={{ flex: 1 }}
          >
            {selectionTitle}
          </Text>
          {rangeTarget ? (
            <>
              <Button
                label={m(msg({ context: "verb, quotes selected code into the prompt" })`Quote`)}
                icon={quoteIcon}
                tone="primary"
                compact
                onPress={quoteRange}
              />
              <Button
                label={m(msg({ context: "verb, submit button" })`Comment`)}
                icon="text.bubble"
                tone="secondary"
                compact
                onPress={openComment}
              />
            </>
          ) : null}
          <Pressable
            onPress={clearSelection}
            accessibilityTitle={m(msg("Clear line selection"))}
            layout={{ width: 40, height: 40, alignItems: "center", justifyContent: "center" }}
          >
            <Icon name="xmark" size={15} color={theme.secondary} />
          </Pressable>
        </View>
      )}
      {selectionTitle === null && quotedCount > 0 ? (
        <View
          layout={{
            position: "absolute",
            left: insets.left + 24,
            right: insets.right + 24,
            bottom: quoteBarBottom,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: 8,
            paddingLeft: 16,
            paddingRight: 16,
            paddingTop: 10,
            paddingBottom: 10,
          }}
          style={{ background: theme.groupedCard, cornerRadius: 22 }}
        >
          <Icon name="checkmark.circle" size={16} color={theme.foreground} />
          <Text fontSize={14} fontWeight="medium" color={theme.foreground} iosRenderer="label">
            {m(msg("Quoted in draft"))}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function toggled(set: ReadonlySet<string>, id: string): ReadonlySet<string> {
  const next = new Set(set);
  if (!next.delete(id)) next.add(id);
  return next;
}
