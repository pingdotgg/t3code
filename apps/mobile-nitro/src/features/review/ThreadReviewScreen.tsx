import { useAtom, useAtomValue } from "@effect/atom-react";
import { deriveThreadCheckpointSummaries } from "@t3tools/client-runtime/state/thread-checkpoints";
import {
  reviewCommentUpdates,
  retryReviewCheckout,
  reviewGitRepository,
  reviewGitSectionState,
  reviewRepositoryPathAtom,
  reviewSectionForRepository,
} from "@t3tools/client-runtime/state/review";
import { reviewTurnDiffText } from "@t3tools/client-runtime/state/thread-repositories";
import { buildCheckpointDiffTargets } from "@t3tools/client-runtime/state/threads";
import {
  branchChangesStatusRevision,
  revisionedQuery,
  workingTreeStatusRevision,
} from "@t3tools/client-runtime/state/revisionedQuery";
import type { EnvironmentId, ScopedThreadRef, ThreadId, VcsStatusResult } from "@t3tools/contracts";
import {
  buildReviewCommentTarget,
  formatReviewSelectedRangeLabel,
  getSelectedReviewCommentLines,
} from "@t3tools/shared/reviewCommentFormat";
import { AsyncResult } from "effect/reactivity";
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
import { reviewCheckoutAtom, reviewEnvironment } from "../../state/review.ts";
import { vcsEnvironment } from "../../state/vcs.ts";
import {
  addReviewComment,
  pendingReviewCommentsAtom,
  updateReviewComments,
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
  resolveReviewSelectedSectionId,
  reviewDefaultSectionFor,
} from "./reviewModel.ts";
import { useFloatingBottom } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";

/**
 * A git preview of the selected checkout, or nothing while it cannot be read. It follows Git
 * status too: a checkout, pull or reset outside a turn moves no workspace mutation id.
 */
function useGitPreview(
  environmentId: EnvironmentId,
  cwd: string | null,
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
          reviewEnvironment.diffPreview({ environmentId, input: { cwd, sourceKind } }),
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
  const threadRef = useMemo<ScopedThreadRef>(
    () => ({ environmentId, threadId }),
    [environmentId, threadId],
  );
  const { thread, cwd, project, worktreePath, projectName } = useThreadWorkspace(threadRef);
  const access = useFilesystemReadAccess(environmentId);
  const [savedPath, selectGitRepository] = useAtom(reviewRepositoryPathAtom(threadRef));
  const checkout = useAtomValue(
    reviewCheckoutAtom(
      {
        environmentId,
        threadId,
        projectId: project?.id ?? null,
        cwd,
        worktreePath,
        tracksFolders: (project?.trackedFolders?.length ?? 0) > 0,
      },
      access.canReadFiles,
    ),
  );
  const gitRepository = reviewGitRepository({
    checkout: access.canReadFiles ? checkout : null,
    threadCwd: cwd,
    threadName: projectName,
    savedPath,
  });
  const gitCwd = access.canReadFiles ? gitRepository.cwd : null;
  const statusResult = useOptionalAtomValue(
    gitCwd === null ? null : vcsEnvironment.status({ environmentId, input: { cwd: gitCwd } }),
  );
  const status = statusResult === null ? null : AsyncResult.getOrElse(statusResult, () => null);
  const workingTree = useGitPreview(environmentId, gitCwd, "working-tree", status);
  const branch = useGitPreview(environmentId, gitCwd, "branch-range", status);
  const previewFor = (kind: ReviewGitSectionKind) =>
    kind === "working-tree" ? workingTree : branch;
  const gitSections = [workingTree, branch].flatMap(
    ({ result }) =>
      AsyncResult.getOrElse(result ?? AsyncResult.initial(), () => null)?.sources ?? [],
  );
  const gitState = (kind: ReviewGitSectionKind) => {
    const { result } = previewFor(kind);
    return reviewGitSectionState(gitRepository, access, {
      isPending: result?._tag === "Initial" || result?.waiting === true,
      failed: result?._tag === "Failure",
      empty: result?._tag === "Success" && result.value.sources.length === 0,
    });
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
      : baseSection && reviewSectionForRepository(baseSection, gitRepository);
  const sectionKey = `${cwd ?? ""}:${section?.id ?? "none"}`;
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
  const records = useMemo(() => pending.map((comment) => comment.record), [pending]);
  const recovery = useMemo(
    () =>
      cwd && sectionId && records.length > 0 && parsed.kind === "files"
        ? reviewCommentUpdates(sectionId, records, parsed.files, { rootCwd: cwd })
        : null,
    [cwd, sectionId, records, parsed],
  );
  // Pending comments live in an app atom; a refreshed diff moves the lines they quote.
  useEffect(() => {
    if (sectionId === undefined || parsed.kind !== "files") return;
    const moved = reviewCommentUpdates(sectionId, records, parsed.files);
    if (moved) updateReviewComments(threadRef, moved);
  }, [parsed, sectionId, threadRef, records]);
  const comments = useMemo(
    () =>
      pending
        .filter(
          (comment) =>
            comment.record.sectionId === section?.id && comment.record.text.trim().length > 0,
        )
        .map(inlineReviewComment),
    [pending, section?.id],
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
      filePath: target.filePath,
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
    if (pendingRange !== null && pendingRange.filePath === target.filePath) {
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
            if (gitRepository.failure) return formatQueryError(gitRepository.failure.cause);
            const { result } = previewFor(section.kind);
            return result?._tag === "Failure" ? formatQueryError(result.cause) : section.error;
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
          : loading || (section === null && access.isPending)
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

  const refresh = () => {
    if (section?.kind === "turn") {
      if (turnAtom !== null) appAtomRegistry.refresh(turnAtom);
      return;
    }
    retryReviewCheckout(appAtomRegistry, gitRepository);
    if (gitRepository.failure) return;
    const { atom } = section === null ? branch : previewFor(section.kind);
    if (atom !== null) appAtomRegistry.refresh(atom);
  };

  const commentCount = pending.length;
  const showRepositories =
    access.canReadFiles && section?.kind !== "turn" && gitRepository.options.length > 0;
  const subtitle = [
    showRepositories ? gitRepository.selected?.name : null,
    showRepositories && section?.kind === "working-tree" ? null : section?.subtitle,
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
          text: baseSection?.title ?? m(msg("Review changes")),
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
        filters={{
          items: [
            ...baseSections.map((option) => ({
              id: option.id,
              title: option.title,
              ...(option.subtitle ? { subtitle: option.subtitle } : {}),
              group: m(msg({ context: "menu section, diff selection" })`Diff`),
              on: option.id === selectedId,
            })),
            ...(showRepositories
              ? gitRepository.options.map((option) => ({
                  id: `repository:${option.repositoryPath ?? "."}`,
                  title: option.name,
                  group: m(msg("Repository")),
                  on: option.repositoryPath === gitRepository.selected?.repositoryPath,
                }))
              : []),
            ...(showRepositories && gitRepository.listingFailure && !gitRepository.failure
              ? [
                  {
                    id: "retry-repositories",
                    title: m(msg("Retry")),
                    subtitle: formatQueryError(gitRepository.listingFailure.cause),
                    group: m(msg("Repository")),
                    on: false,
                    systemImage: "arrow.clockwise",
                  },
                ]
              : []),
            ...(recovery && cwd
              ? [
                  {
                    id: "recover-comments",
                    title: m(msg("Attach matching comments to this checkout")),
                    subtitle: cwd,
                    group: m(msg({ context: "menu section, diff selection" })`Diff`),
                    on: false,
                  },
                ]
              : []),
            {
              id: "word-wrap",
              title: m(msg("Word wrap")),
              group: m(msg({ context: "menu section, display options" })`View`),
              on: wordWrap,
            },
          ],
          onSelect: (id) => {
            if (id === "recover-comments" && recovery)
              return updateReviewComments(threadRef, recovery);
            if (id === "retry-repositories")
              return retryReviewCheckout(appAtomRegistry, gitRepository);
            if (id === "word-wrap") return setWordWrap((wrap) => !wrap);
            const repository = gitRepository.options.find(
              (option) => `repository:${option.repositoryPath ?? "."}` === id,
            );
            if (repository) {
              clearSelection();
              selectGitRepository(repository.repositoryPath);
              return;
            }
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
      {empty ? (
        <View layout={{ paddingTop: insets.top }}>
          <ListMessage
            {...empty}
            {...(section?.kind !== "turn" && gitRepository.failure
              ? { actionLabel: m(msg("Retry")), onAction: refresh }
              : {})}
          />
        </View>
      ) : (
        <ReviewDiffView
          data={data}
          contentResetKey={sectionKey}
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
