import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { deriveWorkspaceMutationId } from "@t3tools/client-runtime/state/threads";
import type {
  EnvironmentId,
  OrchestrationV2DelegatedFrom,
  ProjectContextSnapshot,
  ProjectId,
  ProjectLibraryItem,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowLeftIcon,
  ArrowUpRightIcon,
  BookMarkedIcon,
  BookTextIcon,
  BotIcon,
  ChevronDownIcon,
  CornerLeftUpIcon,
  FileDiffIcon,
  LayoutGridIcon,
  MessageSquareIcon,
  PanelRightCloseIcon,
  ServerIcon,
  SquareIcon,
  WifiOffIcon,
} from "lucide-react";
import { lazy, Suspense, useState } from "react";

import { ComposerHandleContext } from "~/composerHandleContext";
import { useDiffPanelStore, type ToolCallDiffTarget } from "~/diffPanelStore";
import { FileMetadataThreadProvider } from "~/hooks/FileMetadataThreadProvider";
import { useWorkspaceRevision } from "~/hooks/useWorkspaceRevision";
import type { SideChatParentPanel } from "~/lib/sideChatPane";
import { cn } from "~/lib/utils";
import { linkedThreadSurface } from "~/linkedThreadSurface";
import type { ProviderInstanceEntry } from "~/providerInstances";
import {
  useQuietThreadProjection,
  useQuietThreadShell,
  useThreadCheckpointSummaries,
} from "~/state/entities";
import { primaryServerKeybindingsAtom, serverEnvironment } from "~/state/server";
import { useEnvironmentShellHasSnapshot } from "~/state/shell";
import { textDirection } from "~/textDirection";
import { useThreadPopout } from "~/threadPopoutStore";
import ChatView from "../ChatView";
import { PoppedOutThreadState } from "../ThreadPopoutHost";
import { BackgroundThreadContext } from "../chat/backgroundThread";
import { LinkedThreadPane } from "../chat/LinkedThreadPane";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import SideThreadPane from "../chat/SideThreadPane";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  groupWorkerCardsByColumn,
  type CoordinatorFilePreviewTarget,
  type CoordinatorWorkerCardModel,
  type RemoteCoordinatorDestination,
  type WorkerEnvironmentMeta,
  type WorkerKanbanColumn,
} from "./coordinatorHub.logic";
import type { CoordinatorBoardScope } from "./coordinatorHubStore";
import {
  coordinatorDrillInFallbackMode,
  coordinatorFileBaseName,
  isCoordinatorDrillInMode,
  type CoordinatorRightPaneMode,
} from "./coordinatorNavigation";
import { CoordinatorWorkerCard } from "./CoordinatorWorkerCard";
import { ProjectContextPanel } from "./ProjectContextPanel";
import { ProjectLibraryPanel, type LibraryEnvironmentOption } from "./ProjectLibraryPanel";

const DiffPanel = lazy(() => import("../DiffPanel"));
const FilePreviewPanel = lazy(() => import("../files/FilePreviewPanel"));

export type { CoordinatorFilePreviewTarget, CoordinatorRightPaneMode };

const COLUMN_META: ReadonlyArray<{
  readonly key: WorkerKanbanColumn;
  readonly label: string;
  readonly dotClassName: string;
}> = [
  {
    key: "needs_attention",
    label: msg("Needs you"),
    dotClassName: "bg-warning",
  },
  {
    key: "running",
    label: msg("In progress"),
    dotClassName: "bg-info animate-status-pulse",
  },
  {
    key: "completed",
    label: msg("Ready for review"),
    dotClassName: "bg-success",
  },
  {
    key: "failed",
    label: msg("Failed / stopped"),
    dotClassName: "bg-destructive",
  },
];

function EmbeddedWorkerDiffView(props: {
  readonly threadRef: ScopedThreadRef;
  readonly visible: boolean;
}) {
  const projection = useQuietThreadProjection(props.threadRef)?.projection ?? null;
  const checkpoints = useThreadCheckpointSummaries(props.threadRef);
  const mutationId = projection
    ? deriveWorkspaceMutationId(
        projection.visibleTurnItems,
        checkpoints.at(-1)?.completedAt ?? null,
      )
    : null;
  const revision = useWorkspaceRevision({
    threadKey: scopedThreadKey(props.threadRef),
    unloaded: projection === null,
    mutationId,
  });

  return (
    <Suspense fallback={null}>
      <DiffPanel
        key={scopedThreadKey(props.threadRef)}
        mode="embedded"
        threadRef={props.threadRef}
        composerDraftTarget={props.threadRef}
        workspaceMutationId={revision.revision}
        visible={props.visible}
      />
    </Suspense>
  );
}

function EmbeddedLibraryFileView(props: {
  readonly environmentId: EnvironmentId;
  readonly filePath: string;
  readonly target: CoordinatorFilePreviewTarget;
  readonly onOpenFile: (nextRelativePath: string) => void;
}) {
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const availableEditors = serverConfig?.availableEditors ?? [];
  const sourceKey = `${props.environmentId}:${props.target.workspaceRoot}:${props.filePath}`;
  const [folderState, setFolderState] = useState<{
    readonly sourceKey: string;
    readonly relativePath: string | null;
    readonly folderTrail: string | undefined;
  } | null>(null);
  const [pendingPath, setPendingPath] = useState<string | null>(null);

  const effectiveRelativePath =
    folderState?.sourceKey === sourceKey ? folderState.relativePath : props.filePath;
  const effectiveFolderTrail =
    folderState?.sourceKey === sourceKey ? folderState.folderTrail : undefined;

  return (
    <FileMetadataThreadProvider
      threadRef={props.target.threadRef}
      cwd={props.target.workspaceRoot}
      checkpoints={undefined}
      checkpointScopes={undefined}
    >
      <Suspense fallback={null}>
        <FilePreviewPanel
          key={`${props.environmentId}:${props.target.workspaceRoot}`}
          environmentId={props.environmentId}
          cwd={props.target.workspaceRoot}
          projectName={props.target.projectName}
          projectId={props.target.projectId}
          threadRef={props.target.threadRef}
          composerDraftTarget={props.target.composerDraftTarget}
          keybindings={keybindings}
          availableEditors={availableEditors}
          openInShortcutEnabled={false}
          relativePath={effectiveRelativePath}
          revealLine={null}
          revealRequestId={0}
          onOpenFile={(nextRelativePath) => {
            setFolderState(null);
            props.onOpenFile(nextRelativePath);
          }}
          onNavigateFolder={(nextRelativePath, nextFolderTrail) => {
            setFolderState({
              sourceKey,
              relativePath: nextRelativePath === "" ? null : nextRelativePath,
              folderTrail: nextFolderTrail,
            });
          }}
          folderTrail={effectiveFolderTrail}
          onPendingChange={(path, pending) => {
            setPendingPath((current) => (pending ? path : current === path ? null : current));
          }}
          selectedFilePending={
            effectiveRelativePath !== null && pendingPath === effectiveRelativePath
          }
          workspaceMutationId={null}
          defaultExplorerOpen={false}
        />
      </Suspense>
    </FileMetadataThreadProvider>
  );
}

function WorkerProviderGlyph(props: { readonly entry: ProviderInstanceEntry | undefined }) {
  if (!props.entry) {
    return <BotIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
  }
  return (
    <ProviderInstanceIcon
      driverKind={props.entry.driverKind}
      displayName={props.entry.displayName}
      accentColor={props.entry.accentColor}
      acpRegistryAgentId={props.entry.acpRegistryAgentId}
      acpRegistryIconUrl={props.entry.acpRegistryIconUrl}
      size="compact"
      iconClassName="size-3.5 shrink-0"
      className="z-auto"
    />
  );
}

function ConnectedWorkerThreadPane(props: {
  readonly workerRef: ScopedThreadRef;
  readonly onOpenDiff: (target: ToolCallDiffTarget) => void;
  readonly onRunShellCommand: (sourceRef: ScopedThreadRef, command: string) => void;
}) {
  const gt = useGT();
  const shell = useQuietThreadShell(props.workerRef);
  const snapshotLoaded = useEnvironmentShellHasSnapshot(props.workerRef.environmentId);
  const poppedOut = useThreadPopout(props.workerRef) !== undefined;
  const workerPanel: SideChatParentPanel = {
    hostRef: props.workerRef,
    openToolDiff: props.onOpenDiff,
    runShellCommand: (command) => props.onRunShellCommand(props.workerRef, command),
    runShellCommandTargetsOwnCheckout: true,
  };

  return (
    <div
      data-side-chat-pane={props.workerRef.threadId}
      data-testid="remote-worker-thread-pane"
      className="flex min-h-0 flex-1 flex-col"
    >
      {poppedOut ? (
        <PoppedOutThreadState threadRef={props.workerRef} />
      ) : shell === null ? (
        <p className="p-4 text-xs text-muted-foreground" role="status">
          {snapshotLoaded ? gt`This thread is no longer available.` : gt`Loading the thread…`}
        </p>
      ) : (
        <BackgroundThreadContext value>
          <ComposerHandleContext value={null}>
            <ChatView
              environmentId={props.workerRef.environmentId}
              threadId={props.workerRef.threadId}
              routeKind="server"
              embedded={workerPanel}
            />
          </ComposerHandleContext>
        </BackgroundThreadContext>
      )}
    </div>
  );
}

function RemoteCoordinatorNoticeBar(props: {
  readonly destination: RemoteCoordinatorDestination;
  readonly onJump: () => void;
}) {
  return (
    <div
      data-testid="remote-coordinator-notice"
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-info/25 bg-info/8 px-3 py-2 text-xs text-foreground"
    >
      <span className="inline-flex min-w-0 flex-1 items-center gap-1.5 text-2xs leading-snug">
        <CornerLeftUpIcon aria-hidden className="size-3.5 shrink-0 text-info-foreground" />
        <span className="min-w-0 truncate">
          {props.destination.isCoordinator ? (
            <T>
              Coordinator runs on{" "}
              <strong className="font-medium">
                <Var>{props.destination.environmentLabel}</Var>
              </strong>
            </T>
          ) : (
            <T>
              Dispatched from{" "}
              <strong className="font-medium">
                <Var>{props.destination.environmentLabel}</Var>
              </strong>
            </T>
          )}
        </span>
      </span>
      <Button size="micro" variant="outline" onClick={props.onJump}>
        <ArrowUpRightIcon aria-hidden />
        {props.destination.isCoordinator ? <T>Open Coordinator</T> : <T>Open parent</T>}
      </Button>
    </div>
  );
}

export interface CoordinatorKanbanWallProps {
  readonly electron: boolean;
  readonly inSheet?: boolean;
  readonly visible?: boolean;
  readonly mode: CoordinatorRightPaneMode;
  readonly scope: CoordinatorBoardScope;
  readonly coordinatorRef: ScopedThreadRef | null;
  readonly cards: ReadonlyArray<CoordinatorWorkerCardModel>;
  readonly dispatchedCount: number;
  readonly projectTotalCount: number;
  readonly providerEntriesByEnvironment: ReadonlyMap<
    string,
    ReadonlyMap<string, ProviderInstanceEntry>
  >;
  readonly ownEnvironmentsById: ReadonlyMap<EnvironmentId, WorkerEnvironmentMeta>;
  readonly linkedEnvironmentLabels: ReadonlyMap<EnvironmentId, string>;
  readonly operableEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly wakeCheckEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly stoppingCardId: string | null;
  readonly wakingCardIds: ReadonlySet<string>;
  readonly canOperate: boolean;
  readonly parentPanel: SideChatParentPanel | null;
  readonly onRunShellCommand: (sourceRef: ScopedThreadRef, command: string) => void;
  readonly contextEnvironmentId: EnvironmentId | null;
  readonly contextProjectId: ProjectId | null;
  readonly environments: ReadonlyArray<LibraryEnvironmentOption>;
  readonly projectContextSnapshot: ProjectContextSnapshot | null;
  readonly projectContextPending: boolean;
  readonly projectContextError: string | null;
  readonly onRefreshProjectContext: () => void;
  readonly onOpenLibraryFile: (item: ProjectLibraryItem) => void;
  readonly onOpenLibraryThread: (item: ProjectLibraryItem) => void;
  readonly onScopeChange: (scope: CoordinatorBoardScope) => void;
  readonly onModeChange: (mode: CoordinatorRightPaneMode) => void;
  readonly onBackFromDrillIn?: () => void;
  readonly onCollapse: () => void;
  readonly onOpenMainView: (threadRef: ScopedThreadRef) => void;
  readonly onStopWorker: (card: CoordinatorWorkerCardModel) => void;
  readonly onWakeCheckWorker: (card: CoordinatorWorkerCardModel) => void;
  readonly resolveFilePreviewTarget?: (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId | null;
    readonly threadShell: EnvironmentThreadShell | null;
  }) => CoordinatorFilePreviewTarget | null;
  readonly resolveRemoteCoordinator?: (input: {
    readonly workerRef: ScopedThreadRef;
    readonly delegatedFrom: OrchestrationV2DelegatedFrom | null;
    readonly fallbackLabel?: string | null;
  }) => RemoteCoordinatorDestination | null;
  readonly onJumpToRemoteCoordinator?: (
    destination: RemoteCoordinatorDestination,
    viaEnvironmentId: EnvironmentId,
  ) => void;
}

export function CoordinatorKanbanWall(props: CoordinatorKanbanWallProps) {
  const { electron, mode, scope, cards, coordinatorRef } = props;
  const gt = useGT();
  const m = useMessages();
  const [collapsedColumns, setCollapsedColumns] = useState<ReadonlySet<WorkerKanbanColumn>>(
    () => new Set(),
  );
  const [focusedColumn, setFocusedColumn] = useState<WorkerKanbanColumn | null>(null);

  const grouped = groupWorkerCardsByColumn(cards);
  const effectiveFocusedColumn =
    focusedColumn !== null && grouped[focusedColumn].length > 0 ? focusedColumn : null;
  const inspectableCards = cards.filter(
    (card): card is CoordinatorWorkerCardModel & { readonly threadRef: ScopedThreadRef } =>
      card.threadRef !== null,
  );
  const diffableCards = inspectableCards.filter((card) => card.hasDiffTarget);
  const activeWorkerRef = mode.kind === "diff" || mode.kind === "thread" ? mode.workerRef : null;
  const activeWorkerKey = activeWorkerRef ? scopedThreadKey(activeWorkerRef) : null;
  const activeCard =
    activeWorkerKey === null
      ? null
      : (inspectableCards.find((card) => scopedThreadKey(card.threadRef) === activeWorkerKey) ??
        null);
  const activeWorkerShell = useQuietThreadShell(activeWorkerRef);
  const activeWorkerOwnEnv = activeWorkerRef
    ? props.ownEnvironmentsById.get(activeWorkerRef.environmentId)
    : undefined;
  const activeWorkerConnected = activeWorkerOwnEnv?.connected === true;
  const activeWorkerLinkedLabel = activeWorkerRef
    ? props.linkedEnvironmentLabels.get(activeWorkerRef.environmentId)
    : undefined;
  const activeWorkerIsRemote =
    activeWorkerRef !== null &&
    coordinatorRef !== null &&
    activeWorkerRef.environmentId !== coordinatorRef.environmentId;
  const activeWorkerEnvLabel =
    activeWorkerRef === null
      ? null
      : (activeWorkerOwnEnv?.label ??
        activeWorkerLinkedLabel ??
        activeCard?.remoteEnvironmentLabel ??
        null);
  const activeWorkerCanDiff =
    activeWorkerRef !== null && (activeCard ? activeCard.hasDiffTarget : activeWorkerConnected);
  const activeWorkerDelegatedFrom =
    activeWorkerShell?.delegatedFrom ?? activeCard?.delegatedFrom ?? null;
  const activeWorkerRemoteCoordinator =
    activeWorkerRef !== null && props.resolveRemoteCoordinator
      ? props.resolveRemoteCoordinator({
          workerRef: activeWorkerRef,
          delegatedFrom: activeWorkerDelegatedFrom,
          fallbackLabel: activeWorkerShell?.linkOrigin?.label ?? null,
        })
      : null;
  const showRemoteCoordinatorNotice =
    activeWorkerRemoteCoordinator !== null &&
    (coordinatorRef === null ||
      coordinatorRef.environmentId !== activeWorkerRemoteCoordinator.environmentId ||
      coordinatorRef.threadId !== activeWorkerRemoteCoordinator.threadId);

  const toggleColumn = (column: WorkerKanbanColumn) => {
    setCollapsedColumns((current) => {
      const next = new Set(current);
      if (!next.delete(column)) next.add(column);
      return next;
    });
  };

  const toggleFocusedColumn = (column: WorkerKanbanColumn) => {
    setFocusedColumn((current) => (current === column ? null : column));
  };

  const resolveProviderEntry = (
    card: CoordinatorWorkerCardModel,
  ): ProviderInstanceEntry | undefined => {
    if (!card.providerInstanceId || !card.threadRef) return undefined;
    return props.providerEntriesByEnvironment
      .get(card.threadRef.environmentId)
      ?.get(card.providerInstanceId);
  };

  const handleOpenDiffForCard = (card: CoordinatorWorkerCardModel) => {
    if (!card.threadRef) return;
    props.onModeChange({ kind: "diff", workerRef: card.threadRef });
  };

  const handleOpenThreadForCard = (card: CoordinatorWorkerCardModel) => {
    if (!card.threadRef) return;
    props.onModeChange({ kind: "thread", workerRef: card.threadRef });
  };

  const handleSelectDiffWorker = (nextKey: string | null) => {
    if (!nextKey) return;
    const matched = diffableCards.find((card) => scopedThreadKey(card.threadRef) === nextKey);
    if (matched) props.onModeChange({ kind: "diff", workerRef: matched.threadRef });
  };

  const activeLibraryCount =
    props.projectContextSnapshot?.libraryItems.filter((item) => item.archivedAt === null).length ??
    0;
  const firstDiffable = diffableCards[0] ?? null;
  const visibleColumns =
    effectiveFocusedColumn !== null
      ? COLUMN_META.filter((column) => column.key === effectiveFocusedColumn)
      : COLUMN_META;
  const applyWcoHeaderReserve = !props.inSheet;
  const activeWorkerTitle = activeWorkerShell?.title.trim() || activeCard?.title || gt`Worker`;
  const activeCardCanOperate =
    activeCard !== null &&
    activeCard.threadRef !== null &&
    props.operableEnvironmentIds.has(activeCard.threadRef.environmentId) &&
    (!activeCard.isRemote || activeCard.remoteConnectionState === "connected");
  const canStopActiveWorker =
    activeCard !== null && activeCard.active && props.canOperate && activeCardCanOperate;
  const visible = props.visible ?? true;
  const isThreadDrilledDiff = mode.kind === "diff" && mode.returnPane === "thread";
  const isDrillIn = isCoordinatorDrillInMode(mode);
  const drillInReturnPane =
    mode.kind === "file"
      ? mode.returnPane
      : mode.kind === "thread"
        ? (mode.returnPane ?? "board")
        : "board";
  const handleBackFromDrillIn = () => {
    if (props.onBackFromDrillIn) {
      props.onBackFromDrillIn();
      return;
    }
    if (isCoordinatorDrillInMode(mode)) {
      props.onModeChange(coordinatorDrillInFallbackMode(mode));
    }
  };
  const activeFileTitle =
    mode.kind === "file" ? mode.title.trim() || coordinatorFileBaseName(mode.filePath) : "";
  const activeFileIsRemote =
    mode.kind === "file" &&
    coordinatorRef !== null &&
    mode.environmentId !== coordinatorRef.environmentId;
  const activeFileOwnEnv =
    mode.kind === "file" ? props.ownEnvironmentsById.get(mode.environmentId) : undefined;
  const activeFileEnvLabel =
    mode.kind === "file"
      ? (activeFileOwnEnv?.label ?? props.linkedEnvironmentLabels.get(mode.environmentId) ?? null)
      : null;
  const activeFileThreadRef =
    mode.kind === "file" && mode.threadId !== undefined
      ? scopeThreadRef(mode.environmentId, mode.threadId)
      : null;
  const activeFileThreadShell = useQuietThreadShell(activeFileThreadRef);
  const activeFileTarget =
    mode.kind === "file"
      ? (props.resolveFilePreviewTarget?.({
          environmentId: mode.environmentId,
          threadId: mode.threadId ?? null,
          threadShell: activeFileThreadShell,
        }) ?? null)
      : null;

  const panelTabs = !isDrillIn ? (
    <div className="min-w-0 max-w-full overflow-hidden @max-[24rem]/board:[&_[data-slot=toggle]]:gap-1 @max-[24rem]/board:[&_[data-slot=toggle]]:px-1.5">
      <ToggleGroup
        aria-label={gt`Right panel view`}
        variant="segmented"
        value={[mode.kind]}
        onValueChange={(value) => {
          const next = value[0];
          if (next === "board") {
            props.onModeChange({ kind: "board" });
          } else if (next === "diff" && firstDiffable !== null) {
            props.onModeChange({ kind: "diff", workerRef: firstDiffable.threadRef });
          } else if (next === "library") {
            props.onModeChange({ kind: "library" });
          } else if (next === "context") {
            props.onModeChange({ kind: "context" });
          }
        }}
      >
        <Toggle value="board" aria-label={gt`Desks`} title={gt`Desks`}>
          <LayoutGridIcon aria-hidden className="size-3.5" />
          <span className="hidden @min-[24rem]/board:inline [[data-pressed]_&]:inline">
            <T>Desks</T>
          </span>
          <span className="text-2xs tabular-nums text-muted-foreground">{cards.length}</span>
        </Toggle>
        <Toggle
          value="diff"
          aria-label={gt`Diff`}
          title={gt`Diff`}
          disabled={mode.kind !== "diff" && firstDiffable === null}
        >
          <FileDiffIcon aria-hidden className="size-3.5" />
          <span className="hidden @min-[24rem]/board:inline [[data-pressed]_&]:inline">
            <T>Diff</T>
          </span>
        </Toggle>
        <Toggle value="library" aria-label={gt`Library`} title={gt`Library`}>
          <BookMarkedIcon aria-hidden className="size-3.5" />
          <span className="hidden @min-[24rem]/board:inline [[data-pressed]_&]:inline">
            <T>Library</T>
          </span>
          {activeLibraryCount > 0 ? (
            <span className="text-2xs tabular-nums text-muted-foreground">
              {activeLibraryCount}
            </span>
          ) : null}
        </Toggle>
        <Toggle value="context" aria-label={gt`Context`} title={gt`Context`}>
          <BookTextIcon aria-hidden className="size-3.5" />
          <span className="hidden @min-[24rem]/board:inline [[data-pressed]_&]:inline">
            <T>Context</T>
          </span>
          {props.projectContextSnapshot !== null &&
          (props.projectContextSnapshot.instructions.trim().length > 0 ||
            props.projectContextSnapshot.memories.some((entry) => entry.status === "active")) ? (
            <span aria-hidden className="size-1.5 rounded-full bg-primary" />
          ) : null}
        </Toggle>
      </ToggleGroup>
    </div>
  ) : null;

  return (
    <aside
      data-testid="coordinator-kanban-wall"
      className="@container/board flex h-full min-h-0 flex-col border-l border-border/60 bg-sidebar/35 dark:bg-card/20"
    >
      <header
        className={cn(
          "flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center gap-2 border-b border-border/60 px-3",
          electron && !props.inSheet && "drag-region",
          applyWcoHeaderReserve && "wco:pr-(--workspace-native-controls-inset)",
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden [-webkit-app-region:no-drag]">
          {mode.kind === "thread" ? (
            <>
              <SharedTooltipTrigger
                render={
                  <Button
                    size="xs"
                    variant="ghost"
                    aria-label={
                      drillInReturnPane === "library" ? gt`Back to Library` : gt`Back to Desks`
                    }
                    onClick={handleBackFromDrillIn}
                  >
                    <ArrowLeftIcon aria-hidden />
                    <span
                      className={cn(
                        "hidden @min-[28rem]/board:inline",
                        applyWcoHeaderReserve && "wco:hidden",
                      )}
                    >
                      {drillInReturnPane === "library" ? <T>Library</T> : <T>Desks</T>}
                    </span>
                  </Button>
                }
                label={drillInReturnPane === "library" ? gt`Back to Library` : gt`Back to Desks`}
                side="bottom"
              />
              <span
                className="min-w-0 flex-1 truncate text-xs font-medium text-foreground"
                dir={textDirection(activeWorkerTitle)}
              >
                {activeWorkerTitle}
              </span>
              {activeWorkerIsRemote && activeWorkerEnvLabel ? (
                <span
                  className={cn(
                    "hidden min-w-0 shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-3xs font-medium @min-[26rem]/board:inline-flex",
                    activeWorkerConnected || activeWorkerLinkedLabel !== undefined
                      ? "bg-info/10 text-info-foreground"
                      : "bg-muted text-muted-foreground",
                  )}
                >
                  {activeWorkerConnected || activeWorkerLinkedLabel !== undefined ? (
                    <ServerIcon aria-hidden className="size-2.5 shrink-0" />
                  ) : (
                    <WifiOffIcon aria-hidden className="size-2.5 shrink-0" />
                  )}
                  <span className="max-w-24 truncate">{activeWorkerEnvLabel}</span>
                </span>
              ) : null}
            </>
          ) : mode.kind === "file" ? (
            <>
              <SharedTooltipTrigger
                render={
                  <Button
                    size="xs"
                    variant="ghost"
                    aria-label={
                      mode.returnPane === "library" ? gt`Back to Library` : gt`Back to Desks`
                    }
                    onClick={handleBackFromDrillIn}
                  >
                    <ArrowLeftIcon aria-hidden />
                    <span
                      className={cn(
                        "hidden @min-[24rem]/board:inline",
                        applyWcoHeaderReserve && "wco:hidden",
                      )}
                    >
                      {mode.returnPane === "library" ? <T>Library</T> : <T>Desks</T>}
                    </span>
                  </Button>
                }
                label={mode.returnPane === "library" ? gt`Back to Library` : gt`Back to Desks`}
                side="bottom"
              />
              <span
                className="min-w-0 flex-1 truncate text-xs font-medium text-foreground"
                dir={textDirection(activeFileTitle)}
              >
                {activeFileTitle}
              </span>
              {activeFileIsRemote && activeFileEnvLabel ? (
                <span className="hidden min-w-0 shrink-0 items-center gap-1 rounded-full bg-info/10 px-2 py-0.5 text-3xs font-medium text-info-foreground @min-[26rem]/board:inline-flex">
                  <ServerIcon aria-hidden className="size-2.5 shrink-0" />
                  <span className="max-w-24 truncate">{activeFileEnvLabel}</span>
                </span>
              ) : null}
            </>
          ) : isThreadDrilledDiff ? (
            <>
              <SharedTooltipTrigger
                render={
                  <Button
                    size="xs"
                    variant="ghost"
                    aria-label={gt`Back to worker`}
                    onClick={handleBackFromDrillIn}
                  >
                    <ArrowLeftIcon aria-hidden />
                    <span
                      className={cn(
                        "hidden @min-[24rem]/board:inline",
                        applyWcoHeaderReserve && "wco:hidden",
                      )}
                    >
                      <T>Worker</T>
                    </span>
                  </Button>
                }
                label={gt`Back to worker`}
                side="bottom"
              />
              <span
                className="min-w-0 flex-1 truncate text-xs font-medium text-foreground"
                dir={textDirection(activeWorkerTitle)}
              >
                {activeWorkerTitle}
              </span>
              {activeWorkerIsRemote && activeWorkerEnvLabel ? (
                <span
                  className={cn(
                    "hidden min-w-0 shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-3xs font-medium @min-[26rem]/board:inline-flex",
                    activeWorkerConnected || activeWorkerLinkedLabel !== undefined
                      ? "bg-info/10 text-info-foreground"
                      : "bg-muted text-muted-foreground",
                  )}
                >
                  {activeWorkerConnected || activeWorkerLinkedLabel !== undefined ? (
                    <ServerIcon aria-hidden className="size-2.5 shrink-0" />
                  ) : (
                    <WifiOffIcon aria-hidden className="size-2.5 shrink-0" />
                  )}
                  <span className="max-w-24 truncate">{activeWorkerEnvLabel}</span>
                </span>
              ) : null}
            </>
          ) : (
            <>
              <div
                className={cn(
                  "min-w-0 flex-1 overflow-hidden",
                  applyWcoHeaderReserve && "wco:hidden",
                )}
              >
                {panelTabs}
              </div>
              {applyWcoHeaderReserve ? (
                <div className="hidden min-w-0 flex-1 items-center gap-1.5 text-xs font-medium text-foreground wco:flex">
                  {mode.kind === "board" ? (
                    <>
                      <LayoutGridIcon
                        aria-hidden
                        className="size-3.5 shrink-0 text-muted-foreground"
                      />
                      <span className="truncate">
                        <T>Desks</T>
                      </span>
                      <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                        {cards.length}
                      </span>
                    </>
                  ) : mode.kind === "diff" ? (
                    <>
                      <FileDiffIcon
                        aria-hidden
                        className="size-3.5 shrink-0 text-muted-foreground"
                      />
                      <span className="truncate">
                        <T>Diff</T>
                      </span>
                    </>
                  ) : mode.kind === "library" ? (
                    <>
                      <BookMarkedIcon
                        aria-hidden
                        className="size-3.5 shrink-0 text-muted-foreground"
                      />
                      <span className="truncate">
                        <T>Library</T>
                      </span>
                      {activeLibraryCount > 0 ? (
                        <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                          {activeLibraryCount}
                        </span>
                      ) : null}
                    </>
                  ) : (
                    <>
                      <BookTextIcon
                        aria-hidden
                        className="size-3.5 shrink-0 text-muted-foreground"
                      />
                      <span className="truncate">
                        <T>Context</T>
                      </span>
                    </>
                  )}
                </div>
              ) : null}
            </>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]">
          {mode.kind === "thread" ? (
            <>
              {activeWorkerCanDiff ? (
                <SharedTooltipTrigger
                  render={
                    <Button
                      size="icon-xs"
                      variant="ghost-muted"
                      aria-label={gt`Diff`}
                      onClick={() =>
                        props.onModeChange({
                          kind: "diff",
                          workerRef: mode.workerRef,
                          returnPane: "thread",
                          ...(mode.returnPane === "library" ? { threadReturnPane: "library" } : {}),
                        })
                      }
                    >
                      <FileDiffIcon aria-hidden />
                    </Button>
                  }
                  label={gt`Diff`}
                  side="bottom"
                />
              ) : null}
              {canStopActiveWorker ? (
                <SharedTooltipTrigger
                  render={
                    <Button
                      size="icon-xs"
                      variant="ghost-destructive"
                      aria-label={gt`Stop worker`}
                      disabled={props.stoppingCardId === activeCard.id}
                      onClick={() => props.onStopWorker(activeCard)}
                    >
                      {props.stoppingCardId === activeCard.id ? (
                        <Spinner size="xs" />
                      ) : (
                        <SquareIcon aria-hidden className="size-3 fill-current" />
                      )}
                    </Button>
                  }
                  label={gt`Stop worker`}
                  side="bottom"
                />
              ) : null}
              <SharedTooltipTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`Open in main view`}
                    onClick={() => props.onOpenMainView(mode.workerRef)}
                  >
                    <ArrowUpRightIcon aria-hidden />
                  </Button>
                }
                label={gt`Open in main view`}
                side="bottom"
              />
            </>
          ) : null}
          <SharedTooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Hide worker board`}
                onClick={props.onCollapse}
              >
                <PanelRightCloseIcon aria-hidden />
              </Button>
            }
            label={gt`Hide worker board`}
            side="bottom"
          />
        </div>
      </header>

      {!isDrillIn && applyWcoHeaderReserve ? (
        <div className="hidden shrink-0 items-center border-b border-border/60 px-2.5 py-1.5 wco:flex">
          {panelTabs}
        </div>
      ) : null}

      {mode.kind === "board" ? (
        <>
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/45 px-3 py-2">
            <div className="inline-flex items-center gap-0.5 rounded-md bg-input/35 p-0.5">
              <button
                type="button"
                onClick={() => {
                  setFocusedColumn(null);
                  props.onScopeChange("coordinator");
                }}
                className={cn(
                  "inline-flex h-5.5 cursor-pointer items-center gap-1 rounded-sm px-2 text-2xs font-medium transition-colors",
                  scope === "coordinator"
                    ? "bg-background text-foreground shadow-xs/10 dark:bg-input/70"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <T>Dispatched</T>
                <span className="tabular-nums opacity-70">{props.dispatchedCount}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setFocusedColumn(null);
                  props.onScopeChange("project");
                }}
                className={cn(
                  "inline-flex h-5.5 cursor-pointer items-center gap-1 rounded-sm px-2 text-2xs font-medium transition-colors",
                  scope === "project"
                    ? "bg-background text-foreground shadow-xs/10 dark:bg-input/70"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <T>All project</T>
                <span className="tabular-nums opacity-70">{props.projectTotalCount}</span>
              </button>
            </div>

            <div className="flex items-center gap-1">
              {grouped.needs_attention.length > 0 ? (
                <button
                  type="button"
                  onClick={() => toggleFocusedColumn("needs_attention")}
                  className={cn(
                    "inline-flex h-5.5 cursor-pointer items-center gap-1 rounded-full px-2 text-2xs font-medium tabular-nums transition-colors",
                    effectiveFocusedColumn === "needs_attention"
                      ? "bg-warning/25 text-warning-foreground ring-1 ring-inset ring-warning/40"
                      : "bg-warning/10 text-warning-foreground hover:bg-warning/18",
                  )}
                >
                  <span aria-hidden className="size-1.5 rounded-full bg-warning" />
                  <T>
                    <Var>{grouped.needs_attention.length}</Var> waiting
                  </T>
                </button>
              ) : null}
              {grouped.running.length > 0 ? (
                <button
                  type="button"
                  onClick={() => toggleFocusedColumn("running")}
                  className={cn(
                    "inline-flex h-5.5 cursor-pointer items-center gap-1 rounded-full px-2 text-2xs font-medium tabular-nums transition-colors",
                    effectiveFocusedColumn === "running"
                      ? "bg-info/25 text-info-foreground ring-1 ring-inset ring-info/40"
                      : "bg-info/10 text-info-foreground hover:bg-info/18",
                  )}
                >
                  <span
                    aria-hidden
                    className="size-1.5 rounded-full bg-info animate-status-pulse"
                  />
                  <T>
                    <Var>{grouped.running.length}</Var> running
                  </T>
                </button>
              ) : null}
              {grouped.needs_attention.length === 0 && grouped.running.length === 0 ? (
                <span className="text-2xs tabular-nums text-muted-foreground">
                  <T>
                    <Var>{grouped.completed.length}</Var> done
                  </T>
                </span>
              ) : null}
            </div>
          </div>

          <ScrollArea className="min-h-0 flex-1">
            <div className="flex flex-col gap-4 p-3">
              {cards.length === 0 ? (
                <div className="flex flex-col items-center justify-center px-4 py-12 text-center">
                  <div aria-hidden className="mb-4 flex w-44 flex-col gap-1.5 opacity-80">
                    <div className="flex items-center gap-2 rounded-md border border-border/60 bg-card/80 px-2.5 py-2">
                      <span className="size-2 rounded-full bg-info/60" />
                      <span className="h-1.5 w-20 rounded-full bg-muted-foreground/20" />
                      <span className="ml-auto h-1.5 w-6 rounded-full bg-muted-foreground/15" />
                    </div>
                    <div className="flex items-center gap-2 rounded-md border border-border/50 bg-card/55 px-2.5 py-2">
                      <span className="size-2 rounded-full bg-success/55" />
                      <span className="h-1.5 w-24 rounded-full bg-muted-foreground/15" />
                      <span className="ml-auto h-1.5 w-5 rounded-full bg-muted-foreground/12" />
                    </div>
                  </div>
                  <p className="text-xs font-medium text-foreground">
                    {scope === "coordinator" ? (
                      <T>No dispatched workers yet</T>
                    ) : (
                      <T>No worker tasks in this project</T>
                    )}
                  </p>
                  <p className="mt-1.5 max-w-xs text-2xs leading-relaxed text-muted-foreground">
                    <T>
                      Describe your goal to the Coordinator on the left. Parallel workers it
                      dispatches appear here with live status and one-click Diff review.
                    </T>
                  </p>
                  {scope === "coordinator" && props.projectTotalCount > 0 ? (
                    <div className="mt-4">
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => props.onScopeChange("project")}
                      >
                        <T>
                          Show all project threads (<Var>{props.projectTotalCount}</Var>)
                        </T>
                      </Button>
                    </div>
                  ) : null}
                </div>
              ) : (
                visibleColumns.map((column) => {
                  const columnCards = grouped[column.key];
                  if (columnCards.length === 0) return null;
                  const collapsed = collapsedColumns.has(column.key);
                  return (
                    <section key={column.key} className="flex flex-col gap-2">
                      <button
                        type="button"
                        aria-expanded={!collapsed}
                        onClick={() => toggleColumn(column.key)}
                        className="group/col-header flex w-full cursor-pointer items-center gap-1.5 rounded-md px-1 py-0.5 text-left text-2xs font-medium tracking-wider text-muted-foreground uppercase transition-colors hover:text-foreground"
                      >
                        <ChevronDownIcon
                          aria-hidden
                          className={cn(
                            "size-3 shrink-0 opacity-65 transition-transform group-hover/col-header:opacity-100",
                            collapsed && "-rotate-90",
                          )}
                        />
                        <span
                          aria-hidden
                          className={cn("size-1.5 shrink-0 rounded-full", column.dotClassName)}
                        />
                        <span className="shrink-0 truncate">{m(column.label)}</span>
                        <span aria-hidden className="mx-1 h-px min-w-3 flex-1 bg-border/45" />
                        <span className="shrink-0 tabular-nums opacity-75">
                          {columnCards.length}
                        </span>
                      </button>
                      {collapsed ? null : (
                        <div className="flex flex-col gap-2">
                          {columnCards.map((card) => {
                            const cardRemoteOrigin =
                              !card.isRemote &&
                              !card.isDelegatedByCoordinator &&
                              card.threadRef !== null &&
                              card.delegatedFrom !== null &&
                              props.resolveRemoteCoordinator
                                ? props.resolveRemoteCoordinator({
                                    workerRef: card.threadRef,
                                    delegatedFrom: card.delegatedFrom,
                                    fallbackLabel: card.childShell?.linkOrigin?.label ?? null,
                                  })
                                : null;
                            const cardCanOperate =
                              card.threadRef !== null &&
                              props.operableEnvironmentIds.has(card.threadRef.environmentId) &&
                              (!card.isRemote || card.remoteConnectionState === "connected");
                            const cardCanWakeCheck =
                              card.threadRef !== null &&
                              props.wakeCheckEnvironmentIds.has(card.threadRef.environmentId) &&
                              (!card.isRemote || card.remoteConnectionState === "connected");
                            return (
                              <CoordinatorWorkerCard
                                key={card.id}
                                card={card}
                                providerEntry={resolveProviderEntry(card)}
                                selected={
                                  card.threadRef !== null &&
                                  activeWorkerKey === scopedThreadKey(card.threadRef)
                                }
                                stopping={props.stoppingCardId === card.id}
                                waking={props.wakingCardIds.has(card.id)}
                                canOperate={cardCanOperate}
                                canWakeCheck={cardCanWakeCheck}
                                remoteOriginLabel={cardRemoteOrigin?.environmentLabel ?? null}
                                onInspectDiff={handleOpenDiffForCard}
                                onInspectThread={handleOpenThreadForCard}
                                onOpenMainView={(target) => {
                                  if (target.threadRef) props.onOpenMainView(target.threadRef);
                                }}
                                onStop={props.onStopWorker}
                                onWakeCheck={props.onWakeCheckWorker}
                              />
                            );
                          })}
                        </div>
                      )}
                    </section>
                  );
                })
              )}
            </div>
          </ScrollArea>
        </>
      ) : mode.kind === "diff" ? (
        <div className="flex min-h-0 flex-1 flex-col bg-background">
          <div className="flex shrink-0 items-center gap-1.5 border-b border-border/50 bg-sidebar/25 px-2.5 py-1.5">
            <div className="min-w-0 flex-1">
              <Select
                value={activeWorkerKey}
                onValueChange={handleSelectDiffWorker}
                disabled={diffableCards.length === 0}
              >
                <SelectTrigger size="xs">
                  <SelectValue>
                    <span className="inline-flex min-w-0 items-center gap-1.5">
                      {activeCard ? (
                        <WorkerProviderGlyph entry={resolveProviderEntry(activeCard)} />
                      ) : null}
                      <span className="truncate">{activeCard?.title ?? gt`Select worker`}</span>
                    </span>
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {diffableCards.map((card) => {
                    const key = scopedThreadKey(card.threadRef);
                    return (
                      <SelectItem key={key} value={key}>
                        <span className="inline-flex min-w-0 items-center gap-1.5">
                          <WorkerProviderGlyph entry={resolveProviderEntry(card)} />
                          <span className="truncate">{card.title}</span>
                        </span>
                      </SelectItem>
                    );
                  })}
                </SelectPopup>
              </Select>
            </div>
            <Button
              size="xs"
              variant="ghost"
              onClick={() => {
                if (mode.returnPane === "thread") {
                  handleBackFromDrillIn();
                  return;
                }
                props.onModeChange({
                  kind: "thread",
                  workerRef: mode.workerRef,
                  returnPane: "board",
                });
              }}
            >
              <MessageSquareIcon aria-hidden />
              <T>Chat</T>
            </Button>
            <SharedTooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`Open worker thread in main view`}
                  onClick={() => props.onOpenMainView(mode.workerRef)}
                >
                  <ArrowUpRightIcon aria-hidden />
                </Button>
              }
              label={gt`Open in main view`}
              side="bottom"
            />
          </div>
          <div className="min-h-0 flex-1 overflow-hidden">
            <EmbeddedWorkerDiffView threadRef={mode.workerRef} visible={visible} />
          </div>
        </div>
      ) : mode.kind === "library" ? (
        <ProjectLibraryPanel
          environmentId={props.contextEnvironmentId}
          projectId={props.contextProjectId}
          items={props.projectContextSnapshot?.libraryItems ?? []}
          environments={props.environments}
          isPending={props.projectContextPending}
          error={props.projectContextError}
          canOperate={props.canOperate}
          onRefresh={props.onRefreshProjectContext}
          onOpenFile={props.onOpenLibraryFile}
          onOpenThread={props.onOpenLibraryThread}
        />
      ) : mode.kind === "context" ? (
        <ProjectContextPanel
          environmentId={props.contextEnvironmentId}
          projectId={props.contextProjectId}
          snapshot={props.projectContextSnapshot}
          isPending={props.projectContextPending}
          error={props.projectContextError}
          canOperate={props.canOperate}
          onRefresh={props.onRefreshProjectContext}
        />
      ) : mode.kind === "file" ? (
        <div
          data-testid="coordinator-library-file-pane"
          className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
        >
          {activeFileTarget !== null ? (
            <EmbeddedLibraryFileView
              environmentId={mode.environmentId}
              filePath={mode.filePath}
              target={activeFileTarget}
              onOpenFile={(nextRelativePath) =>
                props.onModeChange({
                  kind: "file",
                  environmentId: mode.environmentId,
                  ...(mode.threadId !== undefined ? { threadId: mode.threadId } : {}),
                  filePath: nextRelativePath,
                  title: coordinatorFileBaseName(nextRelativePath),
                  returnPane: mode.returnPane,
                })
              }
            />
          ) : (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
              <span className="flex size-10 items-center justify-center rounded-full border border-border/70 bg-muted/60 text-muted-foreground">
                <WifiOffIcon aria-hidden className="size-4" />
              </span>
              <div className="flex max-w-xs flex-col gap-1">
                <p className="text-xs font-medium text-foreground">
                  <T>File preview unavailable</T>
                </p>
                <p className="break-all font-mono text-2xs text-muted-foreground">
                  {mode.filePath}
                </p>
              </div>
              <Button size="xs" variant="outline" onClick={handleBackFromDrillIn}>
                <ArrowLeftIcon aria-hidden />
                {mode.returnPane === "library" ? <T>Back to Library</T> : <T>Back to Desks</T>}
              </Button>
            </div>
          )}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col bg-background">
          {showRemoteCoordinatorNotice &&
          activeWorkerRemoteCoordinator !== null &&
          props.onJumpToRemoteCoordinator ? (
            <RemoteCoordinatorNoticeBar
              destination={activeWorkerRemoteCoordinator}
              onJump={() =>
                props.onJumpToRemoteCoordinator?.(
                  activeWorkerRemoteCoordinator,
                  mode.workerRef.environmentId,
                )
              }
            />
          ) : null}
          {coordinatorRef !== null &&
          coordinatorRef.environmentId === mode.workerRef.environmentId &&
          props.parentPanel !== null ? (
            <SideThreadPane
              key={scopedThreadKey(mode.workerRef)}
              parentRef={coordinatorRef}
              surface={{
                id: `thread:${mode.workerRef.threadId}`,
                kind: "thread",
                threadId: mode.workerRef.threadId as ThreadId,
              }}
              parentPanel={{
                hostRef: props.parentPanel.hostRef,
                runShellCommand: (command: string) =>
                  props.onRunShellCommand(mode.workerRef, command),
                runShellCommandTargetsOwnCheckout: true,
                openToolDiff: (target: ToolCallDiffTarget) => {
                  useDiffPanelStore.getState().selectToolCall(mode.workerRef, target);
                  props.onModeChange({
                    kind: "diff",
                    workerRef: mode.workerRef,
                    returnPane: "thread",
                    ...(mode.returnPane === "library" ? { threadReturnPane: "library" } : {}),
                  });
                },
              }}
              hideHeader
              onClose={handleBackFromDrillIn}
              onBackToSubagents={handleBackFromDrillIn}
              onOpenInMainView={() => props.onOpenMainView(mode.workerRef)}
            />
          ) : activeWorkerConnected ? (
            <ConnectedWorkerThreadPane
              key={scopedThreadKey(mode.workerRef)}
              workerRef={mode.workerRef}
              onRunShellCommand={props.onRunShellCommand}
              onOpenDiff={(target: ToolCallDiffTarget) => {
                useDiffPanelStore.getState().selectToolCall(mode.workerRef, target);
                props.onModeChange({
                  kind: "diff",
                  workerRef: mode.workerRef,
                  returnPane: "thread",
                  ...(mode.returnPane === "library" ? { threadReturnPane: "library" } : {}),
                });
              }}
            />
          ) : coordinatorRef !== null && activeWorkerLinkedLabel !== undefined ? (
            <LinkedThreadPane
              key={`linked:${scopedThreadKey(mode.workerRef)}`}
              panelRef={coordinatorRef}
              surface={linkedThreadSurface({
                viaEnvironmentId: coordinatorRef.environmentId,
                environmentId: mode.workerRef.environmentId,
                threadId: mode.workerRef.threadId,
                label: activeWorkerEnvLabel ?? activeWorkerLinkedLabel,
                title: activeCard?.title ?? null,
              })}
              visible={visible}
              hideHeader
              onBackToSubagents={handleBackFromDrillIn}
              onOpenInMainView={() => props.onOpenMainView(mode.workerRef)}
              onClose={handleBackFromDrillIn}
            />
          ) : (
            <div
              data-testid="remote-worker-offline-pane"
              className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center"
            >
              <span className="flex size-10 items-center justify-center rounded-full border border-border/70 bg-muted/60 text-muted-foreground">
                <WifiOffIcon aria-hidden className="size-4" />
              </span>
              <div className="flex max-w-xs flex-col gap-1">
                <p className="text-xs font-medium text-foreground">
                  {activeWorkerEnvLabel ? (
                    <T>
                      <Var>{activeWorkerEnvLabel}</Var> is offline
                    </T>
                  ) : (
                    <T>Remote environment is offline</T>
                  )}
                </p>
                <p className="text-2xs leading-relaxed text-muted-foreground">
                  <T>
                    This worker stays listed here while its environment is unreachable. Reconnect to
                    inspect live messages or Diff.
                  </T>
                </p>
              </div>
              {activeCard?.summary ? (
                <p className="max-w-xs rounded-lg border border-border/60 bg-card/70 px-3 py-2 text-left text-2xs leading-relaxed text-muted-foreground">
                  {activeCard.summary}
                </p>
              ) : null}
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                <Button size="xs" variant="outline" onClick={handleBackFromDrillIn}>
                  <ArrowLeftIcon aria-hidden />
                  {drillInReturnPane === "library" ? <T>Back to Library</T> : <T>Back to Desks</T>}
                </Button>
                {activeWorkerOwnEnv !== undefined ? (
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => props.onOpenMainView(mode.workerRef)}
                  >
                    <ArrowUpRightIcon aria-hidden />
                    <T>Open in main view</T>
                  </Button>
                ) : (
                  <Button render={<Link to="/settings/connections" />} size="xs" variant="outline">
                    <T>Connections</T>
                  </Button>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </aside>
  );
}
