import { useAtomValue } from "@effect/atom-react";
import {
  type FileDiffFoldChoices,
  isFileDiffCollapsed,
  withFileDiffFold,
} from "@t3tools/client-runtime/pull-request-diff-fold";
import {
  pullRequestReviewKey,
  reviewDraftReplacement,
} from "@t3tools/client-runtime/pull-request-review-drafts";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { isTestChangedFile } from "@t3tools/shared/changedFileKind";
import {
  parsePullRequestAnchor,
  pullRequestDiffPathMatches,
  resolvePullRequestAnchorRange,
} from "@t3tools/shared/pullRequestAnchor";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Platform } from "nitro-ui-core";
import { View } from "nitro-ui-renderer";

import { m as mNow, useLocale, useMessages } from "../../i18n/messages.ts";
import { usePullRefresh } from "../../lib/usePullRefresh.ts";
import {
  SplitInspector,
  type SplitInspectorConfig,
  useCanUseSplitInspector,
  useOptionalSplitView,
} from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { pullRequests } from "../../state/forge.ts";
import { usePullRequestReviewDraft } from "../../state/pullRequestReviewDrafts.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { preferencesAtom } from "../../state/preferences.ts";
import { useTheme } from "../../ui/theme.ts";
import { alert, chooseOption } from "../../ui/uikit.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { getCachedNativeReviewDiffData } from "../review/nativeReviewDiffAdapter.ts";
import { type ReviewDiffHandle, ReviewDiffView } from "../review/ReviewDiffView.tsx";
import {
  pullRequestTarget,
  usePullRequestDiff,
  usePullRequestFilesViewed,
  withoutTestFiles,
} from "./pullRequestDiff.ts";
import { PullRequestFilesScreen } from "./PullRequestFilesScreen.tsx";
import { guideFocusedRows } from "@t3tools/client-runtime/review-guide-tour";
import { annotatePullRequestDiff, reviewPosition } from "./pullRequestDiffComments.ts";
import { usePullRequestPermissions } from "./pullRequestPermissions.ts";

/** apps/mobile's PullRequestFile route: the whole diff in the native surface, opened at `path`. */
export function PullRequestDiffScreen() {
  const theme = useTheme();
  const m = useMessages();
  const locale = useLocale();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["PullRequestDiff"];
  const pullRequest = pullRequestTarget(params);
  const detail = AsyncResult.getOrElse(useAtomValue(pullRequests.detail(pullRequest)), () => null);
  const activity = AsyncResult.getOrElse(
    useAtomValue(pullRequests.activity(pullRequest)),
    () => null,
  );
  const permissions = usePullRequestPermissions(params.environmentId, detail);
  const reviewDraft = usePullRequestReviewDraft(params);
  const diff = usePullRequestDiff(params);
  const viewed = usePullRequestFilesViewed(params, detail);
  const [hideTests, setHideTests] = useState(false);
  const defaultWordWrap = useAtomValue(preferencesAtom, (p) => p.codeWordBreak);
  const [wordWrapOverride, setWordWrapOverride] = useState<boolean | null>(null);
  const wordWrap = wordWrapOverride ?? defaultWordWrap;
  const setWordWrap = (update: (current: boolean) => boolean) =>
    setWordWrapOverride((current) => update(current ?? defaultWordWrap));
  const [folds, setFolds] = useState<FileDiffFoldChoices>(() => new Map());
  // The file the diff was opened at stays open, even if its Viewed mark loads late, until marked here.
  const [markedTargetId, setMarkedTargetId] = useState<string | null>(null);
  // The head the shown diff was read at; line comments anchor to it, as in apps/mobile.
  const scopeKey = pullRequestReviewKey(params);
  const [diffHead, setDiffHead] = useState({ scopeKey, sha: detail?.headSha ?? null });
  if (diffHead.scopeKey !== scopeKey) {
    setDiffHead({ scopeKey, sha: detail?.headSha ?? null });
    setFolds(new Map());
    setMarkedTargetId(null);
  } else if (diffHead.sha === null && detail?.headSha) {
    setDiffHead({ scopeKey, sha: detail.headSha });
  }
  const staleDiff = Boolean(diffHead.sha && detail?.headSha && diffHead.sha !== detail.headSha);
  const parsed = withoutTestFiles(diff.parsed, hideTests);
  const baseData = useMemo(
    () => getCachedNativeReviewDiffData({ parsedDiff: parsed, locale, resolve: m }),
    [parsed, locale, m],
  );
  const reviewThreads = activity?.reviewThreads;
  const data = useMemo(
    () =>
      annotatePullRequestDiff(
        baseData,
        staleDiff ? [] : (reviewThreads ?? []),
        reviewDraft.draft.comments,
        diffHead.sha ?? undefined,
        m,
      ),
    [baseData, staleDiff, reviewThreads, reviewDraft.draft.comments, diffHead.sha, m],
  );
  const handle = useRef<ReviewDiffHandle | null>(null);
  const { draftId: replacingDraftId, resetOnReload } = reviewDraftReplacement(
    reviewDraft.draft,
    reviewDraft.ready ? diffHead.sha : null,
    params.replacingDraftId,
  );
  const canCommentOnDiff =
    permissions.canInlineComment && !staleDiff && !diff.pending && diff.error === null;

  const reload = async () => {
    if (resetOnReload) navigation.setParams(resetOnReload);
    // The host keeps each file's revision for a while and would answer a changed file as viewed.
    await runAtomCommand(
      appAtomRegistry,
      pullRequests.invalidate,
      { environmentId: pullRequest.environmentId, input: { reference: pullRequest.input } },
      { reportFailure: false },
    );
    const refreshed = diff.refresh();
    appAtomRegistry.refresh(pullRequests.activity(pullRequest));
    // Set with the diff refresh, not before it: until then the old rows are still on screen and
    // must stay marked stale so a tap cannot anchor a comment to them under the new head.
    const head = AsyncResult.getOrElse(
      appAtomRegistry.get(pullRequests.detail(pullRequest)),
      () => null,
    )?.headSha;
    setDiffHead({ scopeKey, sha: head ?? null });
    await refreshed;
  };
  const pull = usePullRefresh(reload);
  const commentOnLine = (rowId: string) => {
    const row = data.rows.find((entry) => entry.id === rowId);
    const file = data.files.find((entry) => entry.id === row?.fileId);
    if (row === undefined || file === undefined || diffHead.sha === null) return;
    if (staleDiff) {
      alert(
        mNow(msg("The branch changed")),
        mNow(msg("Reload the changes before adding line comments.")),
      );
      return;
    }
    if (!canCommentOnDiff) return;
    const position = reviewPosition(row);
    if (position === null) return;
    const oldPath =
      parsed.kind === "files"
        ? parsed.files.find((entry) => entry.id === file.id)?.previousPath
        : null;
    navigation.push("PullRequestInlineComment", {
      ...params,
      ...(replacingDraftId ? { draftId: replacingDraftId } : {}),
      path: file.path,
      ...(oldPath ? { oldPath } : {}),
      position,
      headSha: diffHead.sha,
      code: row.content ?? "",
    });
  };
  const openComment = (commentId: string) => {
    if (commentId.startsWith("discussion:"))
      navigation.push("PullRequestDiscussion", {
        ...params,
        discussionId: commentId.slice("discussion:".length),
      });
    if (commentId.startsWith("draft:")) {
      const draft = reviewDraft.draft.comments.find(
        (entry) => entry.id === commentId.slice("draft:".length),
      );
      if (draft)
        navigation.push("PullRequestInlineComment", { ...params, ...draft, draftId: draft.id });
    }
  };

  // Other screens open files with the link's params spread in; only the link's own entry follows it.
  const linkUrl = params.path === "" ? params.navigationUrl : undefined;
  const linkAnchor = useMemo(() => {
    const anchor = parsePullRequestAnchor(linkUrl);
    return anchor?.kind === "diff" ? anchor : null;
  }, [linkUrl]);
  const linkPath = useMemo(
    () =>
      linkAnchor !== null && diff.parsed.kind === "files"
        ? diff.parsed.files.find((file) => pullRequestDiffPathMatches(linkAnchor.digest, file.path))
            ?.path
        : undefined,
    [linkAnchor, diff.parsed],
  );
  const targetPath = linkPath ?? (params.path || null);
  const target = targetPath ? data.files.find((file) => file.path === targetPath) : undefined;
  const heldOpenId = target?.id === markedTargetId ? null : target?.id;
  const needsTargetPage =
    targetPath === null
      ? linkAnchor !== null
      : target === undefined && !(hideTests && isTestChangedFile(targetPath));
  const { loadMore } = diff;
  // The opened file may sit on a later page. With no file shown (every loaded file is a hidden
  // test), the empty state has no scroll to load more from.
  const needsNextPage = needsTargetPage || data.files.length === 0;
  useEffect(() => {
    if (needsNextPage) loadMore();
  }, [loadMore, needsNextPage]);
  const viewedIds = data.files.filter((file) => viewed.isViewed(file.path)).map((file) => file.id);
  const startsFolded = useAtomValue(preferencesAtom, (p) => p.diffFilesCollapsed);
  const collapsedIds = data.files
    .filter((file) =>
      isFileDiffCollapsed(
        file.id,
        null,
        folds,
        file.id !== heldOpenId && (startsFolded || viewedIds.includes(file.id)),
      ),
    )
    .map((file) => file.id);
  const linkRange = linkAnchor?.range ?? null;
  const focusedRowIds = useMemo(() => {
    const range =
      linkRange &&
      resolvePullRequestAnchorRange(linkRange, (line) =>
        data.rows.some(
          (row) =>
            row.fileId === target?.id && row.change === "delete" && row.oldLineNumber === line,
        ),
      );
    const focus =
      params.focus ??
      (range
        ? {
            side: range.side === "left" ? ("old" as const) : ("new" as const),
            start: range.start,
            end: range.end,
            endSide: range.endSide === "left" ? ("old" as const) : ("new" as const),
          }
        : undefined);
    return guideFocusedRows(data.rows, target?.id, focus).map((row) => row.id);
  }, [data.rows, target?.id, params.focus, linkRange]);
  // Android counts only the rows it draws, iOS every row.
  const focusIndex = (() => {
    const firstFocusedRowId = focusedRowIds[0];
    if (firstFocusedRowId === undefined) return -1;
    if (Platform.OS !== "android")
      return data.rows.findIndex((row) => row.id === firstFocusedRowId);
    const collapsed = new Set(collapsedIds);
    return data.rows
      .filter((row) => row.kind === "file" || !collapsed.has(row.fileId ?? ""))
      .findIndex((row) => row.id === firstFocusedRowId);
  })();
  // Native scrolls to its first row again whenever rows or folds change, so it is dropped once the
  // reader scrolls away from where it was shown, or picks, folds or marks a file.
  const [focusShown, setFocusShown] = useState(false);
  const shownFirstRow = useRef(-1);
  const dropFocusOnScroll = (first: number, last: number) => {
    if (focusShown || focusIndex < 0) return;
    const row = data.rows.findIndex((entry) => entry.id === focusedRowIds[0]);
    if (shownFirstRow.current >= 0) setFocusShown(first !== shownFirstRow.current);
    else if (row >= first && row <= last) shownFirstRow.current = first;
  };

  const loadMoreNearEnd = (fileId: string | null) => {
    const index = data.files.findIndex((file) => file.id === fileId);
    if (index >= data.files.length - 3) diff.loadMore();
  };
  const canUseInspector = useCanUseSplitInspector();
  const split = useOptionalSplitView();
  const [selectedFileId, setSelectedFileId] = useState<string | null>(null);
  const scrollToChangedFile = (fileId: string) => {
    setSelectedFileId(fileId);
    setFocusShown(true);
    setFolds((current) => withFileDiffFold(current, fileId, false));
    handle.current?.scrollToFile(fileId);
  };
  const jumpToFile = () => {
    if (canUseInspector && split !== null && data.files.length > 0) {
      if (split.isInspectorVisible) split.hideInspector();
      else split.showInspector();
      return;
    }
    void chooseOption(
      mNow(msg("Jump to file")),
      data.files.map((file) => ({
        title: `${file.path}  +${file.additions} −${file.deletions}`,
        selected: viewedIds.includes(file.id),
      })),
    ).then((index) => {
      const file = data.files[index];
      if (file === undefined) return;
      scrollToChangedFile(file.id);
    });
  };
  const inspectorConfig: SplitInspectorConfig | null = !canUseInspector
    ? null
    : {
        active: "files",
        ...(data.files.length > 0 ? { revealKey: scopeKey } : {}),
        revision: `${scopeKey}:${hideTests}:${diff.pending}:${diff.nextCursor}:${data.files.map((file) => file.id).join(",")}:${viewedIds.join(",")}:${selectedFileId ?? target?.id ?? ""}`,
        panes: [
          {
            key: "files",
            title: m(msg("Files changed")),
            render: () => (
              <PullRequestFilesScreen
                inspector={{
                  params,
                  diff: { ...diff, refresh: reload },
                  selectedPath:
                    data.files.find((file) => file.id === selectedFileId)?.path ??
                    target?.path ??
                    null,
                  onSelectPath: (path) => {
                    const file = data.files.find((entry) => entry.path === path);
                    if (file) scrollToChangedFile(file.id);
                  },
                  hideTests,
                  onToggleHideTests: () => setHideTests((hide) => !hide),
                }}
              />
            ),
          },
        ],
      };

  const empty =
    data.rows.length === 0
      ? diff.error
        ? {
            icon: "exclamationmark.triangle",
            title: m(msg("Couldn't load changes")),
            detail: diff.error,
          }
        : diff.pending
          ? { icon: "ellipsis", title: m(msg("Loading changes")), detail: "" }
          : { icon: "doc", title: m(msg("No text changes")), detail: "" }
      : null;
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.codeBackground }}>
      {canUseInspector ? <SplitInspector config={inspectorConfig} /> : null}
      <NavigationBar
        {...(staleDiff || replacingDraftId
          ? {
              title: {
                text: m(msg`#${{ number: params.number }} changes`),
                subtitle: staleDiff
                  ? m(msg("Branch changed · Reload to comment"))
                  : m(msg("Tap a line to move the draft")),
              },
            }
          : {})}
        actions={{
          items: [
            ...(staleDiff
              ? [{ id: "reload", title: m(msg("Reload changes")), systemImage: "arrow.clockwise" }]
              : []),
            { id: "files", title: m(msg("Jump to file")), systemImage: "list.bullet" },
          ],
          onSelect: (id) => (id === "reload" ? void reload() : jumpToFile()),
        }}
        filters={{
          items: [
            {
              id: "hide-tests",
              title: m(msg("Hide test files")),
              group: m(msg("Files")),
              on: hideTests,
            },
            {
              id: "word-wrap",
              title: m(msg("Word wrap")),
              group: m(msg({ context: "menu section, display options" })`View`),
              on: wordWrap,
            },
          ],
          onSelect: (id) => {
            if (id === "hide-tests") setHideTests((hide) => !hide);
            else setWordWrap((wrap) => !wrap);
          },
        }}
      />
      {empty ? (
        <ListMessage {...empty} />
      ) : (
        <ReviewDiffView
          data={data}
          contentResetKey={`pr:${params.repository}:${params.number}:${hideTests}`}
          collapsedFileIds={collapsedIds}
          selectedRowIds={focusedRowIds}
          viewedFileIds={viewedIds}
          initialFileId={focusIndex >= 0 ? "" : (target?.id ?? "")}
          initialRowIndex={focusShown ? -1 : focusIndex}
          wordWrap={wordWrap}
          handle={handle}
          onVisibleFileChange={(fileId) => {
            if (fileId !== null) setSelectedFileId(fileId);
            loadMoreNearEnd(fileId);
          }}
          onVisibleRowRange={dropFocusOnScroll}
          onToggleFile={(fileId) => {
            if (focusIndex >= 0) setFocusShown(true);
            setFolds((current) =>
              withFileDiffFold(current, fileId, !collapsedIds.includes(fileId)),
            );
          }}
          {...(viewed.supported
            ? {
                onToggleViewedFile: (fileId: string) => {
                  const file = data.files.find((entry) => entry.id === fileId);
                  if (file === undefined || !viewed.canToggle) return;
                  if (focusIndex >= 0) setFocusShown(true);
                  // Marking a file viewed closes it, as on the host, and unmarking opens it again.
                  const opens = startsFolded && viewedIds.includes(fileId);
                  setFolds((current) =>
                    withFileDiffFold(current, fileId, opens ? false : undefined),
                  );
                  if (fileId === target?.id) setMarkedTargetId(fileId);
                  void viewed.toggle(file.path);
                },
              }
            : {})}
          onPressLine={commentOnLine}
          onToggleComment={openComment}
          refreshing={pull.refreshing}
          onPullToRefresh={pull.onRefresh}
        />
      )}
    </View>
  );
}
