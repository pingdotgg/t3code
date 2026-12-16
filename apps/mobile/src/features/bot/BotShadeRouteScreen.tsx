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
  ThreadId,
  type ServerConfig,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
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
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";

import { useComposerBottomInset } from "../../components/ComposerSurface";
import { LoadingScreen } from "../../components/LoadingScreen";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { IconButton } from "../../components/ui/IconButton";
import { Menu } from "../../components/ui/Menu";
import {
  NativeColumnLayoutMetricsContext,
  useNativeColumnLayoutMetrics,
} from "../../native/native-layout-metrics";
import { useProjects, useThreadShell } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { saveMobilePreferences } from "../../state/preferences";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentShellReadiness } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { useRemoteEnvironmentRuntime } from "../../state/use-remote-environment-registry";
import { scheduledTaskDefaultModel } from "../settings/scheduledTaskDraft";
import { ComposerAutoFocusContext, THREAD_COMPOSER_BOTTOM_GUTTER } from "../threads/ThreadComposer";
import { ThreadRouteScreen } from "../threads/ThreadRouteScreen";
import { InspectorContentScope } from "../threads/thread-inspector-preview";
import { resolveNewThreadRuntimeMode } from "../threads/thread-settings-options";

const DROP_TIMING = { duration: 280, easing: Easing.out(Easing.cubic) };
const RISE_TIMING = { duration: 220, easing: Easing.in(Easing.cubic) };
const DRAG_CLOSE_DISTANCE = 72;
const DRAG_CLOSE_VELOCITY = 700;
const BACKDROP_OPACITY = 0.35;
const HOST_BAR = { hostBar: true } as const;

type BotShadeParams = { readonly environmentId: string; readonly threadId: string };

/**
 * The bot conversation, dropped down from the top over whatever screen was open. Every way out
 * (Back, the band, the close button, the handle, a swipe up) plays the rise, then leaves the route.
 */
export function BotShadeRouteScreen(props: StaticScreenProps<BotShadeParams>) {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const offset = useSharedValue(-height);
  const leaving = useRef(false);
  const environmentId = EnvironmentId.make(props.route.params.environmentId);
  const threadId = ThreadId.make(props.route.params.threadId);
  const savePreferences = useAtomCommand(saveMobilePreferences);

  const close = () => navigation.goBack();
  const requestClose = useEffectEvent(close);
  const leave = useEffectEvent((action: Parameters<typeof navigation.dispatch>[0]) =>
    navigation.dispatch(action),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the one-shot drop on the UI thread when the shade mounts
  useEffect(() => {
    offset.value = withTiming(0, DROP_TIMING);
  }, [offset]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the route while the shade rises, whichever way it was closed
  useEffect(
    () =>
      navigation.addListener("beforeRemove", (event) => {
        if (leaving.current) return;
        event.preventDefault();
        leaving.current = true;
        Keyboard.dismiss();
        const action = event.data.action;
        offset.value = withTiming(-height, RISE_TIMING, () => runOnJS(leave)(action));
      }),
    [navigation, offset, height],
  );

  const headerDrag = useDragToClose(offset, requestClose);
  const handleDrag = useDragToClose(offset, requestClose);
  const backdropStyle = useAnimatedStyle(() => ({
    opacity: interpolate(offset.value, [-height, 0], [0, BACKDROP_OPACITY], Extrapolation.CLAMP),
  }));
  const shadeStyle = useAnimatedStyle(() => ({ transform: [{ translateY: offset.value }] }));

  const selectMachine = (next: EnvironmentId) => {
    void savePreferences({ botEnvironmentId: next });
    navigation.setParams({ environmentId: next, threadId: botThreadId(next) });
  };

  return (
    <View className="flex-1">
      <Animated.View
        pointerEvents="none"
        className="absolute inset-0 bg-black"
        style={backdropStyle}
      />
      <Animated.View
        className="flex-1 overflow-hidden rounded-b-[28px] bg-screen"
        style={[{ paddingTop: insets.top }, shadeStyle]}
      >
        <GestureDetector gesture={headerDrag}>
          <View>
            <BotShadeHeader
              environmentId={environmentId}
              onSelectMachine={selectMachine}
              onClose={close}
            />
          </View>
        </GestureDetector>
        <View className="flex-1">
          <BelowShadeHeader>
            <InspectorContentScope>
              <ComposerAutoFocusContext value>
                <BotThreadGate
                  key={environmentId}
                  environmentId={environmentId}
                  threadId={threadId}
                >
                  <ThreadRouteScreen route={props.route} inspectorPresentation={HOST_BAR} />
                </BotThreadGate>
              </ComposerAutoFocusContext>
            </InspectorContentScope>
          </BelowShadeHeader>
          <ShadeHandle gesture={handleDrag} onPress={close} />
        </View>
      </Animated.View>
    </View>
  );
}

function useDragToClose(offset: SharedValue<number>, requestClose: () => void) {
  const [gesture] = useState(() =>
    Gesture.Pan()
      .activeOffsetY(-8)
      .failOffsetX([-24, 24])
      .onUpdate((event) => {
        offset.value = Math.min(0, event.translationY);
      })
      .onEnd((event) => {
        if (event.translationY < -DRAG_CLOSE_DISTANCE || event.velocityY < -DRAG_CLOSE_VELOCITY) {
          runOnJS(requestClose)();
        } else {
          offset.value = withTiming(0, DROP_TIMING);
        }
      }),
  );
  return gesture;
}

function BotShadeHeader(props: {
  readonly environmentId: EnvironmentId;
  readonly onSelectMachine: (environmentId: EnvironmentId) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const machines = environments.filter(
    (environment) => environment.entry.enabled && environment.serverConfig?.bot !== undefined,
  );
  const machine =
    environments.find((environment) => environment.environmentId === props.environmentId)?.label ??
    props.environmentId;
  const title = (
    <Text numberOfLines={1} className="shrink text-sm font-t3-bold text-foreground">
      {gt`Bot · ${{ machine }}`}
    </Text>
  );
  return (
    <View className="h-12 flex-row items-center gap-2 border-b border-border-subtle pl-4 pr-1">
      <SymbolView name="robot" size={16} tintColorClassName="accent-icon-muted" />
      {machines.length > 1 ? (
        <Menu
          accessibilityLabel={gt`Choose the bot's machine`}
          className="min-w-0 shrink"
          actions={machines.map((environment) => ({
            id: environment.environmentId,
            title: environment.label,
            state: environment.environmentId === props.environmentId ? "on" : "off",
          }))}
          onPressAction={({ nativeEvent }) =>
            props.onSelectMachine(EnvironmentId.make(nativeEvent.event))
          }
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Choose the bot's machine`}
            className="min-w-0 flex-row items-center gap-1 active:opacity-70"
          >
            {title}
            <SymbolView name="chevron.down" size={11} tintColorClassName="accent-icon-muted" />
          </Pressable>
        </Menu>
      ) : (
        title
      )}
      <View className="flex-1" />
      <IconButton icon="xmark" accessibilityLabel={gt`Close bot`} onPress={props.onClose} />
    </View>
  );
}

/** Above the composer, inside the space it leaves for the bottom edge. */
function ShadeHandle(props: {
  readonly gesture: ReturnType<typeof useDragToClose>;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const height = useComposerBottomInset() + THREAD_COMPOSER_BOTTOM_GUTTER;
  return (
    <GestureDetector gesture={props.gesture}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Close bot`}
        onPress={props.onPress}
        className="absolute bottom-0 items-center justify-center self-center px-10"
        style={{ height }}
      >
        <View className="h-1 w-9 rounded-full bg-foreground/25" />
      </Pressable>
    </GestureDetector>
  );
}

/** The shade's header already sits under the status bar, so the thread below starts at its edge. */
function BelowShadeHeader(props: { readonly children: ReactNode }) {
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
 * Creates the machine's bot thread the first time the shade finds it missing on a synced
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- creates the bot thread on the server once the shade shows a synced machine without one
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
