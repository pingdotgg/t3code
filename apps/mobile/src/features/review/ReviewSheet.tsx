import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import { LegendList } from "@legendapp/list/react-native";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { AppBar } from "../../components/ui/AppBar";
import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import type { ReviewSectionItem } from "./reviewModel";
import { useReviewHeaderPresentation } from "./useReviewHeaderPresentation";
import { T, useGT, Var, plural, part as gtPart } from "gt-react-native";
import {
  type Ref,
  type ReactElement,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { Pressable, ScrollView, type NativeSyntheticEvent, StyleSheet, View } from "react-native";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useReduceMotionEnabled } from "../../lib/appState";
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
import { Sheet } from "../../components/ui/Sheet";
import { SheetPane } from "../../components/ui/SheetPane";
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
import { useSelectedThreadWorktree } from "../../state/use-selected-thread-worktree";
import { gitRepositoryTargetFromRoute } from "../../state/thread-git-target";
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
import {
  createInitialReviewFileJump,
  resolveNativeInitialFileId,
  type InitialNativeReviewSelection,
  type ReviewInitialTurnFile,
  useReviewFileVisibility,
} from "./reviewFileVisibility";
import { useReviewSections } from "./useReviewSections";
import { useNativeReviewDiffBridge } from "./useNativeReviewDiffBridge";
import { useReviewCommentSelectionController } from "./useReviewCommentSelectionController";
import { resolveReviewAvailability } from "./reviewAvailability";
import { resolveSelectedReviewFileId } from "./reviewPaneSelection";
import { buildReviewSectionMenu } from "./review-section-menu";
import { reportShowcaseSceneRendered } from "../showcase/showcaseRenderSignal";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import type { useHideTestFilesPreference } from "../pull-requests/usePullRequestFileFilter";

function ReviewHeader(
  props: Parameters<typeof useReviewHeaderPresentation>[0] & {
    readonly sectionMenu: ReturnType<typeof buildReviewSectionMenu>;
    readonly showSectionToolbar: boolean;
    readonly showChangedFilesToggle: boolean;
    readonly showChangedFilesSheetButton?: boolean;
    readonly onOpenChangedFilesSheet?: () => void;
    readonly codeWordBreak: boolean;
    readonly onToggleCodeWordBreak: () => void;
    readonly selectedRepositoryKey: string | null;
    readonly onSelectRepository: (key: string | null) => void;
    readonly fileFilter: ReturnType<typeof useHideTestFilesPreference>;
    readonly onSelectSection: (sectionId: string) => void;
    readonly onReturnToThread: () => void;
  },
) {
  const { toggleAuxiliaryPane } = useAdaptiveWorkspaceLayout();
  const { panes } = useWorkspacePaneState();
  const presentation = useReviewHeaderPresentation(props);
  const gt = useGT();
  const sectionAction = (section: ReviewSectionItem | null, title: string): AppBarMenuItem => ({
    id: section ? `section:${section.id}` : `unavailable:${title}`,
    title,
    disabled: section === null,
    selected: section !== null && section.id === props.selectedSection?.id,
    onPress: () => {
      if (section) props.onSelectSection(section.id);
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
          : props.showChangedFilesSheetButton && props.onOpenChangedFilesSheet
            ? [
                {
                  accessibilityLabel: gt`Changed files`,
                  icon: "sidebar.right",
                  onPress: props.onOpenChangedFilesSheet,
                },
              ]
            : undefined
      }
      menus={[
        ...(presentation.gitMenu ? [presentation.gitMenu] : []),
        ...(props.showSectionToolbar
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
                        props.sectionMenu.branchChanges,
                        gt({ context: "diff section: branch changes" })`Changes`,
                      ),
                      sectionAction(
                        props.sectionMenu.workingTree,
                        gt({ context: "diff section: working tree" })`Uncommitted`,
                      ),
                      sectionAction(props.sectionMenu.latestTurn, gt`Latest turn`),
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
                        selected: props.fileFilter.hideTestFiles,
                        onPress: props.fileFilter.toggle,
                      },
                      {
                        id: "word-wrap",
                        title: gt`Word wrap`,
                        icon: "text.alignleft",
                        selected: props.codeWordBreak,
                        onPress: props.onToggleCodeWordBreak,
                      },
                    ],
                  },
                  ...(props.sectionMenu.turns.length > 0
                    ? [
                        {
                          id: "turns",
                          title: gt({ context: "agent turn, diff section menu" })`Turn`,
                          items: props.sectionMenu.turns.map((section) => ({
                            id: `section:${section.id}`,
                            title: section.title,
                            subtitle: section.subtitle ?? undefined,
                            selected: section.id === props.selectedSection?.id,
                            onPress: () => props.onSelectSection(section.id),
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
                              onPress: () => props.onSelectRepository(null),
                            },
                            ...props.selectedSection.repositoryGroups.map((group) => ({
                              id: `repository:${group.key}`,
                              title: group.name,
                              subtitle: group.relativePath || undefined,
                              selected: group.key === props.selectedRepositoryKey,
                              onPress: () => props.onSelectRepository(group.key),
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

function ReviewSelectionActionBar(props: {
  readonly bottomInset: number;
  readonly title: string | null;
  readonly onOpenComment: (() => void) | null;
  readonly onClear: () => void;
}) {
  const gt = useGT();
  if (!props.title) {
    return null;
  }

  const content = (
    <>
      <SymbolView
        name={props.onOpenComment ? "text.bubble" : "line.3.horizontal.decrease.circle"}
        size={16}
        tintColorClassName="accent-primary-foreground"
        type="monochrome"
      />
      <Text className="text-base font-t3-bold text-primary-foreground">{props.title}</Text>
    </>
  );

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
      {props.onOpenComment ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={props.title}
          className="h-12 flex-1 flex-row items-center justify-center gap-2 rounded-full bg-primary px-5 active:opacity-80"
          onPress={props.onOpenComment}
        >
          {content}
        </Pressable>
      ) : (
        <View className="h-12 flex-1 flex-row items-center justify-center gap-2 rounded-full bg-primary px-5">
          {content}
        </View>
      )}

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Clear line selection`}
        className="h-12 w-12 items-center justify-center rounded-full bg-primary active:opacity-80"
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

function ReviewFileNavigatorList({
  files,
  sectionId,
  onSelectFile,
  ref,
}: ReviewFileNavigatorProps) {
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

  const renderFile = ({ item }: { readonly item: ReviewNavigatorFile }) => (
    <ReviewFileNavigatorRow
      file={item}
      selected={selectedFileId === item.id}
      onSelectFile={handleSelectFile}
    />
  );

  return (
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
  );
}

function ReviewFileNavigator({ files, sectionId, onSelectFile, ref }: ReviewFileNavigatorProps) {
  const gt = useGT();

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
        <ReviewFileNavigatorList
          ref={ref}
          files={files}
          sectionId={sectionId}
          onSelectFile={onSelectFile}
        />
      </ScreenContent>
    </SheetPane>
  );
}

type ReviewSheetProps = StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly repositoryCwd?: string;
  readonly initialTurnFile?: ReviewInitialTurnFile;
}>;

export function ReviewSheet(props: ReviewSheetProps) {
  const gt = useGT();
  const reduceMotion = useReduceMotionEnabled();
  const { nativeReviewDiffStyle } = useAppearanceCodeSurface();
  const { panes } = useWorkspacePaneState();
  const navigation = useNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const insets = useSafeAreaInsets();
  const {
    themeAppearance: selectedTheme,
    appearance: appearancePreferences,
    setCodeWordBreak,
  } = useAppearancePreferences();
  const [filesSheetOpen, setFilesSheetOpen] = useState(false);
  const { environmentId, threadId } = props.route.params;
  const environment = useEnvironmentPresentation(environmentId);
  const retryEnvironment = useRetryEnvironment();
  const isEnvironmentReady = environment.presentation?.connection.phase === "connected";
  const { draftMessage, draftContext } = useThreadDraftForThread({ environmentId, threadId });
  const reviewCache = useReviewCacheForThread({ environmentId, threadId });
  const { selectedThreadCwd } = useSelectedThreadWorktree();
  const gitRepository = gitRepositoryTargetFromRoute(props.route.params);
  const gitCwd = gitRepository?.cwd ?? selectedThreadCwd;
  const topContentInset = useContentTopInset();
  const bottomContentInset = useSheetContentBottomInset();

  const {
    error,
    reviewSections,
    selectedSection,
    refreshSelectedSection,
    selectSection,
    isSelectedSectionPending,
  } = useReviewSections({
    enabled: isEnvironmentReady,
    environmentId,
    threadId,
    gitCwd,
    gitRepositoryCwd: gitRepository?.cwd,
    reviewCache,
  });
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
    cwd: gitCwd,
    selectedSection,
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
  // Expo may return null before registration or in older binaries; use the fallback.
  const NativeReviewDiffView = resolveNativeReviewDiffView();
  const nativeReviewDiffViewRef = useRef<NativeReviewDiffViewHandle>(null);
  const showcasedReviewDrawRef = useRef<string | null>(null);
  const [isPullRefreshing, setIsPullRefreshing] = useState(false);
  const [initialNativeSelection, setInitialNativeSelection] =
    useState<InitialNativeReviewSelection | null>(null);
  const clearInitialNativeSelection = () => {
    setInitialNativeSelection((current) =>
      current && current.fileId !== null ? { ...current, fileId: null } : current,
    );
  };
  const handlePullToRefresh = async () => {
    clearInitialNativeSelection();
    setIsPullRefreshing(true);
    await refreshSelectedSection();
    setIsPullRefreshing(false);
  };
  const handleSelectSection = (sectionId: string) => {
    clearInitialNativeSelection();
    selectSection(sectionId);
  };
  const reviewFileFilter = {
    ...fileFilter,
    toggle: () => {
      clearInitialNativeSelection();
      fileFilter.toggle();
    },
    showAll: () => {
      clearInitialNativeSelection();
      fileFilter.showAll();
    },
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
  const reviewFileNavigatorRef = useRef<ReviewFileNavigatorHandle>(null);
  const reviewFiles = parsedDiff.kind === "files" ? parsedDiff.files : [];
  // Hidden files keep their viewed and expanded state for when they are shown again.
  const fileVisibility = useReviewFileVisibility({
    threadKey: reviewCache.threadKey,
    sectionId: selectedSection?.id ?? null,
    files: allFiles,
    sectionFiles,
    cachedExpandedFileIds: selectedSection?.id
      ? reviewCache.expandedFileIdsBySection[selectedSection.id]
      : undefined,
    cachedViewedFileIds: selectedSection?.id
      ? reviewCache.viewedFileIdsBySection[selectedSection.id]
      : undefined,
  });
  const { collapsedFileIds, toggleExpandedFile, toggleViewedFile, viewedFileIds } = fileVisibility;
  const { initialTurnFile } = props.route.params;
  const [applyInitialFileJump] = useState(createInitialReviewFileJump);
  const targetIsSelectedTurn =
    initialTurnFile !== undefined &&
    initialTurnFile.sectionId === selectedSection?.id &&
    selectedSection.kind === "turn";
  const initialSelectionScopeKey = `${selectedSection?.id ?? ""}:${selectedRepository?.key ?? ""}:${fileFilter.hideTestFiles ? "1" : "0"}`;
  const initialFileId = targetIsSelectedTurn
    ? nativeReviewDiffData.files.find((file) => file.path === initialTurnFile.path)?.id
    : undefined;
  const targetInAllFiles =
    targetIsSelectedTurn && allFiles.some((file) => file.path === initialTurnFile.path);
  const targetHiddenByTestFilter =
    targetIsSelectedTurn &&
    initialFileId === undefined &&
    fileFilter.hideTestFiles &&
    targetInAllFiles;
  const isTargetDiffLoaded =
    targetIsSelectedTurn &&
    !isSelectedSectionPending &&
    (parsedDiff.kind === "files" || selectedSection.diff != null);
  const nativeInitialFileId = resolveNativeInitialFileId({
    targetIsSelectedTurn,
    target: initialTurnFile,
    scopeKey: initialSelectionScopeKey,
    files: nativeReviewDiffData.files,
    selection: initialNativeSelection,
  });
  // Thread actions lack the repository context required by a live diff in another checkout.
  const showThreadActions = gitRepository === undefined || selectedSection?.kind === "turn";
  const commentSelection = useReviewCommentSelectionController({
    environmentId,
    threadId,
    selectedSection: showThreadActions ? selectedSection : null,
    nativeReviewDiffData,
  });
  const reviewContentKey = selectedSection
    ? `${selectedSection.id}:${selectedRepository?.key ?? ""}`
    : null;
  const nativeBridge = useNativeReviewDiffBridge({
    threadKey: reviewCache.threadKey,
    sectionId: reviewContentKey,
    diff: selectedSection?.diff,
    data: nativeReviewDiffData,
    collapsedFileIds,
    viewedFileIds,
    selectedRowIds: commentSelection.selectedRowIds,
    canHighlight: parsedDiff.kind === "files",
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
    clearInitialNativeSelection();
    commentSelection.clearSelection();
    setRepositorySelection(
      key === null || !selectedSection ? null : { sectionId: selectedSection.id, key },
    );
  };
  const handleSelectFile = async (fileId: string | null, animated = !reduceMotion) => {
    loadVisibleFile(fileId, true);
    commentSelection.clearSelection();
    if (fileId !== null && collapsedFileIds.includes(fileId)) {
      toggleExpandedFile(fileId);
    }
    const nativeView = nativeReviewDiffViewRef.current;
    if (!nativeView) return;
    const result = await settlePromise(() =>
      fileId === null
        ? nativeView.scrollToTop(animated)
        : nativeView.scrollToFile(fileId, animated),
    );
    if (AsyncResult.isFailure(result)) {
      console.error("[review] Failed to navigate to diff file", squashAtomCommandFailure(result));
    }
  };
  const jumpToInitialFile = useEffectEvent(
    (
      target: ReviewInitialTurnFile | undefined,
      fileId: string | undefined,
      isHiddenByFilter: boolean,
      canConsumeMissing: boolean,
      scopeKey: string,
    ) => {
      applyInitialFileJump(
        target,
        () => fileId,
        (id, request) => {
          setInitialNativeSelection({ target: request, fileId: id, scopeKey });
          void handleSelectFile(id, false);
        },
        {
          isHiddenByFilter,
          canConsumeMissing,
          onRevealHidden: fileFilter.showAll,
          onMissing: (request) => {
            setInitialNativeSelection({ target: request, fileId: null, scopeKey });
          },
        },
      );
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- expands the route destination once, as soon as its file has resolved
  useEffect(
    () =>
      jumpToInitialFile(
        initialTurnFile,
        initialFileId,
        targetHiddenByTestFilter,
        isTargetDiffLoaded && !targetInAllFiles,
        initialSelectionScopeKey,
      ),
    [
      initialTurnFile,
      initialFileId,
      targetHiddenByTestFilter,
      isTargetDiffLoaded,
      targetInAllFiles,
      initialSelectionScopeKey,
    ],
  );

  const handleVisibleFileChange = (
    event: NativeSyntheticEvent<{ readonly fileId?: string | null }>,
  ) => {
    const visibleFileId = event.nativeEvent.fileId ?? null;
    loadVisibleFile(visibleFileId);
    reviewFileNavigatorRef.current?.setVisibleFile(visibleFileId);
  };
  const renderInspector = () => (
    <ReviewFileNavigator
      ref={reviewFileNavigatorRef}
      files={nativeReviewDiffData.files}
      sectionId={selectedSection?.id ?? null}
      onSelectFile={(fileId) => void handleSelectFile(fileId)}
    />
  );

  const handleNativeToggleFile = (event: NativeSyntheticEvent<{ readonly fileId?: string }>) => {
    const { fileId } = event.nativeEvent;
    if (fileId) {
      loadVisibleFile(fileId, true);
      toggleExpandedFile(fileId);
    }
  };

  const handleNativeToggleViewedFile = (
    event: NativeSyntheticEvent<{ readonly fileId?: string }>,
  ) => {
    const { fileId } = event.nativeEvent;
    if (fileId) {
      toggleViewedFile(fileId);
    }
  };

  const parsedDiffNotice =
    parsedDiff.kind === "files" || parsedDiff.kind === "raw" ? parsedDiff.notice : null;
  const hasCachedSelectedDiff = selectedSection?.diff != null;
  const hasAnyCachedDiff = reviewSections.some((section) => section.diff != null);
  const sectionMenu = buildReviewSectionMenu(reviewSections);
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
  const selectedRepositoryName =
    selectedSection?.kind === "turn" ? selectedRepository?.name : gitRepository?.name;
  const androidHeaderSubtitle = [
    selectedSection?.title,
    selectedRepositoryName,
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
  const showChangedFilesToggle = panes.supportsAuxiliaryPane && showChangedFilesPane;

  const allFilesHidden = reviewFiles.length === 0 && fileFilter.hiddenCount > 0;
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
            <Button
              label={gt`Show test files`}
              tone="contrast"
              onPress={reviewFileFilter.showAll}
            />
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
    selectedRepositoryName,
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
  const headerTitleText = selectedSection?.title ?? gt`Review changes`;

  return (
    <>
      {showChangedFilesPane ? (
        <Inspector
          revealKey={`${environmentId}:${threadId}`}
          content={{ active: "changes", panes: [{ key: "changes", render: renderInspector }] }}
        />
      ) : null}
      <ReviewHeader
        environmentId={environmentId}
        threadId={threadId}
        title={headerTitleText}
        subtitle={headerSubtitle}
        androidSubtitle={androidHeaderSubtitle}
        selectedThreadCwd={selectedThreadCwd}
        showThreadGitMenu={showThreadActions}
        sectionMenu={sectionMenu}
        selectedSection={selectedSection}
        showSectionToolbar={showSectionToolbar}
        showChangedFilesToggle={showChangedFilesToggle}
        showChangedFilesSheetButton={
          !panes.supportsAuxiliaryPane && showChangedFilesPane && reviewFiles.length > 0
        }
        onOpenChangedFilesSheet={() => setFilesSheetOpen(true)}
        codeWordBreak={appearancePreferences.codeWordBreak}
        onToggleCodeWordBreak={() => setCodeWordBreak(!appearancePreferences.codeWordBreak)}
        selectedRepositoryKey={selectedRepository?.key ?? null}
        onSelectRepository={handleSelectRepository}
        fileFilter={reviewFileFilter}
        onRefresh={handlePullToRefresh}
        onSelectSection={handleSelectSection}
        onReturnToThread={handleReturnToThread}
      />

      <ScreenContent>
        <View className="flex-1 bg-sheet">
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
                    contentInsetBottom={bottomContentInset}
                    initialFileId={nativeInitialFileId}
                    nativeViewRef={nativeReviewDiffViewRef}
                    rowHeight={nativeReviewDiffStyle.rowHeight}
                    rowsJson={nativeBridge.rowsJson}
                    selectedRowIdsJson={nativeBridge.selectedRowIdsJson}
                    styleJson={nativeBridge.styleJson}
                    themeJson={nativeBridge.themeJson}
                    tokensPatchJson={nativeBridge.tokensPatchJson}
                    tokensResetKey={nativeBridge.tokensResetKey}
                    viewedFileIdsJson={nativeBridge.viewedFileIdsJson}
                    onDebug={handleNativeDebug}
                    {...(showThreadActions ? { onPressLine: commentSelection.onPressLine } : {})}
                    onVisibleFileChange={handleVisibleFileChange}
                    onToggleComment={nativeBridge.onToggleComment}
                    onToggleFile={handleNativeToggleFile}
                    onToggleViewedFile={handleNativeToggleViewedFile}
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
              contentInset={{ top: topContentInset, bottom: bottomContentInset }}
              contentOffset={{ x: 0, y: -topContentInset }}
              automaticallyAdjustsScrollIndicatorInsets={false}
              scrollIndicatorInsets={{ top: topContentInset, bottom: bottomContentInset }}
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
            title={commentSelection.selectionAction?.title ?? null}
            onOpenComment={commentSelection.selectionAction?.onOpenComment ?? null}
            onClear={commentSelection.clearSelection}
          />
        </View>
      </ScreenContent>
      {filesSheetOpen && !panes.supportsAuxiliaryPane && showChangedFilesPane ? (
        <Sheet title={gt`Changed files`} onClose={() => setFilesSheetOpen(false)}>
          <ReviewFileNavigatorList
            files={nativeReviewDiffData.files}
            sectionId={selectedSection?.id ?? null}
            onSelectFile={(fileId) => {
              setFilesSheetOpen(false);
              void handleSelectFile(fileId);
            }}
          />
        </Sheet>
      ) : null}
    </>
  );
}
