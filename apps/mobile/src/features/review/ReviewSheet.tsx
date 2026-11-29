import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import { LegendList } from "@legendapp/list/react-native";
import { resolveSelectedReviewFileId } from "./reviewPaneSelection";
import { WorkingChangesReview } from "./WorkingChangesReview";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  StackActions,
  useFocusEffect,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import { AppBar } from "../../components/ui/AppBar";
import { useReviewHeaderPresentation } from "./useReviewHeaderPresentation";
import { T, useGT, Var, plural, part as gtPart } from "gt-react-native";
import {
  type Ref,
  type ReactElement,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { Pressable, ScrollView, type NativeSyntheticEvent, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { useContentTopInset, useSheetContentBottomInset } from "../../components/ui/useBarInset";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { SymbolView } from "../../components/ui/AppSymbol";
import {
  ContentBand,
  ContentStatus,
  contentStatusContainerStyle,
} from "../../components/ui/ContentBand";
import { PaneListItem } from "../../components/ui/PaneListItem";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetPane } from "../../components/ui/SheetPane";
import { Toast } from "../../components/ui/Toast";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useThreadDraftForThread } from "../../state/use-thread-composer-state";
import { EnvironmentConnectionNotice } from "../connection/EnvironmentConnectionNotice";
import { useRetryEnvironment } from "../connection/useRetryEnvironment";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import {
  Inspector,
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
} from "../layout/AdaptiveWorkspaceLayout";
import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import { buildReviewSectionMenu } from "./review-section-menu";
import type { ReviewSectionItem } from "./reviewModel";
import { useSelectedThreadWorktree } from "../../state/use-selected-thread-worktree";
import { useReviewCacheForThread } from "./reviewState";
import {
  isNativeReviewDiffDrawEvent,
  type NativeReviewDiffViewHandle,
  resolveNativeReviewDiffView,
} from "../diffs/nativeReviewDiffSurface";
import { NATIVE_REVIEW_DIFF_CONTENT_WIDTH } from "./nativeReviewDiffAdapter";
import { useAppearanceCodeSurface } from "../settings/appearance/useAppearanceCodeSurface";
import { useReviewDiffData } from "./useReviewDiffData";
import { useReviewDiffPrewarming } from "./useReviewDiffPrewarming";
import { useReviewFileVisibility } from "./reviewFileVisibility";
import { useReviewSections } from "./useReviewSections";
import { useNativeReviewDiffBridge } from "./useNativeReviewDiffBridge";
import {
  type ReviewSelectionActionState,
  useReviewCommentSelectionController,
} from "./useReviewCommentSelectionController";
import { resolveReviewAvailability } from "./reviewAvailability";
import { ReviewComparisonPicker } from "./ReviewComparisonPicker";
import { ReviewFileTree } from "./ReviewFileTree";
import { selectReviewFileDiff } from "./reviewPaneSelection";
import {
  readThreadReviewSelection,
  rememberThreadReviewSelection,
  workspaceThreadMemoryKey,
} from "../layout/workspace/workspacePaneMemory";
import { reportShowcaseSceneRendered } from "../showcase/showcaseRenderSignal";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import type { useHideTestFilesPreference } from "../pull-requests/usePullRequestFileFilter";

export function ReviewHeader(
  props: Parameters<typeof useReviewHeaderPresentation>[0] & {
    readonly sectionMenu?: ReturnType<typeof buildReviewSectionMenu>;
    readonly showSectionToolbar?: boolean;
    readonly showChangedFilesToggle?: boolean;
    readonly selectedRepositoryKey?: string | null;
    readonly onSelectRepository?: (key: string | null) => void;
    readonly fileFilter?: ReturnType<typeof useHideTestFilesPreference>;
    readonly onSelectSection?: (sectionId: string) => void;
    readonly iconColor?: string;
    readonly onReturnToThread: () => void;
    readonly showGitMenu?: boolean;
  },
) {
  const gt = useGT();
  const presentation = useReviewHeaderPresentation(props);
  const { toggleAuxiliaryPane } = useAdaptiveWorkspaceLayout();
  const { panes } = useWorkspacePaneState();
  const sectionAction = (
    section: ReviewSectionItem | null | undefined,
    title: string,
  ): AppBarMenuItem => ({
    id: section ? `section:${section.id}` : `unavailable:${title}`,
    title,
    disabled: section == null,
    selected: section != null && section.id === props.selectedSection?.id,
    onPress: () => {
      if (section) props.onSelectSection?.(section.id);
    },
  });
  return (
    <AppBar
      title={presentation.title}
      subtitle={presentation.subtitle}
      onBack={props.onReturnToThread}
      hideBottomBorder
      backInSplitView={{ accessibilityLabel: gt`Back to chat`, icon: "chevron.left" }}
      actions={
        props.showChangedFilesToggle
          ? [
              {
                accessibilityLabel: panes.auxiliaryPaneVisible
                  ? gt`Hide changed files`
                  : gt`Show changed files`,
                icon: "sidebar.right",
                selected: panes.auxiliaryPaneVisible,
                onPress: toggleAuxiliaryPane,
              },
            ]
          : undefined
      }
      menus={[
        ...(presentation.gitMenu && props.showGitMenu !== false ? [presentation.gitMenu] : []),
        ...(props.showSectionToolbar || presentation.refreshAction
          ? [
              {
                title: gt`Select diff`,
                icon: presentation.menuIcon,
                items: [
                  {
                    id: "sections",
                    inline: true,
                    items: [
                      sectionAction(
                        props.sectionMenu?.branchChanges,
                        gt({ context: "diff section: branch changes" })`Changes`,
                      ),
                      sectionAction(
                        props.sectionMenu?.workingTree,
                        gt({ context: "diff section: working tree" })`Uncommitted`,
                      ),
                      sectionAction(props.sectionMenu?.latestTurn, gt`Latest turn`),
                    ],
                  },
                  {
                    id: "files",
                    inline: true,
                    items: [
                      {
                        id: "hide-tests",
                        title: gt`Hide test files`,
                        icon: "line.3.horizontal.decrease",
                        selected: props.fileFilter?.hideTestFiles ?? false,
                        onPress: () => props.fileFilter?.toggle(),
                      },
                    ],
                  },
                  ...((props.sectionMenu?.turns.length ?? 0) > 0
                    ? [
                        {
                          id: "turns",
                          title: gt({ context: "agent turn, diff section menu" })`Turn`,
                          items: (props.sectionMenu?.turns ?? []).map((section) => ({
                            id: `section:${section.id}`,
                            title: section.title,
                            subtitle: section.subtitle ?? undefined,
                            selected: section.id === props.selectedSection?.id,
                            onPress: () => props.onSelectSection?.(section.id),
                          })),
                        },
                      ]
                    : []),
                  ...(props.selectedSection?.repositoryGroups
                    ? [
                        {
                          id: "repositories",
                          title: gt`Repository`,
                          items: [
                            {
                              id: "repository:all",
                              title: gt`All repositories`,
                              selected: props.selectedRepositoryKey === null,
                              onPress: () => props.onSelectRepository?.(null),
                            },
                            ...props.selectedSection.repositoryGroups.map((group) => ({
                              id: `repository:${group.key}`,
                              title: group.name,
                              subtitle: group.relativePath || undefined,
                              selected: group.key === props.selectedRepositoryKey,
                              onPress: () => props.onSelectRepository?.(group.key),
                            })),
                          ],
                        },
                      ]
                    : []),
                  ...(presentation.refreshAction ? [presentation.refreshAction] : []),
                ],
              },
            ]
          : []),
      ]}
    />
  );
}

const SHOWCASE_ENABLED = process.env.EXPO_PUBLIC_SHOWCASE === "1";

const ReviewNotice = function ReviewNotice(props: { readonly notice: string }) {
  return (
    <ContentBand tone="warning">
      <Text className="text-xs font-t3-bold uppercase text-warning-foreground">
        <T>Partial diff</T>
      </Text>
      <Text className="text-xs leading-normal text-warning-foreground">{props.notice}</Text>
    </ContentBand>
  );
};

export function ReviewSelectionActionBar(props: {
  readonly bottomInset: number;
  readonly action: ReviewSelectionActionState | null;
  readonly onClear: () => void;
}) {
  const gt = useGT();
  const action = props.action;
  if (!action) {
    return null;
  }

  if (!action.onOpenComment && !action.onQuote) {
    return (
      <View
        pointerEvents="box-none"
        style={{
          position: "absolute",
          left: 18,
          right: 18,
          bottom: Math.max(props.bottomInset, 10) + 18,
          flexDirection: "row",
          justifyContent: "center",
          gap: 10,
        }}
      >
        <View className="h-12 flex-1 flex-row items-center justify-center gap-2 rounded-full bg-primary px-5">
          <SymbolView
            name="line.3.horizontal.decrease.circle"
            size={16}
            tintColorClassName="accent-primary-foreground"
            type="monochrome"
          />
          <Text className="text-base font-t3-bold text-primary-foreground">{action.title}</Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Clear line selection`}
          className="h-12 w-12 items-center justify-center rounded-full bg-primary"
          onPress={props.onClear}
        >
          <SymbolView
            name="xmark"
            size={16}
            tintColorClassName="accent-primary-foreground"
            type="monochrome"
          />
        </Pressable>
      </View>
    );
  }

  return (
    <View
      pointerEvents="box-none"
      style={{
        position: "absolute",
        left: 16,
        right: 16,
        bottom: Math.max(props.bottomInset, 10) + 14,
      }}
    >
      <View className="gap-2.5 rounded-[22px] border border-border bg-card p-3">
        <View className="flex-row items-center gap-2 pl-1">
          <View className="min-w-0 flex-1 flex-row items-center gap-2">
            <Text className="font-mono text-xs font-t3-bold text-foreground" numberOfLines={1}>
              {action.title}
            </Text>
            {action.subtitle ? (
              <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
                {action.subtitle}
              </Text>
            ) : null}
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Clear line selection`}
            hitSlop={8}
            className="h-7 w-7 items-center justify-center rounded-full bg-subtle-strong"
            onPress={props.onClear}
          >
            <SymbolView
              name="xmark"
              size={12}
              tintColorClassName="accent-foreground-muted"
              type="monochrome"
            />
          </Pressable>
        </View>

        <View className="flex-row gap-2">
          {action.onQuote ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Quote selection in composer`}
              className="h-11 flex-1 flex-row items-center justify-center gap-2 rounded-full bg-primary px-4"
              onPress={action.onQuote}
            >
              <SymbolView
                name="quote.bubble"
                size={15}
                tintColorClassName="accent-primary-foreground"
                type="monochrome"
              />
              <Text className="text-sm font-t3-bold text-primary-foreground">
                {gt({ context: "verb, quotes selected code into the prompt" })`Quote`}
              </Text>
            </Pressable>
          ) : null}
          {action.onOpenComment ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Comment on selection`}
              className="h-11 flex-1 flex-row items-center justify-center gap-2 rounded-full border border-border bg-sheet px-4"
              onPress={action.onOpenComment}
            >
              <SymbolView
                name="text.bubble"
                size={15}
                tintColorClassName="accent-foreground"
                type="monochrome"
              />
              <Text className="text-sm font-t3-bold text-foreground">
                {gt({ context: "verb, adds a comment on selected code" })`Comment`}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    </View>
  );
}

interface ReviewNavigatorFile {
  readonly id: string;
  readonly path: string;
  readonly additions: number;
  readonly deletions: number;
}

const ReviewFileNavigatorRow = function ReviewFileNavigatorRow(props: {
  readonly file: ReviewNavigatorFile;
  readonly selected: boolean;
  readonly onSelectFile: (fileId: string | null) => void;
}) {
  const { file, selected, onSelectFile } = props;
  const handlePress = () => {
    onSelectFile(selected ? null : file.id);
  };

  return (
    <PaneListItem selected={selected} onPress={handlePress}>
      <Text
        className={
          selected
            ? "text-xs font-t3-bold text-foreground"
            : "text-xs font-t3-medium text-foreground-secondary"
        }
        numberOfLines={2}
      >
        {file.path}
      </Text>
      {file.additions > 0 || file.deletions > 0 ? (
        <View className="mt-1 flex-row gap-2">
          {file.additions > 0 ? (
            <Text className="text-2xs font-t3-bold text-adaptive-emerald-700-300">
              +{formatDiffCount(file.additions)}
            </Text>
          ) : null}
          {file.deletions > 0 ? (
            <Text className="text-2xs font-t3-bold text-adaptive-rose-700-300">
              −{formatDiffCount(file.deletions)}
            </Text>
          ) : null}
        </View>
      ) : null}
    </PaneListItem>
  );
};

interface ReviewFileNavigatorHandle {
  readonly setVisibleFile: (fileId: string | null) => void;
}

interface ReviewFileNavigatorProps {
  readonly files: ReadonlyArray<ReviewNavigatorFile>;
  readonly sectionId: string | null;
  readonly onSelectFile: (fileId: string | null) => void;
  readonly ref?: Ref<ReviewFileNavigatorHandle>;
}

function ReviewFileNavigator({ files, sectionId, onSelectFile, ref }: ReviewFileNavigatorProps) {
  const [fileSelection, setFileSelection] = useState<{
    readonly sectionId: string | null;
    readonly fileId: string | null;
  }>({ sectionId: null, fileId: null });
  const availableFileIds = files.map((file) => file.id);
  const selectedFileId = resolveSelectedReviewFileId({
    selection: fileSelection,
    sectionId,
    availableFileIds,
  });

  useImperativeHandle(
    ref,
    () => ({
      setVisibleFile: (fileId) => {
        if (fileId !== null && !availableFileIds.includes(fileId)) {
          return;
        }
        setFileSelection((current) => {
          if (current.sectionId === sectionId && current.fileId === fileId) {
            return current;
          }
          return { sectionId, fileId };
        });
      },
    }),
    [availableFileIds, sectionId],
  );

  const handleSelectFile = (fileId: string | null) => {
    setFileSelection({ sectionId, fileId });
    onSelectFile(fileId);
  };
  const gt = useGT();

  const renderFile = ({ item }: { readonly item: ReviewNavigatorFile }) => (
    <ReviewFileNavigatorRow
      file={item}
      selected={selectedFileId === item.id}
      onSelectFile={handleSelectFile}
    />
  );

  return (
    <SheetPane>
      <AppBar
        title={gt`Changed files`}
        subtitle={gt`${plural(
          { count: files.length },
          {
            one: gtPart`${{ count: files.length }} file`,
            other: gtPart`${{ count: files.length }} files`,
          },
        )}`}
        hideBottomBorder
      />
      <ScreenContent insetHorizontal>
        <LegendList
          renderScrollComponent={NativeScrollView}
          data={files}
          // Rows keep their callback until extraData changes; it reads collapsed files.
          extraData={[selectedFileId, handleSelectFile]}
          keyExtractor={(file) => file.id}
          estimatedItemSize={64}
          recycleItems
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{ paddingHorizontal: 8, paddingVertical: 8 }}
          renderItem={renderFile}
        />
      </ScreenContent>
    </SheetPane>
  );
}

type ReviewSheetProps = StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}>;

export function ReviewSheet(
  props: ReviewSheetProps & {
    readonly workspaceTabs?: ReactNode;
    readonly workspaceHeader?: ReactNode;
    readonly openedFile?:
      | {
          readonly sectionId: string;
          readonly path?: string;
          readonly scope?: "staged" | "unstaged" | undefined;
        }
      | undefined;
  },
) {
  const gt = useGT();
  const { nativeReviewDiffStyle } = useAppearanceCodeSurface();
  const navigation = useNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const insets = useSafeAreaInsets();
  const { themeAppearance: selectedTheme } = useAppearancePreferences();
  const { environmentId, threadId } = props.route.params;
  const environment = useEnvironmentPresentation(environmentId);
  const retryEnvironment = useRetryEnvironment();
  const isEnvironmentReady = environment.presentation?.connection.phase === "connected";
  const { draftMessage, draftContext } = useThreadDraftForThread({ environmentId, threadId });
  const reviewCache = useReviewCacheForThread({ environmentId, threadId });
  const { selectedThreadCwd } = useSelectedThreadWorktree();
  const topContentInset = useContentTopInset();
  const toolbarInset = topContentInset;
  const bottomContentInset = useSheetContentBottomInset();

  const memoryKey = workspaceThreadMemoryKey(String(environmentId), String(threadId));
  const [rememberedReview] = useState(() => readThreadReviewSelection(memoryKey));
  const {
    error,
    reviewSections,
    selectedSection,
    refreshSelectedSection,
    selectSection,
    isSelectedSectionPending,
    liveGitUnavailableReason,
  } = useReviewSections({
    enabled: isEnvironmentReady,
    environmentId,
    threadId,
    reviewCache,
    selectedSectionId:
      props.openedFile?.sectionId ??
      reviewCache.selectedSectionId ??
      rememberedReview?.sectionId ??
      "git:working-tree",
  });
  useFocusEffect(
    useCallback(() => {
      if (!selectedSection) return;
      rememberThreadReviewSelection(memoryKey, {
        sectionId: selectedSection.id,
        ...(props.openedFile?.path ? { path: props.openedFile.path } : {}),
        ...(props.openedFile?.scope ? { scope: props.openedFile.scope } : {}),
      });
    }, [memoryKey, selectedSection, props.openedFile]),
  );
  useReviewDiffPrewarming({
    threadKey: reviewCache.threadKey,
    sections: reviewSections,
    selectedSectionId: selectedSection?.id ?? null,
  });
  const [repositorySelection, setRepositorySelection] = useState<{
    readonly sectionId: string;
    readonly key: string;
  } | null>(null);
  const repositoryGroups = selectedSection?.repositoryGroups;
  const selectedRepository =
    repositorySelection !== null && repositorySelection.sectionId === selectedSection?.id
      ? (repositoryGroups?.find((group) => group.key === repositorySelection.key) ?? null)
      : null;
  const {
    headerDiffSummary,
    nativeReviewDiffData,
    parsedDiff,
    allFiles,
    fileFilter,
    pendingReviewCommentCount,
    sectionFiles,
    loadVisibleFile,
    isPending: areFilePatchesPending,
  } = useReviewDiffData({
    threadKey: reviewCache.threadKey,
    environmentId,
    cwd: selectedThreadCwd,
    selectedSection: selectedSection?.kind === "working-tree" ? null : selectedSection,
    draftMessage,
    draftContext,
    repositoryFilter:
      selectedRepository === null || repositoryGroups === undefined
        ? null
        : {
            folder: selectedRepository.relativePath,
            folders: repositoryGroups.map((group) => group.relativePath).join("\0"),
          },
  });
  const NativeReviewDiffView = resolveNativeReviewDiffView();
  const nativeReviewDiffViewRef = useRef<NativeReviewDiffViewHandle>(null);
  const showcasedReviewDrawRef = useRef<string | null>(null);
  const [isPullRefreshing, setIsPullRefreshing] = useState(false);
  const handlePullToRefresh = async () => {
    setIsPullRefreshing(true);
    return await (async () => {
      await refreshSelectedSection();
    })().finally(async () => {
      setIsPullRefreshing(false);
    });
  };
  const isRefreshing = isPullRefreshing || isSelectedSectionPending || areFilePatchesPending;
  const isFallbackLoadingStatus =
    selectedSection?.isLoading === true && selectedSection.diff === null && !error;
  // A refresh that starts programmatically adds its height to the native top inset and
  // subtracts it when it ends. If topContentInset changes in between, the inset ends up
  // short and the content sits under the header, so the fallback ScrollView starts over.
  const [fallbackInset, setFallbackInset] = useState(topContentInset);
  const [fallbackScrollViewKey, setFallbackScrollViewKey] = useState(0);
  if (fallbackInset !== topContentInset) {
    setFallbackInset(topContentInset);
    if (isRefreshing) setFallbackScrollViewKey((key) => key + 1);
  }
  const { panes } = useWorkspacePaneState();
  const reviewFiles = parsedDiff.kind === "files" ? parsedDiff.files : [];
  const allFilesHidden = reviewFiles.length === 0 && fileFilter.hiddenCount > 0;
  const treeFiles =
    parsedDiff.kind === "files" || allFilesHidden
      ? reviewFiles
      : (selectedSection?.files ?? []).map((file) => ({ ...file, changeType: "change" }));
  const fileVisibility = useReviewFileVisibility({
    threadKey: reviewCache.threadKey,
    sectionId: selectedSection?.id ?? null,
    files: allFiles,
    sectionFiles,
    cachedExpandedFileIds: selectedSection?.id
      ? reviewCache.expandedFileIdsBySection[selectedSection.id]
      : undefined,
    cachedViewedFileIds: undefined,
  });
  const { collapsedFileIds, toggleExpandedFile } = fileVisibility;
  const [quotedToastCount, setQuotedToastCount] = useState(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- auto-dismisses the quote confirmation toast after a short delay
  useEffect(() => {
    if (quotedToastCount === 0) return;
    const timer = setTimeout(() => setQuotedToastCount(0), 2200);
    return () => clearTimeout(timer);
  }, [quotedToastCount]);
  const displayedDiff = useMemo(
    () =>
      props.openedFile?.path
        ? selectReviewFileDiff(nativeReviewDiffData, props.openedFile.path)
        : nativeReviewDiffData,
    [nativeReviewDiffData, props.openedFile],
  );
  const openedPath = props.openedFile?.path;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the externally requested file into the native diff viewer
  useEffect(() => {
    if (openedPath) loadVisibleFile(openedPath);
  }, [openedPath, loadVisibleFile]);
  const commentSelection = useReviewCommentSelectionController({
    environmentId,
    threadId,
    selectedSection,
    nativeReviewDiffData: displayedDiff,
    onQuoted: () => setQuotedToastCount((count) => count + 1),
  });
  const selectionBottomInset =
    commentSelection.selectionAction === null
      ? 0
      : commentSelection.selectionAction.onQuote || commentSelection.selectionAction.onOpenComment
        ? 128
        : 80;
  const effectiveBottomContentInset = bottomContentInset + selectionBottomInset;
  const reviewContentKey = selectedSection
    ? `${selectedSection.id}:${selectedRepository?.key ?? ""}`
    : null;
  const nativeBridge = useNativeReviewDiffBridge({
    threadKey: reviewCache.threadKey,
    sectionId: reviewContentKey,
    diff: selectedSection?.diff,
    data: displayedDiff,
    collapsedFileIds,
    viewedFileIds: [],
    selectedRowIds: commentSelection.selectedRowIds,
    canHighlight: props.openedFile !== undefined && parsedDiff.kind === "files",
  });
  const showcaseReviewKey =
    SHOWCASE_ENABLED && parsedDiff.kind === "files" && selectedSection
      ? `${reviewCache.threadKey}:${selectedSection.id}:${nativeBridge.tokensResetKey}:${nativeBridge.themeId}`
      : null;
  const handleNativeDebug = (event: NativeSyntheticEvent<Record<string, unknown>>) => {
    nativeBridge.onDebug(event);
    if (
      showcaseReviewKey === null ||
      showcasedReviewDrawRef.current === showcaseReviewKey ||
      !isNativeReviewDiffDrawEvent(event.nativeEvent)
    ) {
      return;
    }
    showcasedReviewDrawRef.current = showcaseReviewKey;
    reportShowcaseSceneRendered({ scene: "review", themeId: nativeBridge.themeId });
  };

  const handleSelectRepository = (key: string | null) => {
    commentSelection.clearSelection();
    setRepositorySelection(
      key === null || !selectedSection ? null : { sectionId: selectedSection.id, key },
    );
  };
  const reviewFileNavigatorRef = useRef<ReviewFileNavigatorHandle>(null);
  const handleSelectFile = async (fileId: string | null) => {
    loadVisibleFile(fileId, true);
    commentSelection.clearSelection();
    if (fileId !== null && collapsedFileIds.includes(fileId)) toggleExpandedFile(fileId);
    const nativeView = nativeReviewDiffViewRef.current;
    if (nativeView)
      await settlePromise(() =>
        fileId === null ? nativeView.scrollToTop(false) : nativeView.scrollToFile(fileId, false),
      );
  };
  const handleVisibleFileChange = (
    event: NativeSyntheticEvent<{ readonly fileId?: string | null }>,
  ) => {
    loadVisibleFile(event.nativeEvent.fileId ?? null);
  };
  const renderInspector = () => (
    <ReviewFileNavigator
      ref={reviewFileNavigatorRef}
      files={nativeReviewDiffData.files}
      sectionId={selectedSection?.id ?? null}
      onSelectFile={(fileId) => void handleSelectFile(fileId)}
    />
  );

  const openFile = (path: string | undefined, scope?: "staged" | "unstaged") => {
    if (!selectedSection) return;
    navigation.dispatch(
      StackActions.push("ThreadReviewFile", {
        environmentId: String(environmentId),
        threadId: String(threadId),
        reviewSectionId: selectedSection.id,
        ...(path ? { reviewFilePath: path } : {}),
        ...(scope ? { reviewWorkingTreeScope: scope } : {}),
      }),
    );
  };
  const handleNativeToggleFile = useCallback(
    (event: NativeSyntheticEvent<{ readonly fileId?: string }>) => {
      const { fileId } = event.nativeEvent;
      if (fileId) {
        loadVisibleFile(fileId, true);
        toggleExpandedFile(fileId);
      }
    },
    [toggleExpandedFile, loadVisibleFile],
  );

  const parsedDiffNotice =
    parsedDiff.kind === "files" || parsedDiff.kind === "raw" ? parsedDiff.notice : null;
  const hasCachedSelectedDiff = selectedSection?.diff != null;
  const hasAnyCachedDiff = reviewSections.some((section) => section.diff != null);
  const { showConnectionNotice, showSectionToolbar } = resolveReviewAvailability({
    hasEnvironmentPresentation: environment.isReady,
    isEnvironmentConnected: isEnvironmentReady,
    hasCachedSelectedDiff,
    hasAnyCachedDiff,
  });
  const handleRetryEnvironment = () => {
    void retryEnvironment(environmentId);
  };
  const handleReturnToThread = () => {
    if (navigation.canGoBack()) {
      navigation.goBack();
      return;
    }
    selectDetail({
      name: "Thread",
      params: { environmentId: String(environmentId), threadId: String(threadId) },
    });
  };
  const androidHeaderSubtitle = [
    selectedSection?.title,
    selectedRepository?.name,
    headerDiffSummary.additions,
    headerDiffSummary.deletions,
  ]
    .filter((part): part is string => Boolean(part))
    .join(" · ");

  const showChangedFilesPane =
    !showConnectionNotice &&
    selectedSection !== null &&
    parsedDiff.kind === "files" &&
    NativeReviewDiffView !== null;

  const sectionMenu = buildReviewSectionMenu(reviewSections);
  const showChangedFilesToggle = panes.supportsAuxiliaryPane && showChangedFilesPane;
  const listHeader = (() => {
    const children: ReactElement[] = [];

    if (error) {
      children.push(
        <ContentBand key="review-error">
          <Text className="text-sm font-t3-bold text-foreground">
            <T>Review unavailable</T>
          </Text>
          <Text className="text-xs leading-normal text-foreground-muted">{error}</Text>
        </ContentBand>,
      );
    }

    if (parsedDiffNotice) {
      children.push(<ReviewNotice key="review-notice" notice={parsedDiffNotice} />);
    }

    if (selectedSection?.unlistedRepositories) {
      children.push(
        <ContentBand key="review-unlisted-repositories">
          <Text className="text-xs leading-normal text-foreground-muted">
            <T>
              This turn's changes in <Var>{selectedSection.unlistedRepositories.join(", ")}</Var>{" "}
              cannot be listed.
            </T>
          </Text>
        </ContentBand>,
      );
    }

    if (allFilesHidden) {
      children.push(
        <EmptyState
          key="review-tests-hidden"
          title={gt`Only test files changed`}
          detail={gt`Test files are hidden from this review.`}
          action={
            <Button label={gt`Show test files`} tone="contrast" onPress={fileFilter.showAll} />
          }
          variant="plain"
        />,
      );
    }

    if (children.length === 0) {
      return null;
    }

    return <>{children}</>;
  })();
  const headerSubtitle = [
    selectedRepository?.name,
    headerDiffSummary.additions,
    headerDiffSummary.deletions,
    pendingReviewCommentCount > 0
      ? gt`${plural(
          { count: pendingReviewCommentCount },
          {
            one: gtPart`${{ count: pendingReviewCommentCount }} comment`,
            other: gtPart`${{ count: pendingReviewCommentCount }} comments`,
          },
        )}`
      : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const headerTitleText =
    props.openedFile?.path?.split("/").at(-1) ??
    (props.openedFile?.scope === "staged" ? gt`Staged` : props.openedFile ? gt`Unstaged` : gt`Git`);

  return (
    <>
      {showChangedFilesPane ? (
        <Inspector
          revealKey={`${environmentId}:${threadId}`}
          content={{ active: "changes", panes: [{ key: "changes", render: renderInspector }] }}
        />
      ) : null}
      {props.workspaceHeader ?? (
        <ReviewHeader
          environmentId={environmentId}
          threadId={threadId}
          title={headerTitleText}
          subtitle={headerSubtitle}
          androidSubtitle={androidHeaderSubtitle}
          selectedThreadCwd={selectedThreadCwd}
          sectionMenu={sectionMenu}
          selectedSection={selectedSection}
          showSectionToolbar={showSectionToolbar}
          showChangedFilesToggle={showChangedFilesToggle}
          selectedRepositoryKey={selectedRepository?.key ?? null}
          onSelectRepository={handleSelectRepository}
          fileFilter={fileFilter}
          onRefresh={handlePullToRefresh}
          onSelectSection={selectSection}
          onReturnToThread={handleReturnToThread}
        />
      )}

      <ScreenContent>
        <View className="flex-1 bg-sheet android:bg-sheet-solid">
          <View style={{ paddingTop: toolbarInset }}>
            {props.workspaceTabs}
            {showSectionToolbar ? (
              <ReviewComparisonPicker
                sections={reviewSections}
                selected={selectedSection}
                onSelect={(sectionId) => {
                  selectSection(sectionId);
                  if (props.openedFile) navigation.goBack();
                }}
              />
            ) : null}
          </View>
          {liveGitUnavailableReason && !showConnectionNotice ? (
            <Text
              accessibilityRole="alert"
              className="border-b border-warning-border bg-warning px-4 py-3 text-xs leading-normal text-warning-foreground"
            >
              {liveGitUnavailableReason}
            </Text>
          ) : null}
          {showConnectionNotice ? (
            <View className="flex-1" style={{ paddingTop: topContentInset }}>
              <EnvironmentConnectionNotice
                environmentLabel={
                  environment.presentation?.entry.target.label ??
                  gt({ context: "fallback name for a server" })`Environment`
                }
                connection={
                  environment.presentation?.connection ?? {
                    phase: "available",
                    error: null,
                    traceId: null,
                  }
                }
                resource="review"
                onRetry={handleRetryEnvironment}
              />
            </View>
          ) : selectedSection?.kind === "working-tree" && selectedThreadCwd ? (
            <View
              className="flex-1"
              style={{ paddingTop: topContentInset, paddingBottom: bottomContentInset }}
            >
              <WorkingChangesReview
                key={`${environmentId}:${selectedThreadCwd}`}
                environmentId={environmentId}
                threadId={threadId}
                cwd={selectedThreadCwd}
                draftMessage={draftMessage}
                draftContext={draftContext}
                revision={selectedSection?.source?.diffHash}
                onChanged={refreshSelectedSection}
                openedFile={
                  props.openedFile
                    ? {
                        path: props.openedFile.path,
                        scope: props.openedFile.scope === "staged" ? "staged" : "unstaged",
                      }
                    : undefined
                }
                onOpenFile={({ path, scope }) => openFile(path, scope)}
                onOpenScope={(scope) => openFile(undefined, scope)}
              />
            </View>
          ) : !props.openedFile && treeFiles.length > 0 ? (
            <View className="min-h-0 flex-1">
              {listHeader}
              <ReviewFileTree
                files={treeFiles}
                onSelectFile={(path) => openFile(path)}
                onRefresh={() => void handlePullToRefresh()}
                refreshing={isPullRefreshing || isSelectedSectionPending}
              />
            </View>
          ) : props.openedFile &&
            parsedDiff.kind === "files" &&
            displayedDiff.files.length === 0 &&
            !isSelectedSectionPending &&
            !areFilePatchesPending ? (
            <Text className="px-4 py-3 text-xs text-foreground-muted">
              <T>No changes remaining in this file.</T>
            </Text>
          ) : selectedSection &&
            parsedDiff.kind === "files" &&
            NativeReviewDiffView &&
            !allFilesHidden ? (
            <View
              className="flex-1"
              style={{
                backgroundColor: nativeBridge.theme.background,
              }}
            >
              <View
                className="min-w-0 flex-1"
                style={listHeader ? { paddingTop: topContentInset } : undefined}
              >
                {listHeader}
                <View className="min-w-0 flex-1" collapsable={false}>
                  {/* oxlint-disable-next-line react/static-components -- The resolver returns a cached native component with stable identity. */}
                  <NativeReviewDiffView
                    collapsable={false}
                    testID="review-native-diff-view"
                    loadingFallback={
                      <View style={contentStatusContainerStyle}>
                        <ContentStatus loading detail={gt`Loading diff…`} />
                      </View>
                    }
                    refreshing={
                      isPullRefreshing || isSelectedSectionPending || areFilePatchesPending
                    }
                    onPullToRefresh={() => void handlePullToRefresh()}
                    style={StyleSheet.absoluteFill}
                    appearanceScheme={selectedTheme}
                    collapsedFileIdsJson={nativeBridge.collapsedFileIdsJson}
                    collapsedCommentIdsJson={nativeBridge.collapsedCommentIdsJson}
                    contentResetKey={`${reviewCache.threadKey}:${reviewContentKey}`}
                    contentWidth={NATIVE_REVIEW_DIFF_CONTENT_WIDTH}
                    contentInsetTop={listHeader ? 0 : topContentInset}
                    contentInsetBottom={effectiveBottomContentInset}
                    nativeViewRef={nativeReviewDiffViewRef}
                    rowHeight={nativeReviewDiffStyle.rowHeight}
                    rowsJson={nativeBridge.rowsJson}
                    selectedRowIdsJson={nativeBridge.selectedRowIdsJson}
                    styleJson={nativeBridge.styleJson}
                    themeJson={nativeBridge.themeJson}
                    tokensPatchJson={nativeBridge.tokensPatchJson}
                    tokensResetKey={nativeBridge.tokensResetKey}
                    viewedFileIdsJson={nativeBridge.viewedFileIdsJson}
                    showViewedCheckbox={false}
                    onDebug={handleNativeDebug}
                    onPressLine={commentSelection.onPressLine}
                    enableLineRangeSelection
                    onSelectLineRange={commentSelection.onSelectLineRange}
                    onVisibleFileChange={handleVisibleFileChange}
                    onToggleComment={nativeBridge.onToggleComment}
                    onToggleFile={handleNativeToggleFile}
                  />
                </View>
              </View>
            </View>
          ) : (
            <ScrollView
              key={fallbackScrollViewKey}
              contentContainerStyle={
                parsedDiff.kind === "empty" || !selectedSection
                  ? contentStatusContainerStyle
                  : undefined
              }
              contentInsetAdjustmentBehavior="never"
              contentInset={{ top: topContentInset, bottom: effectiveBottomContentInset }}
              contentOffset={{ x: 0, y: -topContentInset }}
              automaticallyAdjustsScrollIndicatorInsets={false}
              scrollIndicatorInsets={{ top: topContentInset, bottom: effectiveBottomContentInset }}
              showsVerticalScrollIndicator={false}
              className="flex-1"
              refreshControl={
                // Fallback and empty states need refresh controls; only Android has an explicit refresh menu.
                // While "Loading diff…" shows, a second spinner above it would push it down.
                <RefreshControl
                  refreshing={isPullRefreshing || (isRefreshing && !isFallbackLoadingStatus)}
                  onRefresh={() => void handlePullToRefresh()}
                />
              }
            >
              {listHeader}
              {!selectedSection ? (
                error ? null : (
                  <ContentStatus
                    title={gt`No review diffs`}
                    detail={gt`This thread has no ready turn diffs and the worktree diff is empty.`}
                  />
                )
              ) : error && selectedSection.diff === null ? null : isFallbackLoadingStatus ? (
                <ContentStatus loading detail={gt`Loading diff…`} />
              ) : parsedDiff.kind === "empty" ? (
                <ContentStatus
                  title={gt`No changes`}
                  detail={selectedSection.subtitle ?? gt`This diff is empty.`}
                />
              ) : parsedDiff.kind === "raw" ? (
                <ContentBand spacing="roomy">
                  <Text className="text-xs leading-normal text-foreground-muted">
                    {parsedDiff.reason}
                  </Text>
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} bounces={false}>
                    <Text selectable className="font-mono text-xs leading-relaxed text-foreground">
                      {parsedDiff.text}
                    </Text>
                  </ScrollView>
                </ContentBand>
              ) : parsedDiff.kind === "files" && !allFilesHidden ? (
                <ContentBand spacing="roomy">
                  <Text className="text-xs leading-normal text-foreground-muted">
                    <T>Native diff view unavailable. Showing the raw patch.</T>
                  </Text>
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} bounces={false}>
                    <Text selectable className="font-mono text-xs leading-relaxed text-foreground">
                      {selectedSection?.diff ?? ""}
                    </Text>
                  </ScrollView>
                </ContentBand>
              ) : null}
            </ScrollView>
          )}
          <ReviewSelectionActionBar
            bottomInset={insets.bottom}
            action={commentSelection.selectionAction}
            onClear={commentSelection.clearSelection}
          />
          {quotedToastCount > 0 ? (
            <View
              pointerEvents="none"
              className="absolute inset-x-6 z-50"
              style={{ bottom: insets.bottom + 12 }}
            >
              <Toast message={gt`Quoted in draft`} singleLine />
            </View>
          ) : null}
        </View>
      </ScreenContent>
    </>
  );
}
