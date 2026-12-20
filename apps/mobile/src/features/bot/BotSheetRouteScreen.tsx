import { useAtomValue } from "@effect/atom-react";
import { HeaderHeightContext } from "@react-navigation/elements";
import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnsureBotThreadInput } from "@t3tools/client-runtime/state/projects";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  botThreadId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EnvironmentId,
  isManagedSettingPath,
  ThreadId,
  type ServerConfig,
} from "@t3tools/contracts";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { Keyboard, Pressable, useWindowDimensions, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  Easing,
  Extrapolation,
  interpolate,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";
import { withUniwind } from "uniwind";

import { LoadingScreen } from "../../components/LoadingScreen";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { IconButton } from "../../components/ui/IconButton";
import { Menu } from "../../components/ui/Menu";
import { themeColorWithAlpha } from "../../lib/mobileTheme";
import {
  NativeColumnLayoutMetricsContext,
  useNativeColumnLayoutMetrics,
} from "../../native/native-layout-metrics";
import { botCleanViewAtom } from "../../state/bot";
import { useProjects, useQuietThreadShell, useThreadShell } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { saveMobilePreferences } from "../../state/preferences";
import { projectEnvironment } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentShellReadiness } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { useRemoteEnvironmentRuntime } from "../../state/use-remote-environment-registry";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { scheduledTaskDefaultModel } from "../settings/scheduledTaskDraft";
import { openSettings } from "../settings/settings-navigation";
import { ComposerAutoFocusContext } from "../threads/ThreadComposer";
import { ThreadRouteScreen } from "../threads/ThreadRouteScreen";
import { ThreadFeedPositionMemoryContext } from "../threads/thread-feed-position-memory";
import { InspectorContentScope } from "../threads/thread-inspector-preview";
import { resolveNewThreadRuntimeMode } from "../threads/thread-settings-options";
import { BotWorkPanel, useBotQuestions, useBotWorkDrawer } from "./BotWorkPanel";

// Critically damped like the desktop's floating bot window, so it settles without a bounce and a
// released drag carries its speed into the return. A fast flick could still carry the sheet past
// its top, which would open a gap under it, so the spring stops there.
const OPEN_SPRING = { duration: 420, dampingRatio: 1, overshootClamping: true };
const CLOSE_TIMING = { duration: 220, easing: Easing.in(Easing.cubic) };
// Below this width the header drops its labels, which otherwise squeeze the machine's name out.
const COMPACT_HEADER_WIDTH = 420;
const DRAG_CLOSE_DISTANCE = 72;
const DRAG_CLOSE_VELOCITY = 700;
const BACKDROP_COLOR = {
  light: "rgba(0, 0, 0, 0.35)",
  dark: "rgba(128, 128, 128, 0.38)",
} as const;
const SHEET_TOP_GAP = 48;
const HOST_BAR = { hostBar: true } as const;

type BotSheetParams = { readonly environmentId: string; readonly threadId: string };

export function BotSheetRouteScreen(props: StaticScreenProps<BotSheetParams>) {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const { themeAppearance } = useAppearancePreferences();
  const offset = useSharedValue(height);
  const leaving = useRef(false);
  const environmentId = EnvironmentId.make(props.route.params.environmentId);
  const threadId = ThreadId.make(props.route.params.threadId);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const workDrawer = useBotWorkDrawer();

  const closingSheet = useRef(false);
  const close = () => {
    closingSheet.current = true;
    navigation.goBack();
  };
  const requestClose = useEffectEvent(close);
  const leave = useEffectEvent((action: Parameters<typeof navigation.dispatch>[0]) =>
    navigation.dispatch(action),
  );
  // Android Back removes this route whichever handler takes it, the thread screen's included,
  // so an open drawer is closed here instead. The sheet's own close controls still close it.
  const closeDrawerInstead = useEffectEvent((action: { readonly type: string }) => {
    if (!workDrawer.shown || closingSheet.current) return false;
    if (action.type !== "GO_BACK" && action.type !== "POP") return false;
    workDrawer.close();
    return true;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the one-shot slide up on the UI thread when the sheet mounts
  useEffect(() => {
    offset.value = withSpring(0, OPEN_SPRING);
  }, [offset]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the route while the sheet slides down, whichever way it was closed
  useEffect(
    () =>
      navigation.addListener("beforeRemove", (event) => {
        if (leaving.current) return;
        event.preventDefault();
        if (closeDrawerInstead(event.data.action)) return;
        leaving.current = true;
        Keyboard.dismiss();
        const action = event.data.action;
        offset.value = withTiming(height, CLOSE_TIMING, () => runOnJS(leave)(action));
      }),
    [navigation, offset, height],
  );

  const [tapBackdrop] = useState(() => Gesture.Tap().onStart(() => runOnJS(requestClose)()));
  const [dragDown] = useState(() =>
    Gesture.Pan()
      .activeOffsetY(8)
      .failOffsetX([-24, 24])
      .onUpdate((event) => {
        offset.value = Math.max(0, event.translationY);
      })
      .onEnd((event) => {
        if (event.translationY > DRAG_CLOSE_DISTANCE || event.velocityY > DRAG_CLOSE_VELOCITY) {
          runOnJS(requestClose)();
        } else {
          offset.value = withSpring(0, { ...OPEN_SPRING, velocity: event.velocityY });
        }
      }),
  );
  const backdropStyle = useAnimatedStyle(() => ({
    opacity: interpolate(offset.value, [0, height], [1, 0], Extrapolation.CLAMP),
  }));
  const sheetStyle = useAnimatedStyle(() => ({ transform: [{ translateY: offset.value }] }));

  const selectMachine = (next: EnvironmentId) => {
    void savePreferences({ botEnvironmentId: next });
    navigation.setParams({ environmentId: next, threadId: botThreadId(next) });
  };

  return (
    <View className="flex-1">
      <GestureDetector gesture={tapBackdrop}>
        <Animated.View
          className="absolute inset-0"
          style={[{ backgroundColor: BACKDROP_COLOR[themeAppearance] }, backdropStyle]}
        />
      </GestureDetector>
      <Animated.View
        className="flex-1 overflow-hidden rounded-t-[28px] bg-screen"
        style={[{ marginTop: insets.top + SHEET_TOP_GAP }, sheetStyle]}
      >
        <GestureDetector gesture={dragDown}>
          <View>
            <View className="items-center pb-1 pt-2">
              <View className="h-1 w-9 rounded-full bg-foreground/25" />
            </View>
            <BotSheetHeader
              environmentId={environmentId}
              onSelectMachine={selectMachine}
              workShown={workDrawer.shown}
              onToggleWork={workDrawer.toggle}
              onClose={close}
            />
          </View>
        </GestureDetector>
        <GestureDetector gesture={workDrawer.gestures.open}>
          <View collapsable={false} className="flex-1">
            <View
              className="flex-1"
              accessibilityElementsHidden={workDrawer.shown}
              importantForAccessibility={workDrawer.shown ? "no-hide-descendants" : "auto"}
            >
              <BelowSheetHeader>
                <InspectorContentScope>
                  <ComposerAutoFocusContext value>
                    <BotThreadGate
                      key={environmentId}
                      environmentId={environmentId}
                      threadId={threadId}
                    >
                      <ThreadFeedPositionMemoryContext value>
                        <ThreadRouteScreen route={props.route} inspectorPresentation={HOST_BAR} />
                      </ThreadFeedPositionMemoryContext>
                    </BotThreadGate>
                  </ComposerAutoFocusContext>
                </InspectorContentScope>
              </BelowSheetHeader>
            </View>
            <SheetHeaderFade colorClassName="accent-screen" />
            <BotWorkPanel drawer={workDrawer} environmentId={environmentId} threadId={threadId} />
          </View>
        </GestureDetector>
      </Animated.View>
    </View>
  );
}

function BotSheetHeader(props: {
  readonly environmentId: EnvironmentId;
  readonly onSelectMachine: (environmentId: EnvironmentId) => void;
  readonly workShown: boolean;
  readonly onToggleWork: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environments } = useEnvironments();
  const machines = environments.filter(
    (environment) => environment.entry.enabled && environment.serverConfig?.bot !== undefined,
  );
  const current = environments.find((entry) => entry.environmentId === props.environmentId);
  const machine = current?.label ?? props.environmentId;
  const config = current?.serverConfig;
  const canUpdate = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(props.environmentId),
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const cleanView = useAtomValue(botCleanViewAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const messages = useMessages();
  const compact = useWindowDimensions().width < COMPACT_HEADER_WIDTH;
  const folderLocked =
    !canUpdate ||
    current?.connection.phase !== "connected" ||
    !config ||
    isManagedSettingPath(config.managedPolicy, "botDirectory");
  const editFolder = () => {
    if (!config) return;
    Dialog.prompt({
      title: gt`Bot folder`,
      message: gt`The folder the bot works in. Leave empty to use the default folder.`,
      initialValue: config.settings.botDirectory,
      placeholder: config.settings.botDirectory ? gt`Default folder` : config.bot?.workspaceRoot,
      confirmText: gt`Save`,
      onConfirm: async (value) => {
        const botDirectory = value.trim();
        if (botDirectory === config.settings.botDirectory) return;
        const result = await updateSettings({
          environmentId: props.environmentId,
          input: { patch: { botDirectory } },
        });
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          Dialog.alert(
            gt`Could not save settings`,
            errorDisplayMessage(squashAtomCommandFailure(result), messages),
          );
        }
      },
    });
  };
  return (
    <View className="min-h-12 flex-row items-center gap-2 pl-3 pr-1">
      <Menu
        accessibilityLabel={gt`Choose the bot's machine`}
        className="min-w-0 shrink"
        actions={[
          ...machines.map((environment) => ({
            id: JSON.stringify(environment.environmentId),
            title: environment.label,
            state:
              environment.environmentId === props.environmentId
                ? ("on" as const)
                : ("off" as const),
          })),
          { id: "manage-environments", title: gt`Manage environments` },
        ]}
        onPressAction={({ nativeEvent }) => {
          if (nativeEvent.event === "manage-environments") {
            openSettings(navigation, "SettingsEnvironments");
            return;
          }
          const selected = machines.find(
            (entry) => JSON.stringify(entry.environmentId) === nativeEvent.event,
          );
          if (selected) props.onSelectMachine(selected.environmentId);
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Choose the bot's machine`}
          accessibilityValue={{ text: machine }}
          className="min-h-[48px] min-w-0 flex-row items-center gap-1.5 active:opacity-70"
        >
          <SymbolView name="robot" size={16} tintColorClassName="accent-icon-muted" />
          {compact ? null : <Text className="text-sm text-foreground-muted">{gt`Machine`}</Text>}
          <Text numberOfLines={1} className="shrink text-sm font-t3-bold text-foreground">
            {machine}
          </Text>
          <SymbolView name="chevron.down" size={12} tintColorClassName="accent-icon-muted" />
        </Pressable>
      </Menu>
      <View className="flex-1" />
      {compact ? (
        <IconButton
          icon="folder"
          accessibilityLabel={gt`Bot folder`}
          disabled={folderLocked}
          onPress={editFolder}
        />
      ) : (
        <Pressable
          accessibilityRole="button"
          disabled={folderLocked}
          onPress={editFolder}
          className="min-h-[48px] flex-row items-center gap-1.5 px-1 active:opacity-70 disabled:opacity-50"
        >
          <SymbolView name="folder" size={16} tintColorClassName="accent-icon-muted" />
          <Text className="text-sm font-t3-medium text-foreground">{gt`Bot folder`}</Text>
        </Pressable>
      )}
      <BotWorkButton
        environmentId={props.environmentId}
        shown={props.workShown}
        onPress={props.onToggleWork}
      />
      <IconButton
        icon="bubble.left.and.bubble.right"
        accessibilityLabel={gt`Messages only`}
        selected={cleanView}
        variant={cleanView ? "tonal" : "standard"}
        onPress={() => void savePreferences({ botCleanView: !cleanView })}
      />
      <IconButton icon="xmark" accessibilityLabel={gt`Close bot`} onPress={props.onClose} />
    </View>
  );
}

/** Opens the work drawer, with how many of the bot's questions wait on the owner. */
function BotWorkButton(props: {
  readonly environmentId: EnvironmentId;
  readonly shown: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const botShell = useQuietThreadShell(
    scopeThreadRef(props.environmentId, botThreadId(props.environmentId)),
  );
  const count = useBotQuestions(props.environmentId, botShell).waiting;
  return (
    <View>
      <IconButton
        icon="sidebar.right"
        accessibilityLabel={
          count === 0
            ? gt`Agents, questions, and to-dos`
            : gt`${plural(
                { count },
                {
                  one: part`Agents, questions, and to-dos, ${{ count }} question waiting`,
                  other: part`Agents, questions, and to-dos, ${{ count }} questions waiting`,
                },
              )}`
        }
        selected={props.shown}
        variant={props.shown ? "tonal" : "standard"}
        onPress={props.onPress}
      />
      {count > 0 ? (
        <View
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          className="absolute right-1.5 top-1.5 min-w-4 items-center rounded-full bg-warning px-1"
        >
          <Text className="text-3xs font-t3-medium tabular-nums text-warning-foreground">
            {count}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

/** Fades the conversation out under the header, which has no rule of its own. */
const SheetHeaderFade = withUniwind(
  function SheetHeaderFadeView({ color }: { color?: string }) {
    if (!color) return null;
    return (
      <View
        pointerEvents="none"
        className="absolute inset-x-0 top-0 h-3"
        style={{
          experimental_backgroundImage: `linear-gradient(to bottom, ${color}, ${themeColorWithAlpha(color, 0)})`,
        }}
      />
    );
  },
  { color: { fromClassName: "colorClassName", styleProperty: "accentColor" } },
);

/** The sheet's header already sits below the status bar, so the thread below starts at its edge. */
function BelowSheetHeader(props: { readonly children: ReactNode }) {
  const insets = useSafeAreaInsets();
  const column = useNativeColumnLayoutMetrics();
  return (
    <SafeAreaInsetsContext value={{ ...insets, top: 0 }}>
      <NativeColumnLayoutMetricsContext
        value={column === null ? null : { ...column, safeArea: { ...column.safeArea, top: 0 } }}
      >
        <HeaderHeightContext value={0}>{props.children}</HeaderHeightContext>
      </NativeColumnLayoutMetricsContext>
    </SafeAreaInsetsContext>
  );
}

/** What a new No project thread on the machine would start with, or null without a usable model. */
function botThreadLaunchInput(
  config: ServerConfig,
  projects: ReadonlyArray<EnvironmentProject>,
): EnsureBotThreadInput | null {
  const scratch =
    projects.find((project) => isScratchProject(project, config.scratchWorkspaceRoot)) ?? null;
  const modelSelection = scheduledTaskDefaultModel(config, scratch);
  if (modelSelection === null) return null;
  return {
    modelSelection,
    runtimeMode: resolveNewThreadRuntimeMode(
      undefined,
      config.settings.defaultRuntimeMode,
      config.managedPolicy,
    ),
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    creationSource: "mobile",
  };
}

/**
 * Creates the machine's bot thread the first time the sheet finds it missing on a synced
 * machine. Until the machine syncs, the thread screen shows its own connection states. Keyed by
 * machine, so picking another one starts over.
 */
function BotThreadGate(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const shell = useThreadShell(scopeThreadRef(props.environmentId, props.threadId));
  const readiness = useEnvironmentShellReadiness(props.environmentId);
  const runtime = useRemoteEnvironmentRuntime(props.environmentId);
  const projects = useProjects();
  const ensureBotThread = useAtomCommand(projectEnvironment.ensureBotThread, {
    label: "ensure bot thread",
    reportFailure: false,
  });
  const [outcome, setOutcome] = useState<
    { readonly created: true } | { readonly error: unknown } | null
  >(null);
  const failure = outcome !== null && "error" in outcome ? outcome : null;
  const settled = outcome !== null;
  const missing = shell === null && readiness.synced && runtime?.connectionState === "connected";
  const config = runtime?.serverConfig ?? null;
  const launchInput =
    !missing || config === null
      ? null
      : botThreadLaunchInput(
          config,
          projects.filter((project) => project.environmentId === props.environmentId),
        );
  const canLaunch = launchInput !== null;
  const create = useEffectEvent(() =>
    launchInput === null
      ? null
      : ensureBotThread({ environmentId: props.environmentId, input: launchInput }),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- creates the bot thread on the server once the sheet shows a synced machine without one
  useEffect(() => {
    if (!missing || !canLaunch || settled) return;
    void create()?.then((result) => {
      if (result._tag === "Success") setOutcome({ created: true });
      else if (!isAtomCommandInterrupted(result)) {
        setOutcome({ error: squashAtomCommandFailure(result) });
      }
    });
  }, [missing, canLaunch, settled]);

  // A created thread opens even before its row reaches the shell; the thread screen waits for it.
  if (!missing || (outcome !== null && "created" in outcome)) return props.children;
  if (!canLaunch || failure !== null) {
    return (
      <View className="flex-1 items-center justify-center gap-4 px-8">
        <View className="items-center gap-1.5">
          <Text textRole="title" className="text-center font-t3-bold text-foreground">
            {gt`Could not start the bot`}
          </Text>
          <Text textRole="body" className="text-center text-foreground-muted">
            {failure === null
              ? gt`No model is available on this machine.`
              : (errorDisplayMessage(failure.error, m) ??
                gt`The bot's thread could not be created.`)}
          </Text>
        </View>
        {failure === null ? null : (
          <Button label={gt`Try again`} onPress={() => setOutcome(null)} />
        )}
      </View>
    );
  }
  return (
    <LoadingScreen message={gt`Starting the bot…`} messagePlacement="above-spinner" embedded />
  );
}
