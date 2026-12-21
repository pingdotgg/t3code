import { useAtomValue } from "@effect/atom-react";
import {
  pullRequestReviewKey,
  reviewDraftReplacement,
} from "@t3tools/client-runtime/pull-request-review-drafts";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { isTestChangedFile } from "@t3tools/shared/changedFileKind";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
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
  pullRequestCommitDiffSubtitle,
  pullRequestTarget,
  resolveCommitDiffFileCount,
  usePullRequestDiff,
  usePullRequestFilesViewed,
  withoutTestFiles,
} from "./pullRequestDiff.ts";
import { PullRequestFilesScreen } from "./PullRequestFilesScreen.tsx";
import { guideFocusedRows } from "@t3tools/client-runtime/review-guide-tour";
import { annotatePullRequestDiff, reviewPosition } from "./pullRequestDiffComments.ts";
import { usePullRequestPermissions } from "./pullRequestPermissions.ts";

/** Files opened or closed by hand; the rest follow their viewed mark (viewed files start closed). */
type FoldChoices = ReadonlyMap<string, boolean>;

const EMPTY_FOLDS: FoldChoices = new Map();
const EMPTY_PATHS: ReadonlySet<string> = new Set();

/** apps/mobile's PullRequestFile route: the whole diff in the native surface, opened at `path`. */
export function PullRequestDiffScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["PullRequestDiff"];
  const commit = params.commit?.trim() || undefined;
  const pullRequest = pullRequestTarget(params);
  const detail = AsyncResult.getOrElse(useAtomValue(pullRequests.detail(pullRequest)), () => null);
  const activity = AsyncResult.getOrElse(
    useAtomValue(pullRequests.activity(pullRequest)),
    () => null,
  );
  const permissions = usePullRequestPermissions(params.environmentId, detail);
  const reviewDraft = usePullRequestReviewDraft(params);
  const diff = usePullRequestDiff(params);
  const viewed = usePullRequestFilesViewed(params, commit ? null : detail);
  const [hideTests, setHideTests] = useState(false);
  const defaultWordWrap = useAtomValue(preferencesAtom, (p) => p.codeWordBreak);
  const [wordWrapOverride, setWordWrapOverride] = useState<boolean | null>(null);
  const wordWrap = wordWrapOverride ?? defaultWordWrap;
  const setWordWrap = (update: (current: boolean) => boolean) =>
    setWordWrapOverride((current) => update(current ?? defaultWordWrap));
  // The head the shown diff was read at; line comments anchor to it, as in apps/mobile.
  const scopeKey = pullRequestReviewKey(params);
  const diffScope = `${scopeKey}:${commit ?? "all"}`;
  const [foldState, setFoldState] = useState<{
    readonly scope: string;
    readonly choices: FoldChoices;
  }>({ scope: diffScope, choices: EMPTY_FOLDS });
  const folds = foldState.scope === diffScope ? foldState.choices : EMPTY_FOLDS;
  const updateFolds = (update: (current: FoldChoices) => FoldChoices) =>
    setFoldState((current) => ({
      scope: diffScope,
      choices: update(current.scope === diffScope ? current.choices : EMPTY_FOLDS),
    }));
  const [commitViewedState, setCommitViewedState] = useState<{
    readonly scope: string;
    readonly paths: ReadonlySet<string>;
  }>({ scope: diffScope, paths: EMPTY_PATHS });
  const commitViewed =
    commitViewedState.scope === diffScope ? commitViewedState.paths : EMPTY_PATHS;
  const toggleCommitViewed = (path: string) =>
    setCommitViewedState((current) => {
      const next = new Set(current.scope === diffScope ? current.paths : EMPTY_PATHS);
      if (!next.delete(path)) next.add(path);
      return { scope: diffScope, paths: next };
    });
  const [diffHead, setDiffHead] = useState({ scopeKey, sha: detail?.headSha ?? null });
  if (diffHead.scopeKey !== scopeKey || (diffHead.sha === null && detail?.headSha))
    setDiffHead({ scopeKey, sha: detail?.headSha ?? null });
  const staleDiff =
    !commit && Boolean(diffHead.sha && detail?.headSha && diffHead.sha !== detail.headSha);
  const parsed = withoutTestFiles(diff.parsed, hideTests);
  const baseData = useMemo(() => getCachedNativeReviewDiffData({ parsedDiff: parsed }), [parsed]);
  const reviewThreads = activity?.reviewThreads;
  const data = useMemo(
    () =>
      annotatePullRequestDiff(
        baseData,
        commit || staleDiff ? [] : (reviewThreads ?? []),
        commit ? [] : reviewDraft.draft.comments,
        diffHead.sha ?? undefined,
        m,
      ),
    [baseData, commit, staleDiff, reviewThreads, reviewDraft.draft.comments, diffHead.sha, m],
  );
  const handle = useRef<ReviewDiffHandle | null>(null);
  const replacement = reviewDraftReplacement(
    reviewDraft.draft,
    reviewDraft.ready ? diffHead.sha : null,
    params.replacingDraftId,
  );
  const replacingDraftId = commit ? undefined : replacement.draftId;
  const resetOnReload = commit ? undefined : replacement.resetOnReload;
  const canCommentOnDiff =
    !commit && permissions.canInlineComment && !staleDiff && !diff.pending && diff.error === null;

  const reload = () => {
    if (commit) {
      diff.refresh();
      return;
    }
    if (resetOnReload) navigation.setParams(resetOnReload);
    // The host keeps each file's revision for a while and would answer a changed file as viewed.
    void runAtomCommand(
      appAtomRegistry,
      pullRequests.invalidate,
      { environmentId: pullRequest.environmentId, input: { reference: pullRequest.input } },
      { reportFailure: false },
    ).finally(() => {
      diff.refresh();
      appAtomRegistry.refresh(pullRequests.activity(pullRequest));
      // Set with the diff refresh, not before it: until then the old rows are still on screen and
      // must stay marked stale so a tap cannot anchor a comment to them under the new head.
      const head = AsyncResult.getOrElse(
        appAtomRegistry.get(pullRequests.detail(pullRequest)),
        () => null,
      )?.headSha;
      setDiffHead({ scopeKey, sha: head ?? null });
    });
  };
  const commentOnLine = (rowId: string) => {
    if (commit) return;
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

  const targetPath = params.path || null;
  const target = targetPath ? data.files.find((file) => file.path === targetPath) : undefined;
  const needsTargetPage =
    targetPath !== null && target === undefined && !(hideTests && isTestChangedFile(targetPath));
  const { loadMore } = diff;
  // The opened file may sit on a later page. With no file shown (every loaded file is a hidden
  // test), the empty state has no scroll to load more from.
  const needsNextPage = needsTargetPage || data.files.length === 0;
  useEffect(() => {
    if (needsNextPage) loadMore();
  }, [loadMore, needsNextPage]);
  const viewedIds = data.files
    .filter((file) => (commit ? commitViewed.has(file.path) : viewed.isViewed(file.path)))
    .map((file) => file.id);
  const collapsedIds = data.files
    .filter((file) => folds.get(file.id) ?? (file.id !== target?.id && viewedIds.includes(file.id)))
    .map((file) => file.id);
  const focusedRowIds = useMemo(
    () => guideFocusedRows(data.rows, target?.id, params.focus).map((row) => row.id),
    [data.rows, target?.id, params.focus],
  );

  const loadMoreNearEnd = (fileId: string | null) => {
    const index = data.files.findIndex((file) => file.id === fileId);
    if (index >= data.files.length - 3) diff.loadMore();
  };
  const canUseInspector = useCanUseSplitInspector();
  const split = useOptionalSplitView();
  const [selectedFileId, setSelectedFileId] = useState<string | null>(null);
  const scrollToChangedFile = (fileId: string) => {
    setSelectedFileId(fileId);
    updateFolds((current) => new Map(current).set(fileId, false));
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
        ...(data.files.length > 0 ? { revealKey: diffScope } : {}),
        revision: `${diffScope}:${hideTests}:${diff.pending}:${diff.nextCursor}:${data.files.map((file) => file.id).join(",")}:${viewedIds.join(",")}:${selectedFileId ?? target?.id ?? ""}`,
        panes: [
          {
            key: "files",
            title: m(msg("Files changed")),
            render: () => (
              <PullRequestFilesScreen
                inspector={{
                  params,
                  diff: { ...diff, refresh: reload },
                  ...(commit ? { viewedPaths: commitViewed } : {}),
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

  const commitMeta = commit ? activity?.commits.find((entry) => entry.oid === commit) : undefined;
  const loadedFileCount = diff.parsed.kind === "files" ? diff.parsed.fileCount : null;
  const visibleFileCount = parsed.kind === "files" ? parsed.fileCount : null;
  const hiddenTestCount =
    loadedFileCount !== null && visibleFileCount !== null
      ? Math.max(0, loadedFileCount - visibleFileCount)
      : 0;
  const commitFileCount = resolveCommitDiffFileCount({
    reportedFileCount: commitMeta?.changedFiles,
    visibleFileCount,
    hideTests,
    hiddenTestCount,
    hasMorePages: diff.nextCursor !== null,
  });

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
        {...(commit
          ? {
              title: {
                text: m(msg("Commit changes")),
                subtitle: pullRequestCommitDiffSubtitle(
                  {
                    commit,
                    fileCount: commitFileCount,
                    headline: commitMeta?.messageHeadline,
                    hideTests,
                    hiddenTestCount,
                  },
                  m,
                ),
              },
            }
          : staleDiff || replacingDraftId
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
          onSelect: (id) => (id === "reload" ? reload() : jumpToFile()),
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
          contentResetKey={`pr:${params.repository}:${params.number}:${commit ?? "all"}:${hideTests}`}
          collapsedFileIds={collapsedIds}
          selectedRowIds={focusedRowIds}
          viewedFileIds={viewedIds}
          initialFileId={target?.id ?? ""}
          wordWrap={wordWrap}
          handle={handle}
          onVisibleFileChange={(fileId) => {
            if (fileId !== null) setSelectedFileId(fileId);
            loadMoreNearEnd(fileId);
          }}
          onToggleFile={(fileId) =>
            updateFolds((current) => new Map(current).set(fileId, !collapsedIds.includes(fileId)))
          }
          {...(commit || viewed.supported
            ? {
                onToggleViewedFile: (fileId: string) => {
                  const file = data.files.find((entry) => entry.id === fileId);
                  if (file === undefined) return;
                  // Marking a file viewed closes it, as on the host.
                  updateFolds((current) => {
                    const next = new Map(current);
                    next.delete(fileId);
                    return next;
                  });
                  if (commit) toggleCommitViewed(file.path);
                  else void viewed.toggle(file.path);
                },
              }
            : {})}
          {...(commit ? {} : { onPressLine: commentOnLine, onToggleComment: openComment })}
          onPullToRefresh={reload}
        />
      )}
    </View>
  );
}
