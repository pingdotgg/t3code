import { useUiTranslation } from "../../lib/useUiTranslation";
import { terminalEnvironment } from "../../state/terminal";
import * as Dialog from "../../components/ui/Dialog";
import { type EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useRememberThreadProject } from "./useRememberThreadProject";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { makeTurnCommandMetadata } from "../../lib/commandMetadata";
import { buildProjectThreadStartTurnInput } from "../../lib/projectThreadStartTurn";
import { armAgentAwarenessLiveActivityForLocalWork } from "../agent-awareness/remoteRegistration";
import { useWorktreeSetup } from "./use-worktree-setup";
import { worktreeSetupAgentStarted } from "@t3tools/client-runtime/worktree-setup";
import { AppBar, type AppBarMenu, type AppBarMenuItem } from "../../components/ui/AppBar";
import { resolveThreadRequest } from "@t3tools/client-runtime/state/thread-status";
import { threadHandoffClosesComposer } from "@t3tools/client-runtime/state/peerLinks";
import {
  StackActions,
  useIsFocused,
  useNavigation,
  useRoute,
  type StaticScreenProps,
} from "@react-navigation/native";
import {
  createContext,
  use,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { msg, useGT, useMessages } from "gt-react-native";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  isProviderNativeSubagentThread,
  MessageId,
  type RunId,
  ThreadId,
  type ProjectScript,
} from "@t3tools/contracts";
import {
  projectScriptCwd,
  projectScriptTargets,
  projectScriptRuntimeEnv,
  projectScriptTerminalInput,
  resolveProjectScripts,
} from "@t3tools/shared/projectScripts";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useConnectionsReady, workspaceConnections } from "../../state/workspace";
import { useEnvironmentShellReadiness, useShellRemovedThread } from "../../state/shell";
import { restoredNewTaskDraftKey } from "../../state/new-task-draft-key";
import { clearPendingThreadCreationOutcome } from "../../state/pending-thread-creation";
import { recoverFailedThreadDraft } from "../../state/recover-failed-thread-draft";
import { useEnvironmentQuery } from "../../state/query";
import { dismissGitActionResult, useGitActionProgress } from "../../state/use-vcs-action-state";
import { vcsEnvironment } from "../../state/vcs";
import { LoadingScreen } from "../../components/LoadingScreen";
import { BotDirectThreadFallback } from "../bot/BotDirectThreadFallback";
import type { BotTabChromeProps } from "../bot/bot-tab-chrome.types";
export type { BotTabChromeProps } from "../bot/bot-tab-chrome.types";
import { useBarOverlap } from "../../components/ui/useBarInset";
import { Platform, Pressable, View } from "react-native";
import { HeaderHeightContext } from "@react-navigation/elements";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useDelayedStatus } from "../../lib/useDelayedStatus";
import { useStableCallback } from "../../lib/useStableCallback";
import { connectionRetryLabel } from "./floating-working-status";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useThreadShell } from "../../state/entities";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../native/native-glass";
import { connectionTone } from "../connection/connectionTone";
import { runtimeConnectionErrorText } from "../connection/environmentStatusText";
import { useRetryEnvironment } from "../connection/useRetryEnvironment";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useRemoteEnvironmentRuntime } from "../../state/use-remote-environment-registry";
import { useKnownTerminalSessions } from "../../state/use-terminal-session";
import { uuidv4 } from "../../lib/uuid";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useSelectedThreadDetailState } from "../../state/use-thread-detail";
import { useThreadSelection } from "../../state/use-thread-selection";
import { GitActionProgressOverlay } from "./GitActionProgressOverlay";
import {
  buildTerminalMenuSessions,
  nextOpenTerminalId,
  resolveProjectScriptTerminalId,
} from "../terminal/terminalMenu";
import {
  resolvePreferredThreadWorktreePath,
  stagePendingTerminalLaunch,
} from "../terminal/terminalLaunchContext";
import type { ThreadDetailScreenProps } from "./ThreadDetailScreen";
import { ThreadScreenBinding, ThreadScreenFallback, ThreadScreenHost } from "./ThreadScreenHost";
import { draftRouteIdentity } from "./thread-route-state";
import { NewTaskDraftRouteScreen, type NewTaskDraftRouteParams } from "./NewTaskDraftRouteScreen";
import { GitOverviewSheet } from "./git/GitOverviewSheet";
import { ThreadAgentsSheet, useThreadHasSubagents } from "./ThreadAgentsSheet";
import { useHardwareKeyboardCommand } from "../keyboard/hardwareKeyboardCommands";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSelectedThreadGitActions } from "../../state/use-selected-thread-git-actions";
import { useSelectedThreadGitState } from "../../state/use-selected-thread-git-state";
import { useSelectedThreadRequests } from "../../state/use-selected-thread-requests";
import { useSelectedThreadWorktree } from "../../state/use-selected-thread-worktree";
import { useMissingWorkspace } from "./useThreadWorkspace";
import { useThreadComposerState } from "../../state/use-thread-composer-state";
import { resolveMergeBackTargetThreadId } from "@t3tools/client-runtime/state/thread-relationships";
import { resolveProjectDisplayTitle } from "@t3tools/client-runtime/state/project-grouping";
import {
  type EnvironmentProject,
  SYNCING_SHOW_DELAY_MS,
} from "@t3tools/client-runtime/state/shell";
import { resolveLatestMergeBackRun } from "@t3tools/client-runtime/state/thread-workflows";
import { threadEnvironment, unconfirmedEnvironmentAtom } from "../../state/threads";
import { threadErrorText } from "@t3tools/client-runtime/state/threads";
import { workspacePreparationRetryRunIds } from "@t3tools/client-runtime/state/turn-item-presentation";
import { useProjects, useSideChats } from "../../state/entities";
import { useMobileProjectGroupingSettings } from "../../state/project-grouping";
import {
  projectThreadContentPresentation,
  THREAD_CONTENT_READY,
  threadSyncStatusLabel,
} from "./threadContentPresentation";
import {
  Inspector,
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
} from "../layout/AdaptiveWorkspaceLayout";
import { ThreadFileNavigatorPane } from "../files/thread-file-navigator-pane";
import { InspectorSheetContext } from "../layout/workspace-inspector-sheet";
import type { InspectorContent } from "../layout/inspector-panes";
import {
  reopenedThreadOutcome,
  threadDetailErrorIsCurrent,
  threadRouteConnectionWait,
  threadRouteIsHydrating,
  threadRouteOpensDraft,
  threadUnavailableReason,
  type ThreadUnavailableReason,
} from "./thread-route-hydration";
import { ThreadHeader } from "./ThreadHeader";
import { resumeThread } from "@t3tools/client-runtime/state/resume-thread";
import {
  useAndroidWorkspaceBack,
  useWorkspaceBackNavigation,
} from "../layout/workspace/useAndroidWorkspaceNavigation";
import { ThreadInspectorHeader, type ThreadInspectorPresentation } from "./thread-inspector-header";
import { InspectorContentScope, ThreadInspectorPreview } from "./thread-inspector-preview";
import { useStartSideChat } from "./useStartSideChat";
import { useThreadStatusAnnouncements } from "./useThreadStatusAnnouncements";
import type { ThreadInspectorMode, ThreadInspectorTarget } from "./thread-inspector-navigation";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import {
  forgetWorkspaceThread,
  workspaceThreadReopening,
} from "../layout/workspace/workspace-selection-store";

function firstRouteParam(value: string | string[] | undefined): string | null {
  const first = Array.isArray(value) ? value[0] : value;
  return first === undefined || first.trim().length === 0 ? null : first;
}

const RECONNECT_ERROR_DELAY_MS = 5_000;
const NO_ENVIRONMENT_ATOM = Atom.make(false);
const AVAILABLE_CONNECTION_STATE_ATOM: Atom.Atom<{
  readonly connectionState: EnvironmentConnectionPhase;
}> = Atom.make({ connectionState: "available" as const });

function useRouteConnectionState(
  environmentId: EnvironmentId | null,
  runtimeConnectionState: EnvironmentConnectionPhase | undefined,
): EnvironmentConnectionPhase {
  const fallbackConnectionState = useAtomValue(
    environmentId === null ? workspaceConnections.stateAtom : AVAILABLE_CONNECTION_STATE_ATOM,
    (state) => state.connectionState,
  );
  return runtimeConnectionState ?? fallbackConnectionState;
}
const EMPTY_THREAD_KEYBOARD_COMMANDS: ReadonlyArray<never> = [];
const AGENTS_THREAD_KEYBOARD_COMMANDS = ["agents"] as const;
const UNREACHABLE_WAIT_SETTLE_MS = 1_000;

// The inspector pane's bar belongs to ThreadInspectorHeader; the fallback must not draw its own.
const InspectorHeaderShownContext = createContext(false);

function BotTopBannerSlot(props: { readonly banner?: ReactNode }) {
  const overlap = useBarOverlap();
  if (props.banner === undefined || props.banner === null) return null;
  const banner = props.banner;
  return <View style={overlap > 0 ? { paddingTop: overlap } : undefined}>{banner}</View>;
}

const BotTabChromeContext = createContext<BotTabChromeProps | null>(null);

function ThreadRouteFallbackLayout(props: {
  readonly children: ReactNode;
  readonly subtitle?: string;
}) {
  const t = useUiTranslation();
  const goBack = useWorkspaceBackNavigation();
  const inspectorHeaderShown = use(InspectorHeaderShownContext);
  const botTab = use(BotTabChromeContext);
  return (
    <ThreadScreenFallback
      header={
        inspectorHeaderShown ? undefined : botTab ? (
          <>
            <AppBar
              title={botTab.title}
              titleContent={botTab.renderTitleContent?.(props.subtitle ?? botTab.subtitle ?? null)}
              pillMenu={botTab.pillMenu}
              {...(props.subtitle !== undefined
                ? { subtitle: props.subtitle }
                : botTab.subtitle !== undefined
                  ? { subtitle: botTab.subtitle }
                  : {})}
              actions={botTab.actions}
              menus={botTab.menus}
              onBackToList={goBack}
              hideBottomBorder
            />
            <BotTopBannerSlot banner={botTab.topBanner} />
          </>
        ) : (
          <AppBar
            title={t("Thread")}
            {...(props.subtitle === undefined ? {} : { subtitle: props.subtitle })}
            onBackToList={goBack}
            hideBottomBorder
          />
        )
      }
    >
      {props.children}
    </ThreadScreenFallback>
  );
}

function OpeningThreadLoadingScreen() {
  const gt = useGT();
  return (
    <ThreadRouteFallbackLayout>
      <LoadingScreen message={gt`Opening thread…`} messagePlacement="above-spinner" embedded />
    </ThreadRouteFallbackLayout>
  );
}

type ThreadRouteScreenRouteProps = StaticScreenProps<{
  readonly environmentId?: string;
  readonly threadId?: string;
  readonly draft?: NewTaskDraftRouteParams;
  readonly inspector?: ThreadInspectorTarget;
  readonly prompt?: string | string[];
}>;

interface ThreadRouteScreenProps extends ThreadRouteScreenRouteProps {
  readonly botTab?: BotTabChromeProps;
  readonly inspectorPresentation?: ThreadInspectorPresentation;
  readonly onReturnToThread?: () => void;
  readonly renderInspector?: () => ReactNode;
}

/** A centered message column for the thread route, the same width on every screen. */
function ThreadRouteMessage(props: {
  readonly title: string;
  readonly detail: string;
  readonly subtitle?: string;
  readonly children: ReactNode;
}) {
  // iOS draws the header over this view. Even padding keeps the block centered on the whole screen
  // while text too large to fit still starts below the header and scrolls.
  const headerInset = use(HeaderHeightContext) ?? 0;
  const inset = Platform.OS === "ios" ? headerInset : 0;
  return (
    <ThreadRouteFallbackLayout
      {...(props.subtitle === undefined ? {} : { subtitle: props.subtitle })}
    >
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="never"
        contentContainerClassName="flex-grow items-center justify-center px-8"
        contentContainerStyle={{ paddingTop: inset, paddingBottom: inset }}
      >
        {/* One fixed width for every message, so the buttons are the same size on each screen. The
        bottom margin lifts the block a little above center, where it reads as centered. */}
        <View className="mb-24 w-[256px] max-w-full items-center">
          <Text textRole="title" className="text-center font-t3-bold text-foreground">
            {props.title}
          </Text>
          <Text
            textRole="body"
            className="mt-1.5 text-center font-sans leading-normal text-foreground-muted"
          >
            {props.detail}
          </Text>
          <View className="mt-6 flex-row justify-center gap-2 self-stretch">{props.children}</View>
        </View>
      </ScreenScrollView>
    </ThreadRouteFallbackLayout>
  );
}

/** One of the thread route's pill buttons; they split the message column's width evenly. */
function ThreadRouteButton(props: {
  readonly label: string;
  readonly onPress: () => void;
  readonly tone: "primary" | "secondary";
  readonly busy?: boolean;
}) {
  const busy = props.busy === true;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: busy, busy }}
      disabled={busy}
      onPress={props.onPress}
      className={cn(
        "min-h-[44px] flex-1 flex-row items-center justify-center gap-2 rounded-full px-3 active:opacity-70 android:min-h-[48px]",
        props.tone === "primary" ? "bg-primary" : "border border-foreground/15",
        busy && "opacity-55",
      )}
    >
      {busy ? <AppActivityIndicator size={14} colorClassName="accent-primary-foreground" /> : null}
      {/* Large text sizes shrink the label rather than clip it, so both buttons keep their width. */}
      <Text
        textRole="footnote"
        numberOfLines={1}
        adjustsFontSizeToFit
        minimumFontScale={0.7}
        className={cn(
          "shrink font-t3-bold",
          props.tone === "primary" ? "text-primary-foreground" : "text-foreground",
        )}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

function ThreadUnavailableScreen(props: {
  readonly reason: ThreadUnavailableReason;
  readonly environment: string;
  readonly onReconnect: () => void;
  readonly onOpenConnections: () => void;
  readonly onAddEnvironment: () => void;
}) {
  const gt = useGT();
  const { environment } = props;
  if (props.reason === "unknown-environment") {
    return (
      <ThreadRouteMessage
        title={gt`Environment not added`}
        detail={gt`Add it to open this thread.`}
      >
        <ThreadRouteButton
          tone="primary"
          label={gt`Add environment`}
          onPress={props.onAddEnvironment}
        />
      </ThreadRouteMessage>
    );
  }
  if (props.reason === "unsupported") {
    // The supervisor pauses an incompatible environment, so Reconnect could not help here.
    return (
      <ThreadRouteMessage
        title={gt`Client not supported`}
        detail={gt`Use compatible versions of the app and server to connect.`}
        subtitle={environment}
      >
        <ThreadRouteButton
          tone="primary"
          label={gt`Connections`}
          onPress={props.onOpenConnections}
        />
      </ThreadRouteMessage>
    );
  }
  const switchedOff = props.reason === "switched-off";
  return (
    <ThreadRouteMessage
      title={switchedOff ? gt`${{ environment }} is switched off` : gt`Thread not found`}
      detail={
        switchedOff
          ? gt`Turn it on to open this thread.`
          : gt`It may be deleted or not on ${{ environment }}.`
      }
      subtitle={environment}
    >
      <ThreadRouteButton
        tone="primary"
        label={switchedOff ? gt({ context: "switch an environment on" })`Turn on` : gt`Reconnect`}
        onPress={props.onReconnect}
      />
      <ThreadRouteButton
        tone="secondary"
        label={gt`Connections`}
        onPress={props.onOpenConnections}
      />
    </ThreadRouteMessage>
  );
}

function ThreadConnectionWaitScreen(props: {
  readonly environment: string;
  readonly connecting: boolean;
  readonly onRetry: () => void;
  readonly onOpenConnections: () => void;
}) {
  const gt = useGT();
  return (
    <ThreadRouteMessage
      title={
        props.connecting
          ? gt`Connecting to ${{ environment: props.environment }}`
          : gt`Can't reach ${{ environment: props.environment }}`
      }
      detail={gt`The thread opens once it connects.`}
      subtitle={props.environment}
    >
      <ThreadRouteButton
        tone="primary"
        label={props.connecting ? gt`Retrying…` : gt`Retry`}
        busy={props.connecting}
        onPress={props.onRetry}
      />
      <ThreadRouteButton
        tone="secondary"
        label={gt`Connections`}
        onPress={props.onOpenConnections}
      />
    </ThreadRouteMessage>
  );
}

/** A thread that can't load opens a new task in its environment instead of a dead end. */
function UnavailableThreadDraftRedirect(props: { readonly environmentId: EnvironmentId }) {
  const navigation = useNavigation();
  const isFocused = useIsFocused();
  const projects = useProjects();
  const openDraft = useEffectEvent(() => {
    // A retained copy of this route in another tab can see focus in the same commit.
    if (!navigation.isFocused()) return;
    const project = projects.find((candidate) => candidate.environmentId === props.environmentId);
    navigation.dispatch(
      StackActions.replace("Thread", {
        draft: project
          ? {
              requestId: uuidv4(),
              environmentId: String(project.environmentId),
              projectId: String(project.id),
            }
          : { requestId: uuidv4() },
      }),
    );
  });
  // A route under another screen waits until it is shown again: replace acts on the focused route.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- replaces this route with a new draft thread route once it is focused
  useEffect(() => {
    if (isFocused) openDraft();
  }, [isFocused]);
  return <OpeningThreadLoadingScreen />;
}

/**
 * A chat the workspace reopened by itself and that is archived or deleted: back to the list, for
 * good. Render it only for the focused route: going back acts on the page in front.
 */
function ReopenedThreadClose(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const goBack = useWorkspaceBackNavigation();
  const close = useEffectEvent(() => {
    forgetWorkspaceThread(props.environmentId, props.threadId);
    goBack();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- leaves this route for the list on mount: the workspace reopened the chat by itself and it is gone
  useEffect(() => {
    close();
  }, []);
  return <OpeningThreadLoadingScreen />;
}

export function ThreadRouteScreen(props: ThreadRouteScreenProps) {
  return (
    <BotDirectThreadFallback
      routeParams={props.route.params ?? {}}
      hasBotTab={props.botTab !== undefined}
    >
      {(directBotTab) => {
        const effectiveProps = directBotTab === null ? props : { ...props, botTab: directBotTab };
        return (
          <BotTabChromeContext value={effectiveProps.botTab ?? null}>
            <ThreadScreenHost>
              {effectiveProps.route.params?.draft ? (
                <NewTaskDraftRouteScreen
                  key={draftRouteIdentity(effectiveProps.route.params.draft)}
                  route={{ ...effectiveProps.route, params: effectiveProps.route.params.draft }}
                />
              ) : (
                <LiveThreadRouteController {...effectiveProps} />
              )}
            </ThreadScreenHost>
          </BotTabChromeContext>
        );
      }}
    </BotDirectThreadFallback>
  );
}

function LiveThreadRouteController(props: ThreadRouteScreenProps) {
  const t = useUiTranslation();

  useAndroidWorkspaceBack(props.botTab === undefined);
  const connectionsReady = useConnectionsReady();
  const { selectedThread, selectedThreadListed } = useThreadSelection();
  const params = props.route.params ?? {};
  const environmentIdRaw = firstRouteParam(params.environmentId);
  const threadIdRaw = firstRouteParam(params.threadId);
  const environmentId = environmentIdRaw ? EnvironmentId.make(environmentIdRaw) : null;
  const { presentation: routeEnvironmentPresentation } = useEnvironmentPresentation(environmentId);
  const routeEnvironmentRuntime = useRemoteEnvironmentRuntime(environmentId);
  const routeEnvironmentShellState = useEnvironmentShellReadiness(environmentId);
  const onReconnectEnvironment = useRetryEnvironment();
  const navigation = useNavigation();
  const routeName = useRoute().name;
  const routeConnectionState = useRouteConnectionState(
    environmentId,
    routeEnvironmentRuntime?.connectionState,
  );
  const routeThreadKey =
    environmentId !== null && threadIdRaw !== null
      ? scopedThreadKey(environmentId, ThreadId.make(threadIdRaw))
      : null;
  const selectedThreadKey =
    selectedThread === null
      ? null
      : scopedThreadKey(selectedThread.environmentId, selectedThread.id);
  const selectedThreadDetailState = useSelectedThreadDetailState();
  const detailError = selectedThreadDetailState.error;
  const [errorBeforeConnected, setErrorBeforeConnected] = useState(() =>
    routeConnectionState === "connected" ? Option.none<string>() : detailError,
  );
  if (routeConnectionState !== "connected" && errorBeforeConnected !== detailError) {
    setErrorBeforeConnected(detailError);
  }
  const routeThreadShown = selectedThread !== null && selectedThreadKey === routeThreadKey;
  const focused = useIsFocused();
  const reopening =
    routeName === "Thread" &&
    !props.inspectorPresentation &&
    environmentId !== null &&
    threadIdRaw !== null
      ? workspaceThreadReopening(environmentId, ThreadId.make(threadIdRaw))
      : null;
  // A row of the synced shell proves a reopened chat exists; a cached row can predate its removal.
  // Until that proof arrives, its detail can still close it.
  const [provenReopening, setProvenReopening] = useState<number | null>(null);
  if (
    reopening !== null &&
    selectedThreadListed &&
    routeEnvironmentShellState.synced &&
    provenReopening !== reopening
  ) {
    setProvenReopening(reopening);
  }
  const reopenedUnproven = reopening !== null && provenReopening !== reopening;
  const removedByShell = useShellRemovedThread(
    environmentId,
    threadIdRaw === null ? null : ThreadId.make(threadIdRaw),
  );
  const [shownThreadKey, setShownThreadKey] = useState<string | null>(null);
  // The screen is reused across threads, so a thread shown on an earlier visit doesn't count.
  const nextShownThreadKey =
    routeThreadShown || shownThreadKey === routeThreadKey ? routeThreadKey : null;
  if (nextShownThreadKey !== shownThreadKey) {
    setShownThreadKey(nextShownThreadKey);
  }
  const [unreachableThreadKey, setUnreachableThreadKey] = useState<string | null>(null);
  const attemptWait = routeThreadShown
    ? null
    : threadRouteConnectionWait({
        environmentActive:
          routeEnvironmentRuntime !== null && routeEnvironmentPresentation?.entry.enabled === true,
        connectionState: routeConnectionState,
        detailStatus: selectedThreadDetailState.status,
      });
  // A failed attempt holds for a moment before it replaces the loading screen, so a cached thread's
  // local read or a quick reconnect never flashes the waiting screen.
  const attemptFailed =
    useDelayedStatus(
      `unreachable:${routeThreadKey ?? ""}`,
      attemptWait === "unreachable" ? "unreachable" : null,
      UNREACHABLE_WAIT_SETTLE_MS,
    ) !== null;
  const waitedBefore = unreachableThreadKey === routeThreadKey;
  const connectionWait =
    attemptWait === "unreachable" && !attemptFailed && !waitedBefore ? "connecting" : attemptWait;
  if (
    unreachableThreadKey !== null &&
    (unreachableThreadKey !== routeThreadKey || routeThreadShown)
  ) {
    setUnreachableThreadKey(null);
  } else if (connectionWait === "unreachable" && unreachableThreadKey !== routeThreadKey) {
    setUnreachableThreadKey(routeThreadKey);
  }
  const withInspectorHeader = (content: ReactNode) =>
    props.inspectorPresentation ? (
      <InspectorHeaderShownContext value>
        <ThreadInspectorHeader
          title={selectedThread?.title ?? t("Thread")}
          {...props.inspectorPresentation}
        />
        {content}
      </InspectorHeaderShownContext>
    ) : (
      content
    );

  if (environmentId === null || threadIdRaw === null) {
    return withInspectorHeader(<OpeningThreadLoadingScreen />);
  }

  const detailHasError = threadDetailErrorIsCurrent({
    connectionState: routeConnectionState,
    error: detailError,
    errorBeforeConnected,
  });
  const reopened = reopenedUnproven
    ? reopenedThreadOutcome({
        // A subagent opened beside the chat lives in this route's params, not on a route above.
        alone: focused && params.inspector === undefined,
        removed: removedByShell,
        isLoadingConnections: !connectionsReady,
        environmentRegistered: routeEnvironmentRuntime !== null,
        connectionState: routeConnectionState,
        detailStatus: selectedThreadDetailState.status,
        detailHasError,
        thread: routeThreadShown ? selectedThread : null,
      })
    : "keep";
  if (reopened === "close") {
    return (
      <ReopenedThreadClose environmentId={environmentId} threadId={ThreadId.make(threadIdRaw)} />
    );
  }
  if (reopened === "wait") return <OpeningThreadLoadingScreen />;

  if (routeThreadShown) {
    // ThreadRouteContent draws its own inspector header so it can show the sync status.
    return (
      <InspectorHeaderShownContext value={props.inspectorPresentation !== undefined}>
        <ThreadRouteContent {...props} selectedThreadDetailState={selectedThreadDetailState} />
      </InspectorHeaderShownContext>
    );
  }

  const stillHydrating = threadRouteIsHydrating({
    isLoadingConnections: !connectionsReady,
    environmentRegistered: routeEnvironmentRuntime !== null,
    localCacheRead: routeEnvironmentShellState.cacheRead,
    connectionState: routeConnectionState,
    shellStatus: routeEnvironmentShellState.status,
    shellHasError: routeEnvironmentShellState.hasError,
    detailStatus: selectedThreadDetailState.status,
    detailHasError,
  });

  // Once an attempt has failed, later attempts show on the wait screen instead of the loading screen.
  if (connectionWait === "unreachable" || (connectionWait === "connecting" && waitedBefore)) {
    return withInspectorHeader(
      <ThreadConnectionWaitScreen
        environment={routeEnvironmentPresentation?.entry.target.label ?? environmentId}
        connecting={connectionWait === "connecting"}
        onRetry={() => onReconnectEnvironment(environmentId)}
        onOpenConnections={() => {
          void navigation.navigate("Connections");
        }}
      />,
    );
  }

  if (stillHydrating || connectionWait === "connecting") {
    return withInspectorHeader(<OpeningThreadLoadingScreen />);
  }

  if (
    routeName === "Thread" &&
    !props.inspectorPresentation &&
    threadRouteOpensDraft({
      detailStatus: selectedThreadDetailState.status,
      threadWasShown: shownThreadKey === routeThreadKey,
    })
  ) {
    return <UnavailableThreadDraftRedirect environmentId={environmentId} />;
  }

  return withInspectorHeader(
    <ThreadUnavailableScreen
      reason={threadUnavailableReason({
        environmentRegistered: routeEnvironmentRuntime !== null,
        environmentEnabled: routeEnvironmentPresentation?.entry.enabled !== false,
        connectionState: routeConnectionState,
      })}
      environment={routeEnvironmentPresentation?.entry.target.label ?? environmentId}
      onReconnect={() => onReconnectEnvironment(environmentId)}
      onOpenConnections={() => {
        void navigation.navigate("Connections");
      }}
      onAddEnvironment={() => {
        void navigation.navigate("ConnectionsNew", { linked: environmentId });
      }}
    />,
  );
}

function ThreadRouteHeader(
  props: Omit<ComponentProps<typeof ThreadHeader>, "subtitle"> & {
    readonly project: EnvironmentProject | null;
    readonly statusLabel: string | null;
    readonly statusAccent: boolean;
    readonly environmentLabel: string | null;
    readonly originLabel: string | null;
  },
) {
  const projects = useProjects();
  const projectGroupingSettings = useMobileProjectGroupingSettings();
  const { project, statusLabel, statusAccent, environmentLabel, originLabel, ...headerProps } =
    props;
  const projectTitle = project
    ? resolveProjectDisplayTitle(project, projects, projectGroupingSettings)
    : null;
  const subtitle =
    statusLabel ?? [projectTitle, environmentLabel, originLabel].filter(Boolean).join(" · ");
  return (
    <ThreadHeader
      {...headerProps}
      subtitle={subtitle}
      subtitleAccent={statusLabel !== null && statusAccent}
    />
  );
}

function ThreadRouteContent(
  props: ThreadRouteScreenProps & {
    readonly selectedThreadDetailState: ReturnType<typeof useSelectedThreadDetailState>;
  },
) {
  const t = useUiTranslation();

  const gt = useGT();
  const m = useMessages();
  const goBack = useWorkspaceBackNavigation();
  const { layout, showInspector, toggleAuxiliaryPane } = useAdaptiveWorkspaceLayout();
  const onReconnectEnvironment = useRetryEnvironment();
  const {
    selectedThread,
    selectedThreadListed,
    selectedThreadCreation,
    selectedThreadDetailRef,
    selectedThreadProject,
    selectedEnvironmentConnection,
  } = useThreadSelection();
  useRememberThreadProject(selectedThreadProject);
  const canOperateThread = useEnvironmentScope(
    selectedThread?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const canReadTerminal = useEnvironmentScope(
    selectedThread?.environmentId ?? null,
    AuthTerminalReadScope,
  );
  const canOperateTerminal = useEnvironmentScope(
    selectedThread?.environmentId ?? null,
    AuthTerminalOperateScope,
  );
  const selectedThreadDetailState = props.selectedThreadDetailState;
  const selectedThreadDetail = Option.getOrNull(selectedThreadDetailState.data);
  const { selectedThreadCwd, selectedThreadWorktreePath } = useSelectedThreadWorktree();
  const startSideChat = useStartSideChat();
  const missingWorkspace = useMissingWorkspace(selectedThread);
  const composer = useThreadComposerState({
    startSideChat,
    workspaceMissing: missingWorkspace !== null,
  });
  const gitState = useSelectedThreadGitState();
  const gitActions = useSelectedThreadGitActions();
  const requests = useSelectedThreadRequests();
  useThreadStatusAnnouncements({
    threadKey:
      selectedThread === null || isProviderNativeSubagentThread(selectedThread.source)
        ? null
        : scopedThreadKey(selectedThread.environmentId, selectedThread.id),
    // A preview beside its host names its thread, so the two threads' statuses can't be confused.
    subject:
      props.inspectorPresentation !== undefined && "onMaximize" in props.inspectorPresentation
        ? (selectedThread?.title ?? null)
        : null,
    approvalRequestId: requests.activePendingApproval?.requestId ?? null,
    userInputRequestId: requests.activePendingUserInput?.requestId ?? null,
    shellRequestId: selectedThread?.source.pendingRuntimeRequest?.id ?? null,
    shellPendingUserInput: selectedThread?.hasPendingUserInput === true,
    working: composer.activeWorkStartedAt !== null || composer.isCompacting,
    run: composer.selectedThreadAnnouncedRun,
    detailBehind: composer.selectedThreadDetailBehindShell,
  });
  const interruptThreadTurn = useAtomCommand(threadEnvironment.interruptTurn, "thread interrupt");
  const resumeThreadQueue = useAtomCommand(threadEnvironment.resumeThreadQueue, {
    label: "resume queue",
    reportFailure: false,
  });
  const continueThreadRun = useAtomCommand(threadEnvironment.startTurn, {
    label: "continue thread",
    reportFailure: false,
  });
  const setThreadRuntimeMode = useAtomCommand(threadEnvironment.setRuntimeMode, {
    label: "set thread runtime mode",
    reportFailure: false,
  });
  const setThreadInteractionMode = useAtomCommand(threadEnvironment.setInteractionMode, {
    label: "set thread interaction mode",
    reportFailure: false,
  });
  const loadEarlierHistory = useAtomCommand(threadEnvironment.loadEarlierHistory, {
    label: t("load earlier thread history"),
    reportFailure: false,
  });
  const hasDeferredTurnWork =
    selectedThreadDetail?.visibleTurnItems.some(
      (row) => row.item.deferredWork?.deferredTurn === true,
    ) === true;
  const historyControls = (() => {
    const history = selectedThreadDetailState.history;
    if (!selectedThread) {
      return undefined;
    }
    const gaps = history.gaps ?? [];
    if (
      !history.hasMoreHistory &&
      history.error === null &&
      gaps.length === 0 &&
      !hasDeferredTurnWork
    ) {
      return undefined;
    }
    return {
      hasMoreHistory: history.hasMoreHistory,
      loading: history.loading,
      error: history.error === null ? null : threadErrorText(history.error, m),
      gaps,
      hasDeferredTurnWork,
      onLoadGap: (gapSeamItemId: string) =>
        loadEarlierHistory({
          environmentId: selectedThread.environmentId,
          input: { threadId: selectedThread.id, gapSeamItemId },
        }),
      onLoadEarlier: () => {
        void loadEarlierHistory({
          environmentId: selectedThread.environmentId,
          input: { threadId: selectedThread.id },
        });
      },
      onLoadThrough: (throughEntryId: string) => {
        void loadEarlierHistory({
          environmentId: selectedThread.environmentId,
          // The feed draws gaps, so a message far back loads as the page around it.
          input: { threadId: selectedThread.id, throughEntryId, detach: true },
        });
      },
    };
  })();
  const navigation = useNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const openPullRequest = useOpenPullRequest();
  const mergeBack = useAtomCommand(threadEnvironment.mergeBack, "merge thread back");
  const mergeBackTargetThreadId = resolveMergeBackTargetThreadId(selectedThreadDetail);
  const mergeBackRun =
    selectedThreadDetail === null ? null : resolveLatestMergeBackRun(selectedThreadDetail);
  const mergeBackBusyRef = useRef(false);
  const handleMergeBack = async () => {
    if (
      mergeBackBusyRef.current ||
      !selectedThread ||
      mergeBackTargetThreadId === null ||
      mergeBackRun === null
    ) {
      return;
    }
    mergeBackBusyRef.current = true;
    const result = await mergeBack({
      environmentId: selectedThread.environmentId,
      input: {
        sourceThreadId: selectedThread.id,
        targetThreadId: mergeBackTargetThreadId,
        runId: mergeBackRun.id,
        creationSource: "mobile",
      },
    });
    mergeBackBusyRef.current = false;
    if (result._tag !== "Success") return;
    selectDetail({
      name: "Thread",
      params: { environmentId: selectedThread.environmentId, threadId: mergeBackTargetThreadId },
    });
  };
  const params = props.route.params ?? {};
  const environmentIdRaw = firstRouteParam(params.environmentId);
  const environmentId = environmentIdRaw ? EnvironmentId.make(environmentIdRaw) : null;
  const threadId = firstRouteParam(params.threadId);
  const routeThreadIdentity =
    environmentIdRaw !== null && threadId !== null ? `${environmentIdRaw}:${threadId}` : null;
  // The chosen mode survives thread switches; "route" only applies while the route
  // supplies an inspector, which is also the default whenever it does.
  const [chosenInspectorMode, setChosenInspectorMode] = useState<ThreadInspectorMode | null>(null);
  const previewTarget = props.inspectorPresentation ? undefined : params.inspector;
  const inspectorMode = (() => {
    if (previewTarget) return "preview";
    const mode =
      props.renderInspector === undefined
        ? chosenInspectorMode === "route"
          ? null
          : chosenInspectorMode
        : chosenInspectorMode === null || chosenInspectorMode === "route"
          ? "route"
          : chosenInspectorMode;
    return mode === "files" && selectedThreadCwd === null ? null : mode;
  })();
  const revealPreview = useEffectEvent(() => showInspector());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the workspace navigator's inspector pane when route params bring a preview target
  useEffect(() => {
    if (previewTarget) revealPreview();
  }, [previewTarget]);
  const routeEnvironmentRuntime = useRemoteEnvironmentRuntime(environmentId);
  const routeConnectionState = useRouteConnectionState(
    environmentId,
    routeEnvironmentRuntime?.connectionState,
  );
  const routeConnectionError = routeEnvironmentRuntime
    ? runtimeConnectionErrorText(routeEnvironmentRuntime, m)
    : null;
  const selectedThreadWithDraftSettings = selectedThread
    ? {
        ...selectedThread,
        modelSelection: composer.modelSelection ?? selectedThread.modelSelection,
        runtimeMode: composer.runtimeMode ?? selectedThread.runtimeMode,
        interactionMode: composer.interactionMode ?? selectedThread.interactionMode,
      }
    : null;

  const usesNativeHeaderGlass = NATIVE_LIQUID_GLASS_SUPPORTED;
  const delegatedFrom = selectedThread?.delegatedFrom ?? null;
  const delegatedFromRef =
    delegatedFrom === null
      ? null
      : scopeThreadRef(delegatedFrom.environmentId, delegatedFrom.threadId);
  // The title it had at delegation, until this client sees the parent itself.
  const delegatedFromThread = useThreadShell(delegatedFromRef);
  // A linked environment's delegated task names its parent; other linked work its origin.
  const headerOriginLabel =
    delegatedFrom !== null
      ? gt`Subagent of ${{ title: delegatedFromThread?.title ?? delegatedFrom.title }}`
      : selectedThread?.linkOrigin
        ? gt`From ${{ origin: selectedThread.linkOrigin.label }}`
        : null;
  const gitStatus = useEnvironmentQuery(
    selectedThread !== null && selectedThreadCwd !== null
      ? vcsEnvironment.status({
          environmentId: selectedThread.environmentId,
          input: { cwd: selectedThreadCwd },
        })
      : null,
  );
  const { sessions: knownTerminalSessions } = useKnownTerminalSessions({
    environmentId: selectedThread?.environmentId ?? null,
    threadId: selectedThread?.id ?? null,
  });
  const terminalMenuSessions = buildTerminalMenuSessions(
    {
      knownSessions: knownTerminalSessions ?? [],
      workspaceRoot: selectedThreadProject?.workspaceRoot ?? null,
    },
    m,
  );
  const selectedThreadDetailWorktreePath = selectedThreadDetail?.thread.worktreePath ?? null;
  const handleReconnectEnvironment = () => {
    if (!environmentId) {
      return;
    }
    onReconnectEnvironment(environmentId);
  };

  const gitActionProgressTarget = {
    environmentId: selectedThread?.environmentId ?? null,
    cwd: selectedThreadCwd,
  };
  const gitActionThreadRef =
    selectedThread === null
      ? null
      : { environmentId: selectedThread.environmentId, threadId: selectedThread.id };
  const gitActionProgress = useGitActionProgress(gitActionProgressTarget, gitActionThreadRef);

  const handleOpenGitInspector = () => {
    navigation.setParams({ inspector: undefined });
    setChosenInspectorMode("git");
    showInspector();
  };
  const handleOpenFilesInspector = () => {
    if (selectedThread === null || selectedThreadCwd === null) {
      return;
    }
    navigation.setParams({ inspector: undefined });
    setChosenInspectorMode(props.renderInspector === undefined ? "files" : "route");
    showInspector();
  };
  const handleOpenAgentsInspector = () => {
    if (selectedThread === null) {
      return;
    }
    navigation.setParams({ inspector: undefined });
    setChosenInspectorMode("agents");
    showInspector();
  };
  useHardwareKeyboardCommand(
    props.inspectorPresentation ? EMPTY_THREAD_KEYBOARD_COMMANDS : AGENTS_THREAD_KEYBOARD_COMMANDS,
    () => {
      if (selectedThread === null || !navigation.isFocused()) return false;
      handleOpenAgentsInspector();
      return true;
    },
  );
  const handleSelectInspectorFile = (path: string) => {
    if (selectedThread === null) {
      return;
    }
    const params = {
      environmentId: String(selectedThread.environmentId),
      threadId: String(selectedThread.id),
      path: path.split("/").filter((segment) => segment.length > 0),
    };
    navigation.navigate("ThreadFile", params);
  };
  const renderGitInspector = () => (
    <GitOverviewSheet
      presentation="inspector"
      route={{ params: { environmentId: environmentId!, threadId: threadId! } }}
    />
  );
  const renderAgentsInspector = () =>
    environmentId !== null && threadId !== null ? (
      <ThreadAgentsInspectorWhileVisible
        key={`${environmentId}:${threadId}`}
        active={inspectorMode === "agents"}
        environmentId={environmentId}
        threadId={ThreadId.make(threadId)}
      />
    ) : null;
  const renderFilesInspector = () =>
    selectedThread !== null && selectedThreadCwd !== null ? (
      <InspectorSheetContext.Consumer>
        {(closeInspectorSheet) => (
          <ThreadFileNavigatorPane
            cwd={selectedThreadCwd}
            environmentId={selectedThread.environmentId}
            projectName={selectedThreadProject?.title ?? gt`Files`}
            selectedPath={null}
            onSelectFile={(path) =>
              closeInspectorSheet
                ? closeInspectorSheet(() => handleSelectInspectorFile(path))
                : handleSelectInspectorFile(path)
            }
          />
        )}
      </InspectorSheetContext.Consumer>
    ) : null;
  const renderPreviewInspector = () =>
    previewTarget ? (
      <ThreadInspectorPreviewWhileVisible
        target={previewTarget}
        onBack={previewTarget.fromAgents ? handleOpenAgentsInspector : undefined}
        renderThread={(screen) => <ThreadRouteScreen {...screen} />}
        onClose={toggleAuxiliaryPane}
        onOpen={(inspector) => {
          if (
            inspector.type === "thread" &&
            inspector.environmentId === environmentId &&
            inspector.threadId === threadId
          ) {
            toggleAuxiliaryPane();
            return;
          }
          navigation.setParams({
            inspector:
              previewTarget.fromAgents && inspector.fromAgents === undefined
                ? { ...inspector, fromAgents: true }
                : inspector,
          });
        }}
      />
    ) : null;
  const inspectorContent: InspectorContent | null =
    inspectorMode === null
      ? null
      : {
          active: inspectorMode,
          resetKeys: [routeThreadIdentity, selectedThreadCwd],
          panes: [
            ...(inspectorMode === "preview"
              ? [
                  {
                    key: "preview",
                    render: renderPreviewInspector,
                  },
                ]
              : []),
            { key: "files", render: renderFilesInspector, prewarm: true },
            { key: "git", render: renderGitInspector, prewarm: true },
            { key: "agents", render: renderAgentsInspector },
            ...(props.renderInspector ? [{ key: "route", render: props.renderInspector }] : []),
          ],
        };

  const handleOpenConnectionEditor = () => {
    void navigation.navigate("Connections");
  };
  const confirmedStopTargetsRef = useRef(new Set<string>());
  const handleStopThread = useStableCallback((threadKey: string, confirmedRunId: RunId | null) => {
    if (
      !selectedThread ||
      scopedThreadKey(selectedThread.environmentId, selectedThread.id) !== threadKey ||
      !readEnvironmentScope(selectedThread.environmentId, AuthOrchestrationOperateScope) ||
      composer.interruptibleRunId === null ||
      (confirmedRunId !== null && confirmedRunId !== composer.interruptibleRunId)
    ) {
      return;
    }
    confirmedStopTargetsRef.current.add(
      JSON.stringify([
        selectedThread.environmentId,
        selectedThread.id,
        composer.interruptibleRunId,
      ]),
    );
    return interruptThreadTurn({
      environmentId: selectedThread.environmentId,
      input: {
        threadId: selectedThread.id,
        runId: composer.interruptibleRunId,
      },
    });
  });

  const resumingThreadKeysRef = useRef(new Set<string>());
  const [resumingThreadKeys, setResumingThreadKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const selectedThreadKey =
    selectedThread === null
      ? null
      : scopedThreadKey(selectedThread.environmentId, selectedThread.id);
  const handleResumeQueue = async () => {
    if (
      !selectedThread ||
      missingWorkspace !== null ||
      selectedThreadKey === null ||
      !canOperateThread ||
      !composer.canResume ||
      resumingThreadKeysRef.current.has(selectedThreadKey)
    )
      return;
    resumingThreadKeysRef.current.add(selectedThreadKey);
    setResumingThreadKeys(new Set(resumingThreadKeysRef.current));
    const result = await resumeThread({
      thread: selectedThread,
      resumableRunId: composer.resumableRunId,
      queueHeld: composer.queueHeld,
      runtimeMode: composer.runtimeMode ?? selectedThread.runtimeMode,
      interactionMode: composer.interactionMode ?? selectedThread.interactionMode,
      modelSelection: composer.modelSelection,
      messageId: MessageId.make(uuidv4()),
      createdAt: new Date().toISOString(),
      setRuntimeMode: setThreadRuntimeMode,
      setInteractionMode: setThreadInteractionMode,
      startTurn: continueThreadRun,
      resumeQueue: resumeThreadQueue,
    });
    resumingThreadKeysRef.current.delete(selectedThreadKey);
    setResumingThreadKeys(new Set(resumingThreadKeysRef.current));
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        Dialog.alert(gt`Could not resume thread`, errorDisplayMessage(error, m) ?? gt`Try again.`);
      }
      return;
    }
    armAgentAwarenessLiveActivityForLocalWork({
      environmentId: selectedThread.environmentId,
      threadTitle: selectedThread.title,
      projectTitle: selectedEnvironmentConnection?.environmentLabel ?? "T3 Code",
    });
  };

  const handleOpenTerminal = (nextTerminalId?: string | null) => {
    if (
      !selectedThread ||
      !selectedThreadProject?.workspaceRoot ||
      (!readEnvironmentScope(selectedThread.environmentId, AuthTerminalReadScope) &&
        !readEnvironmentScope(selectedThread.environmentId, AuthTerminalOperateScope))
    ) {
      return;
    }

    void navigation.navigate("ThreadTerminal", {
      environmentId: String(selectedThread.environmentId),
      threadId: String(selectedThread.id),
      ...(nextTerminalId ? { terminalId: nextTerminalId } : {}),
    });
  };

  const handleOpenNewTerminal = () => {
    if (
      !selectedThread ||
      !selectedThreadProject?.workspaceRoot ||
      !readEnvironmentScope(selectedThread.environmentId, AuthTerminalOperateScope)
    ) {
      return;
    }

    const nextId = nextOpenTerminalId({
      listedTerminalIds: terminalMenuSessions.map((session) => session.terminalId),
      ...(knownTerminalSessions === null ||
      !readEnvironmentScope(selectedThread.environmentId, AuthTerminalReadScope)
        ? { uniqueSuffix: uuidv4() }
        : {}),
    });
    void navigation.navigate("ThreadTerminal", {
      environmentId: String(selectedThread.environmentId),
      threadId: String(selectedThread.id),
      terminalId: nextId,
    });
  };

  const openScriptTerminal = useAtomCommand(terminalEnvironment.open, "open script terminal");
  const writeScriptTerminal = useAtomCommand(terminalEnvironment.write, "run project script");
  const handleRunProjectScript = async (script: ProjectScript) => {
    if (
      !selectedThread ||
      !selectedThreadProject?.workspaceRoot ||
      !readEnvironmentScope(selectedThread.environmentId, AuthTerminalOperateScope)
    ) {
      return;
    }

    if (selectedThread.workspace) {
      const targets = projectScriptTargets(script, selectedThread.workspace);
      for (const [index, target] of targets.entries()) {
        const terminalId = `script-${uuidv4()}`;
        const opened = await openScriptTerminal({
          environmentId: selectedThread.environmentId,
          input: {
            threadId: selectedThread.id,
            terminalId,
            cwd: target.cwd,
            worktreePath: target.worktreePath,
            env: projectScriptRuntimeEnv({
              project: { cwd: target.sourcePath },
              worktreePath: target.worktreePath,
            }),
          },
        });
        if (opened._tag === "Failure") return;
        const written = await writeScriptTerminal({
          environmentId: selectedThread.environmentId,
          input: {
            threadId: selectedThread.id,
            terminalId,
            data: projectScriptTerminalInput(script.command),
          },
        });
        if (written._tag === "Failure") return;
        if (index === targets.length - 1)
          void navigation.navigate("ThreadTerminal", {
            environmentId: String(selectedThread.environmentId),
            threadId: String(selectedThread.id),
            terminalId,
          });
      }
      return;
    }
    if (selectedThread.workspaceConfiguration || script.repositoryRootIds !== undefined) return;

    const targetTerminalId = resolveProjectScriptTerminalId({
      existingTerminalIds: terminalMenuSessions.map((session) => session.terminalId),
      ...(knownTerminalSessions === null ||
      !readEnvironmentScope(selectedThread.environmentId, AuthTerminalReadScope)
        ? { uniqueSuffix: uuidv4() }
        : {}),
      hasRunningTerminal: terminalMenuSessions.some(
        (session) => session.status === "running" || session.status === "starting",
      ),
    });
    const preferredWorktreePath = resolvePreferredThreadWorktreePath({
      threadShellWorktreePath: selectedThread.worktreePath ?? null,
      threadDetailWorktreePath: selectedThreadDetailWorktreePath,
    });
    const cwd = projectScriptCwd({
      project: { cwd: selectedThreadProject.workspaceRoot },
      worktreePath: preferredWorktreePath,
    });
    const env = projectScriptRuntimeEnv({
      project: { cwd: selectedThreadProject.workspaceRoot },
      worktreePath: preferredWorktreePath,
    });
    stagePendingTerminalLaunch({
      target: {
        environmentId: selectedThread.environmentId,
        threadId: selectedThread.id,
        terminalId: targetTerminalId,
      },
      launch: {
        cwd,
        worktreePath: preferredWorktreePath,
        env,
        initialInput: projectScriptTerminalInput(script.command),
        stopOnSettle: script.stopOnSettle ?? false,
      },
    });

    void navigation.navigate("ThreadTerminal", {
      environmentId: String(selectedThread.environmentId),
      threadId: String(selectedThread.id),
      terminalId: targetTerminalId,
    });
  };
  const threadGitControlProps = {
    environmentId: environmentIdRaw ?? "",
    threadId: threadId ?? "",
    onOpenFilesInspector: selectedThreadCwd !== null ? handleOpenFilesInspector : undefined,
    onOpenGitInspector: handleOpenGitInspector,
    onMergeBack:
      mergeBackTargetThreadId !== null && mergeBackRun !== null
        ? () => void handleMergeBack()
        : undefined,
    currentBranch: selectedThread?.branch ?? null,
    tracksRepositories: (selectedThreadProject?.trackedFolders?.length ?? 0) > 0,
    gitStatus: gitStatus.data,
    gitOperationLabel: gitState.gitOperationLabel,
    canOpenTerminal:
      Boolean(selectedThreadProject?.workspaceRoot) && (canReadTerminal || canOperateTerminal),
    canOperateTerminal,
    canOpenFiles: Boolean(selectedThreadProject?.workspaceRoot),
    projectScripts: selectedThreadProject
      ? resolveProjectScripts(
          routeEnvironmentRuntime?.serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS,
          selectedThreadProject,
        )
      : [],
    terminalSessions: terminalMenuSessions,
    onOpenTerminal: handleOpenTerminal,
    onOpenNewTerminal: handleOpenNewTerminal,
    onRunProjectScript: handleRunProjectScript,
    onPull: gitActions.onPullSelectedThreadBranch,
    onRunAction: gitActions.onRunSelectedThreadGitAction,
  };
  const handleEditFailedCreation = async () => {
    const creation = selectedThreadCreation?.message;
    if (!creation?.creation || routeThreadIdentity === null) {
      return;
    }
    // Open recovery by draft id or the sheet creates an empty draft and strands restored content.
    try {
      await recoverFailedThreadDraft(creation);
    } catch (error) {
      Dialog.alert(gt`Could not restore draft`, errorDisplayMessage(error, m) ?? String(error));
      return;
    }
    clearPendingThreadCreationOutcome(routeThreadIdentity);
    navigation.dispatch(
      StackActions.replace("Thread", {
        draft: {
          draftId: restoredNewTaskDraftKey(creation.messageId),
          environmentId: String(creation.environmentId),
          projectId: String(creation.creation.projectId),
          ...(selectedThreadProject ? { title: selectedThreadProject.title } : {}),
        },
      }),
    );
  };
  const setupTurnStartedAt = composer.selectedThreadActivityRun?.startedAt ?? null;
  const { visible: worktreeSetup } = useWorktreeSetup({
    environmentId: selectedThread?.environmentId ?? null,
    threadId: selectedThread?.id ?? null,
    preparing:
      composer.selectedThreadActivityRun?.status === "preparing" ||
      selectedThread?.runtime?.status === "preparing" ||
      (selectedThreadCreation?.message.creation?.workspaceMode === "worktree" &&
        selectedThreadCreation.outcome == null),
    hasWorktree:
      selectedThread?.worktreePath != null || selectedThread?.workspace?.mode === "isolated",
    retryablePreparation:
      selectedThreadDetail !== null &&
      workspacePreparationRetryRunIds(selectedThreadDetail.runs, selectedThreadDetail.turnItems)
        .size > 0,
    runs: selectedThreadDetail?.runs ?? [],
    userMessages: [
      ...composer.selectedThreadFeed.flatMap((entry) =>
        entry.type === "message" && entry.message.role === "user" ? [entry.message] : [],
      ),
      ...composer.selectedThreadQueuedMessages.map((message) => ({
        id: message.messageId,
        createdAt: message.createdAt,
      })),
    ],
  });
  const awaitingBootstrapTurn =
    worktreeSetup !== null
      ? worktreeSetup.phase === "running" && !worktreeSetupAgentStarted(worktreeSetup)
      : (selectedThreadDetail?.runs.some((run) => run.status === "preparing") ?? false);
  const cancelWorktreeSetup = useAtomCommand(vcsEnvironment.cancelWorktreeSetup);
  const handleCancelWorktreeSetup = () => {
    if (!selectedThread) return;
    return cancelWorktreeSetup({
      environmentId: selectedThread.environmentId,
      input: { threadId: selectedThread.id },
    });
  };
  const stopTarget =
    selectedThread && (awaitingBootstrapTurn || composer.interruptibleRunId !== null)
      ? JSON.stringify([
          selectedThread.environmentId,
          selectedThread.id,
          composer.interruptibleRunId ?? worktreeSetup?.startedAt,
        ])
      : null;
  const stopConfirmedRun = useStableCallback(async (target: string) => {
    if (!selectedThread || target !== stopTarget) return;
    confirmedStopTargetsRef.current.add(target);
    if (awaitingBootstrapTurn) {
      const result = await handleCancelWorktreeSetup();
      if (result?._tag !== "Success" || result.value.cancelled) return;
    }
    void handleStopThread(
      scopedThreadKey(selectedThread.environmentId, selectedThread.id),
      composer.interruptibleRunId,
    );
  });
  const handleRequestStopThread = () => {
    if (!selectedThread || stopTarget === null) return;
    if (confirmedStopTargetsRef.current.has(stopTarget)) {
      void stopConfirmedRun(stopTarget);
      return;
    }
    Dialog.confirm({
      title: gt`Stop agent?`,
      message: gt`Stop ${{ label: selectedThread.title }}?`,
      confirmText: gt({ context: "verb, confirm button" })`Stop`,
      destructive: true,
      onConfirm: () => void stopConfirmedRun(stopTarget),
    });
  };
  const startLocalThread = useAtomCommand(threadEnvironment.startTurn, "work locally");
  const localResendBusy = useRef(false);
  const setupMessage = selectedThreadDetail?.messages.find((message) => message.role === "user");
  const handleWorkLocally = async () => {
    if (!selectedThread || !selectedThreadProject || !setupMessage || localResendBusy.current)
      return;
    localResendBusy.current = true;
    const result = await cancelWorktreeSetup({
      environmentId: selectedThread.environmentId,
      input: { threadId: selectedThread.id },
    });
    if (result._tag !== "Success" || !result.value.cancelled) {
      localResendBusy.current = false;
      return;
    }
    // V2 accepts launch before setup; cancellation cannot reject that delivery, so reuse server-owned prompt and uploads.
    const metadata = makeTurnCommandMetadata();
    const launched = await startLocalThread({
      environmentId: selectedThread.environmentId,
      input: buildProjectThreadStartTurnInput(
        {
          ...metadata,
          projectId: selectedThread.projectId,
          projectCwd: selectedThreadProject.workspaceRoot,
          text: setupMessage.text,
          titleText: selectedThread.title,
          ...(setupMessage.context ? { context: setupMessage.context } : {}),
          uploadedAttachments: setupMessage.attachments,
          modelSelection: selectedThread.modelSelection,
          runtimeMode: selectedThread.runtimeMode,
          interactionMode: selectedThread.interactionMode,
          workspaceMode: "local",
          branch: null,
          worktreePath: null,
          startFromOrigin: false,
          worktreeBranchName: "",
        },
        m,
      ),
    });
    localResendBusy.current = false;
    if (launched._tag !== "Success") return;
    armAgentAwarenessLiveActivityForLocalWork({
      environmentId: selectedThread.environmentId,
      threadTitle: selectedThread.title,
      projectTitle: selectedEnvironmentConnection?.environmentLabel ?? "T3 Code",
    });
    navigation.dispatch(
      StackActions.replace("Thread", {
        environmentId: String(selectedThread.environmentId),
        threadId: metadata.threadId,
      }),
    );
  };
  const creationState = ((): ThreadDetailScreenProps["creationState"] => {
    if (selectedThreadCreation === null) {
      return awaitingBootstrapTurn
        ? { kind: "preparing", preparingWorktree: true, serverOwned: true }
        : null;
    }
    if (selectedThreadCreation.outcome?.kind === "failed") {
      return {
        kind: "failed",
        reason: selectedThreadCreation.outcome.reason,
        onEditTask: handleEditFailedCreation,
      };
    }
    return {
      kind: "preparing",
      preparingWorktree: selectedThreadCreation.message.creation?.workspaceMode === "worktree",
      serverOwned: false,
    };
  })();
  // Queued creation displays its prompt before server creation; temporary not-found is expected.
  const contentPresentation =
    creationState !== null
      ? THREAD_CONTENT_READY
      : projectThreadContentPresentation({
          hasDetail: selectedThreadDetail !== null,
          detailError: Option.getOrNull(selectedThreadDetailState.error),
          detailDeleted: selectedThreadDetailState.status === "deleted",
          connectionState: routeConnectionState,
          resolve: m,
        });
  const connectionRetrying =
    routeConnectionState === "connecting" || routeConnectionState === "reconnecting";
  // Connection failures survive retries and app suspension.
  const retryConnectionError = useDelayedStatus(
    `${environmentId}:${connectionRetrying && routeConnectionError !== null}`,
    connectionRetrying ? routeConnectionError : null,
    RECONNECT_ERROR_DELAY_MS,
  );
  const connectionStatusLabel = connectionRetryLabel(
    {
      connectionError: retryConnectionError,
      connectionState: routeConnectionState,
      connectionAwaitingApproval: routeEnvironmentRuntime?.connectionAwaitingApproval === true,
    },
    m,
  );
  const environmentUnconfirmed = useAtomValue(
    environmentId === null ? NO_ENVIRONMENT_ATOM : unconfirmedEnvironmentAtom(environmentId),
  );
  const syncError = Option.isSome(selectedThreadDetailState.error);
  // A thread this client is creating has nothing older to sync, and cached messages only sync on
  // a connected host. One that reads live can still be behind while its socket has not answered
  // since the app came back.
  const threadSyncLabel =
    creationState === null &&
    connectionStatusLabel === null &&
    (routeConnectionState === "connected" || contentPresentation.kind !== "ready" || syncError)
      ? threadSyncStatusLabel(
          environmentUnconfirmed && selectedThreadDetailState.status === "live"
            ? "synchronizing"
            : selectedThreadDetailState.status,
          contentPresentation.kind,
          syncError,
          m,
        )
      : null;
  // Transient states go in the header subtitle so the composer's status slot doesn't jump.
  const statusKey =
    selectedThread === null ? "" : scopedThreadKey(selectedThread.environmentId, selectedThread.id);
  const delayedConnectionLabel = useDelayedStatus(statusKey, connectionStatusLabel);
  const delayedSyncLabel = useDelayedStatus(statusKey, threadSyncLabel, SYNCING_SHOW_DELAY_MS);
  const threadStatusLabel = delayedConnectionLabel ?? delayedSyncLabel;
  const syncingMessages =
    delayedConnectionLabel === null &&
    delayedSyncLabel !== null &&
    contentPresentation.kind === "ready" &&
    !syncError;
  const sideChats = useSideChats(selectedThreadDetailRef);
  const pendingSideChats = sideChats.filter(resolveThreadRequest);
  const tasks = selectedThread?.pendingBackgroundTasks ?? [];
  const canShowActivity =
    contentPresentation.kind === "ready" && !threadHandoffClosesComposer(selectedThread?.handoff);
  // Work waiting on the user always shows its own line; the toggle is for the rest.
  const canShowBackground = canShowActivity && tasks.some((task) => task.needsUserAction !== true);
  const canShowSideChats = canShowActivity && sideChats.length > pendingSideChats.length;
  const [activity, setActivity] = useState<{
    thread: string | null;
    kind: "side-chats" | "background";
  } | null>(null);
  if (
    activity &&
    (activity.thread !== routeThreadIdentity ||
      (activity.kind === "side-chats" ? !canShowSideChats : !canShowBackground))
  ) {
    setActivity(null);
  }
  const hideActivity = () => setActivity(null);
  const toggleActivity = (kind: "side-chats" | "background") =>
    setActivity((current) =>
      current?.kind === kind ? null : { thread: routeThreadIdentity, kind },
    );
  const hasSubagents = useThreadHasSubagents(
    props.inspectorPresentation ? null : selectedThreadDetailRef,
  );
  const activityItems: AppBarMenuItem[] = [];
  if (hasSubagents && !props.inspectorPresentation) {
    activityItems.push({
      id: "thread-agents",
      title: gt`Agents`,
      icon: "person.2",
      onPress: handleOpenAgentsInspector,
    });
  }
  if (canShowSideChats) {
    activityItems.push({
      id: "thread-side-chats",
      title: m(msg("Side chats")),
      icon: "bubble.left.and.bubble.right",
      selected: activity?.kind === "side-chats",
      onPress: () => toggleActivity("side-chats"),
    });
  }
  if (canShowBackground) {
    activityItems.push({
      id: "thread-background-work",
      title: gt`Background work`,
      icon: "terminal",
      selected: activity?.kind === "background",
      onPress: () => toggleActivity("background"),
    });
  }
  const activityMenu: AppBarMenu | null = activityItems.length
    ? { title: gt`More actions`, icon: "ellipsis", items: activityItems }
    : null;
  const inspectorHeader = props.inspectorPresentation ? (
    <ThreadInspectorHeader
      title={selectedThread?.title ?? t("Thread")}
      subtitle={threadStatusLabel == null ? undefined : t(threadStatusLabel)}
      activityMenu={activityMenu}
      {...props.inspectorPresentation}
    />
  ) : null;
  if (!environmentId || !threadId || !selectedThread) {
    return (
      <>
        {inspectorHeader}
        <OpeningThreadLoadingScreen />
      </>
    );
  }

  const requiresWorktreePath =
    selectedThreadDetail === null ||
    selectedThreadCreation?.message.creation?.workspaceMode === "worktree" ||
    selectedThreadDetail.runs.findLast((run) => run.workspacePreparation !== undefined)
      ?.workspacePreparation?.type === "worktree";
  const serverConfig = routeEnvironmentRuntime?.serverConfig ?? null;
  const forkDestinationMenu =
    canOperateThread &&
    selectedThread.lineage.sideChat !== true &&
    serverConfig?.environment.capabilities.worktreeForkCarryChanges === true &&
    selectedThreadProject !== null &&
    !isScratchProject(selectedThreadProject, serverConfig.scratchWorkspaceRoot) &&
    gitStatus.data?.isRepo !== false
      ? {
          projectId: selectedThreadProject.id,
          inWorktree:
            selectedThread.worktreePath !== null || selectedThread.workspace?.mode === "isolated",
        }
      : null;
  return (
    <>
      {inspectorHeader}
      {!props.inspectorPresentation && !props.botTab && inspectorContent ? (
        <Inspector
          // A route's own inspector (files) opens once per thread; going back keeps the user's choice.
          revealKey={
            props.renderInspector !== undefined && selectedThreadCwd !== null
              ? (routeThreadIdentity ?? undefined)
              : undefined
          }
          content={inspectorContent}
        />
      ) : null}
      <GitActionProgressOverlay
        progress={gitActionProgress}
        onDismiss={() => dismissGitActionResult(gitActionThreadRef)}
        onOpenPullRequest={openPullRequest}
      />
      <ThreadScreenBinding
        botTab={props.botTab !== undefined}
        botFeedFooter={props.botTab?.feedFooter ?? null}
        botComposerAccessory={props.botTab?.composerAccessory ?? null}
        header={
          props.inspectorPresentation ? null : props.botTab ? (
            <>
              <AppBar
                title={props.botTab.title}
                titleContent={props.botTab.renderTitleContent?.(
                  threadStatusLabel ?? props.botTab.subtitle ?? null,
                )}
                pillMenu={props.botTab.pillMenu}
                subtitle={threadStatusLabel ?? props.botTab.subtitle ?? undefined}
                actions={props.botTab.actions}
                menus={props.botTab.menus}
                onBackToList={goBack}
                hideBottomBorder
              />
              <BotTopBannerSlot banner={props.botTab.topBanner} />
            </>
          ) : (
            <ThreadRouteHeader
              title={selectedThread.title}
              thread={selectedThread}
              threadListed={selectedThreadListed}
              project={selectedThreadProject}
              statusLabel={threadStatusLabel}
              statusAccent={syncingMessages}
              environmentLabel={selectedEnvironmentConnection?.environmentLabel ?? null}
              originLabel={headerOriginLabel}
              gitControls={threadGitControlProps}
              activityMenu={activityMenu}
              hasThreadCwd={selectedThreadCwd !== null}
              cwd={requiresWorktreePath ? selectedThreadWorktreePath : selectedThreadCwd}
              inspectorMode={inspectorMode}
              onOpenFilesInspector={handleOpenFilesInspector}
              onReturnToThread={props.onReturnToThread}
            />
          )
        }
        canOperateThread={canOperateThread}
        forkDestinationMenu={props.botTab ? null : forkDestinationMenu}
        selectedThread={selectedThreadWithDraftSettings ?? selectedThread}
        selectedThreadDetailRef={selectedThreadDetailRef}
        sideChats={activity?.kind === "side-chats" ? sideChats : pendingSideChats}
        onCloseSideChats={activity?.kind === "side-chats" ? hideActivity : undefined}
        onCloseBackground={activity?.kind === "background" ? hideActivity : undefined}
        onOpenAgentsInspector={props.inspectorPresentation ? undefined : handleOpenAgentsInspector}
        contentPresentation={contentPresentation}
        syncing={syncingMessages}
        screenTone={connectionTone(
          routeConnectionState,
          routeEnvironmentRuntime?.connectionAwaitingApproval === true,
          m,
        )}
        connectionError={routeConnectionError}
        environmentLabel={selectedEnvironmentConnection?.environmentLabel ?? null}
        feedbackSubmissions={composer.feedbackSubmissions}
        onDismissFeedback={composer.dismissFeedback}
        selectedThreadFeed={composer.selectedThreadFeed}
        pendingHandoff={composer.pendingHandoff}
        activityRun={composer.selectedThreadActivityRun}
        activeWorkStartedAt={
          creationState?.kind === "preparing" ||
          (worktreeSetup !== null && setupTurnStartedAt === null)
            ? null
            : composer.activeWorkStartedAt
        }
        isCompacting={composer.isCompacting}
        compactBeforeSend={composer.compactBeforeSend}
        runlessWorkActive={composer.runlessWorkActive}
        extensionStatuses={composer.extensionStatuses}
        providerSubagentStatus={composer.providerSubagentStatus}
        creationState={creationState}
        worktreeSetup={
          !props.botTab && worktreeSetup
            ? {
                snapshot: worktreeSetup,
                turnStarted: setupTurnStartedAt !== null,
                onCancel: () => void handleCancelWorktreeSetup(),
                onWorkLocally: setupMessage && selectedThreadProject ? handleWorkLocally : null,
              }
            : null
        }
        activePendingApproval={requests.activePendingApproval}
        activePendingApprovals={requests.activePendingApprovals}
        respondingApprovalId={requests.respondingApprovalId}
        activePendingUserInput={requests.activePendingUserInput}
        activePendingUserInputDrafts={requests.activePendingUserInputDrafts}
        activePendingUserInputAnswers={requests.activePendingUserInputAnswers}
        respondingUserInputId={requests.respondingUserInputId}
        connectionStateLabel={routeConnectionState}
        historyControls={historyControls}
        activeThreadBusy={composer.activeThreadBusy}
        canStopThread={stopTarget !== null}
        queuedRunEdit={composer.queuedRunEdit}
        composerDraftKey={composer.composerDraftKey}
        followUpBehavior={composer.followUpBehavior}
        canSteerActiveTurn={composer.canSteerActiveTurn}
        isSavingQueuedEdit={composer.isSavingQueuedEdit}
        onCancelQueuedRunEdit={composer.cancelQueuedRunEdit}
        onRemoveQueuedEditAttachment={composer.onRemoveQueuedEditAttachment}
        environmentId={selectedThread.environmentId}
        projectWorkspaceRoot={selectedThreadProject?.workspaceRoot ?? null}
        threadCwd={selectedThreadCwd}
        selectedThreadQueueCount={composer.selectedThreadQueueCount}
        selectedThreadPendingAcknowledgmentCount={composer.selectedThreadPendingAcknowledgmentCount}
        queuedMessages={
          selectedThreadCreation && selectedThreadCreation.outcome?.kind !== "delivered"
            ? [selectedThreadCreation.message, ...composer.selectedThreadQueuedMessages]
            : composer.selectedThreadQueuedMessages
        }
        dispatchingMessageId={composer.dispatchingQueuedMessageId}
        layoutVariant={layout.variant}
        usesAutomaticContentInsets={usesNativeHeaderGlass}
        onOpenConnectionEditor={handleOpenConnectionEditor}
        onChangeDraftMessage={composer.onChangeDraftMessage}
        onPickDraftMedia={composer.onPickDraftMedia}
        onPickDraftFiles={composer.onPickDraftFiles}
        onNativePasteImages={composer.onNativePasteImages}
        onAttachPreviewFile={composer.onAttachPreviewFile}
        onNativePasteText={composer.onNativePasteText}
        onRemoveDraftImage={composer.onRemoveDraftImage}
        serverConfig={serverConfig}
        onStopThread={awaitingBootstrapTurn ? handleCancelWorktreeSetup : handleRequestStopThread}
        missingWorkspace={missingWorkspace}
        onResumeQueue={composer.canResume && missingWorkspace === null ? handleResumeQueue : null}
        runRetry={
          canOperateThread &&
          missingWorkspace === null &&
          composer.canResume &&
          composer.resumableRunId !== null
            ? {
                runId: composer.resumableRunId,
                pending: selectedThreadKey !== null && resumingThreadKeys.has(selectedThreadKey),
                onRetry: handleResumeQueue,
              }
            : null
        }
        onSendMessage={composer.onSendMessage}
        offersSideChat={composer.sideChatUnavailableReason === null}
        onSendCommand={composer.onSendCommand}
        onReconnectEnvironment={handleReconnectEnvironment}
        canSwitchThreadProvider={composer.canSwitchThreadProvider}
        onRespondToApproval={requests.onRespondToApproval}
        onSelectUserInputOption={requests.onSelectUserInputOption}
        onChangeUserInputCustomAnswer={requests.onChangeUserInputCustomAnswer}
        onSubmitUserInput={requests.onSubmitUserInput}
        onDismissUserInput={requests.onDismissUserInput}
      />
    </>
  );
}

export function FullscreenThreadRouteScreen(
  props: StaticScreenProps<{
    readonly environmentId: string;
    readonly threadId: string;
  }>,
) {
  const navigation = useNavigation();
  return (
    <InspectorContentScope>
      <ThreadRouteScreen
        route={props.route}
        inspectorPresentation={{ onClose: () => navigation.goBack() }}
      />
    </InspectorContentScope>
  );
}

/** Reads the pane state itself, so a sidebar toggle doesn't re-render the whole thread screen. */
function ThreadInspectorPreviewWhileVisible(props: Parameters<typeof ThreadInspectorPreview>[0]) {
  const { panes } = useWorkspacePaneState();
  return panes.auxiliaryPaneVisible ? <ThreadInspectorPreview {...props} /> : null;
}

/** Avoids keeping overview derivations and live timers active while the Agents pane is detached or hidden. */
function ThreadAgentsInspectorWhileVisible(props: {
  readonly active: boolean;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const { panes } = useWorkspacePaneState();
  const closeInspectorSheet = use(InspectorSheetContext);
  if (!props.active || (!panes.auxiliaryPaneVisible && closeInspectorSheet === null)) return null;
  return (
    <ThreadAgentsSheet
      presentation="inspector"
      route={{ params: { environmentId: props.environmentId, threadId: props.threadId } }}
    />
  );
}
