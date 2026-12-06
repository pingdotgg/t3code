import { useAtomValue } from "@effect/atom-react";
import {
  StackActions,
  useNavigation,
  useNavigationState,
  type NavigationState,
} from "@react-navigation/native";
import { AsyncResult } from "effect/reactivity";
import { Image } from "expo-image";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  Pressable,
  StyleSheet,
  type TextInputInstance,
  View,
  useWindowDimensions,
} from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, {
  cancelAnimation,
  runOnJS,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { KeyboardController, useKeyboardState } from "react-native-keyboard-controller";

import { HALO_ICON_SOURCE } from "../../../components/brandAssets";
import { AppText } from "../../../components/ui/AppText";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { ControlPill } from "../../../components/ui/ControlPill";
import { Menu } from "../../../components/ui/Menu";
import { SearchField } from "../../../components/ui/SearchField";
import { useControlTheme } from "../../../components/ui/useControlTheme";
import { dispatchRootStackReset, rootStackState } from "../../../lib/root-stack-reset";
import { WorkspaceConnectionTitle } from "../../home/WorkspaceConnectionTitle";
import { openSettings, settingsOpenIn } from "../../settings/settings-navigation";
import { workspaceRoutesOf } from "../workspace-overlay-routes";
import { useAdaptiveWorkspaceLayout, useWorkspacePaneState } from "../adaptive-workspace-context";
import { useSelectWorkspaceTab } from "./useSelectWorkspaceTab";
import { WorkspaceThreadSidebar } from "./WorkspaceThreadSidebar";
import { PullRequestGlyph } from "../../pull-requests/pullRequestGlyphs";
import {
  PhoneDrawerOpenGestureContext,
  PhoneWorkspaceDrawerContext,
  usePhoneDrawerSwipeBlocked,
} from "./phone-workspace-drawer-context";
import { WORKSPACE_TAB_LABELS } from "./navigation-tabs";
import type { DrawerOrganization } from "../../../persistence/mobile-preferences";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../../state/preferences";
import { useAtomCommand } from "../../../state/use-atom-command";

const DRAWER_ORGANIZATIONS: ReadonlyArray<DrawerOrganization> = [
  "priority",
  "project",
  "chronological",
];

// Critically damped feel with no bounce so gesture flicks and button taps settle smoothly and snappily.
const DRAWER_SPRING_CONFIG = {
  damping: 36,
  stiffness: 420,
  mass: 1,
  overshootClamping: true,
} as const;

export function PhoneWorkspaceDrawer(props: {
  readonly enabled: boolean;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { startNewTask, setPrimarySidebarSearchQuery } = useAdaptiveWorkspaceLayout();
  const { primarySidebarSearchQuery } = useWorkspacePaneState();
  const selectTab = useSelectWorkspaceTab();
  const { colors } = useControlTheme();
  const insets = useSafeAreaInsets();
  const keyboardHeight = useKeyboardState((keyboard) => keyboard.height);
  const keyboardVisible = useKeyboardState((keyboard) => keyboard.isVisible);
  const { width } = useWindowDimensions();
  const drawerWidth = Math.min(400, width - 48);
  const [visible, setVisible] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [searchFocused, setSearchFocused] = useState(false);
  const searchInputRef = useRef<TextInputInstance>(null);
  const [expandedProjects, setExpandedProjects] = useState<ReadonlySet<string>>(() => new Set());
  const toggleProject = (key: string) => {
    setExpandedProjects((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };
  const hasOverlay = useNavigationState(
    (state) => workspaceRoutesOf(state.routes.slice(0, state.index + 1)).overlays.length > 0,
  );
  const canEdgeOpen = useNavigationState((state) => {
    const { workspace, overlays } = workspaceRoutesOf(state.routes.slice(0, state.index + 1));
    if (overlays.length > 0) return false;
    const top = workspace.at(-1);
    if (!top) return false;
    if (top.name === "Home" || top.name === "Settings") return true;
    return top.name === "Thread" && workspace.at(-2)?.name === "Home";
  });
  if ((!props.enabled || hasOverlay || !canEdgeOpen) && visible) {
    setSearchFocused(false);
    setVisible(false);
  }
  const swipeBlocked = usePhoneDrawerSwipeBlocked();
  const progress = useSharedValue(0);
  const targetProgress = useSharedValue(0);
  const dragStartProgress = useSharedValue(0);
  const dragStartTranslationX = useSharedValue(0);
  const openDragging = useSharedValue(false);
  const closeDragging = useSharedValue(false);
  const reducedMotion = useReducedMotion();
  // Pre-warm the drawer off-screen once the first frame settles so the first swipe tracks at 120fps
  // instead of stalling on cold-mounting the thread list mid-gesture.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- defers initial off-screen drawer mount until JS is idle
  useEffect(() => {
    if (!props.enabled || mounted) return;
    const handle = requestIdleCallback(() => setMounted(true), { timeout: 500 });
    return () => cancelIdleCallback(handle);
  }, [props.enabled, mounted]);
  const dismissKeyboardIfVisible = () => {
    if (KeyboardController.isVisible()) {
      void KeyboardController.dismiss({ animated: true });
    }
  };
  const beginOpenDrag = () => {
    dismissKeyboardIfVisible();
    if (!mounted) setMounted(true);
  };
  const open = () => {
    dismissKeyboardIfVisible();
    if (!mounted) setMounted(true);
    setVisible(true);
  };
  const close = () => {
    searchInputRef.current?.blur();
    dismissKeyboardIfVisible();
    setSearchFocused(false);
    if (primarySidebarSearchQuery.length > 0) {
      setPrimarySidebarSearchQuery("");
    }
    setVisible(false);
  };
  const pendingUsageReturnRef = useRef<{
    readonly usageKey: string;
    readonly returnTargetKey: string;
  } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to root stack commits to reopen the drawer after a drawer-originated Usage screen pops
  useEffect(() => {
    if (!props.enabled) {
      pendingUsageReturnRef.current = null;
      return;
    }
    const checkState = (state: NavigationState | undefined) => {
      if (!state) return;
      const { workspace, overlays } = workspaceRoutesOf(state.routes.slice(0, state.index + 1));
      const top = workspace.at(-1);
      const pending = pendingUsageReturnRef.current;
      if (
        pending !== null &&
        overlays.length === 0 &&
        !workspace.some((route) => route.key === pending.usageKey)
      ) {
        pendingUsageReturnRef.current = null;
        if (top?.key === pending.returnTargetKey) {
          void KeyboardController.dismiss({ animated: true });
          setMounted(true);
          setVisible(true);
        }
        return;
      }
      const usageParams =
        top?.name === "SettingsUsage"
          ? (top.params as { readonly returnToDrawer?: boolean } | undefined)
          : undefined;
      const below = workspace.at(-2);
      if (usageParams?.returnToDrawer === true && below !== undefined) {
        pendingUsageReturnRef.current = {
          usageKey: top!.key,
          returnTargetKey: below.key,
        };
      }
    };
    checkState(rootStackState(navigation));
    return navigation.addListener("state", (event) => {
      checkState(event.data.state);
    });
  }, [navigation, props.enabled]);
  const settleDrawer = (targetOpen: boolean, velocity = 0) => {
    "worklet";
    const target = targetOpen ? 1 : 0;
    targetProgress.set(target);
    if (reducedMotion) {
      progress.set(target);
      return;
    }
    progress.set(withSpring(target, { ...DRAWER_SPRING_CONFIG, velocity }));
  };
  // An overlay can cancel a swipe-open before `visible` commits, so the target also reads overlay and enabled.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the native animation and search focus in sync with drawer visibility
  useEffect(() => {
    const target = visible && props.enabled && !hasOverlay ? 1 : 0;
    if (target === 0) {
      searchInputRef.current?.blur();
    }
    if (targetProgress.get() === target) return;
    targetProgress.set(target);
    progress.set(reducedMotion ? target : withSpring(target, DRAWER_SPRING_CONFIG));
  }, [visible, hasOverlay, props.enabled, progress, targetProgress, reducedMotion]);
  const drawerStyle = useAnimatedStyle(() => {
    const current = progress.get();
    return {
      opacity: current > 0.001 ? 1 : 0,
      transform: [{ translateX: (current - 1) * drawerWidth }],
    };
  });
  const backdropStyle = useAnimatedStyle(() => ({ opacity: progress.get() }));
  const edgeTop = insets.top + 44;
  const openGesture = usePanGesture({
    enabled: props.enabled && !visible && canEdgeOpen && !swipeBlocked,
    maxPointers: 1,
    activeOffsetX: 8,
    failOffsetX: -10,
    failOffsetY: [-15, 15],
    hitSlop: { top: -edgeTop },
    onActivate: (event) => {
      "worklet";
      openDragging.set(true);
      cancelAnimation(progress);
      dragStartProgress.set(progress.get());
      dragStartTranslationX.set(event.translationX);
      runOnJS(beginOpenDrag)();
    },
    onUpdate: (event) => {
      "worklet";
      const deltaX = event.translationX - dragStartTranslationX.get();
      progress.set(Math.max(0, Math.min(1, dragStartProgress.get() + deltaX / drawerWidth)));
    },
    onDeactivate: (event) => {
      "worklet";
      openDragging.set(false);
      const velocity = event.velocityX / drawerWidth;
      if (event.canceled) {
        settleDrawer(false, velocity);
        return;
      }
      const deltaX = event.translationX - dragStartTranslationX.get();
      const next = Math.max(0, Math.min(1, dragStartProgress.get() + deltaX / drawerWidth));
      if (event.velocityX > 450 || (next > 0.33 && event.velocityX > -450)) {
        settleDrawer(true, velocity);
        runOnJS(open)();
      } else {
        settleDrawer(false, velocity);
      }
    },
    onFinalize: () => {
      "worklet";
      if (openDragging.get()) {
        openDragging.set(false);
        settleDrawer(false);
      }
    },
  });
  const closeGesture = usePanGesture({
    enabled: props.enabled && visible,
    maxPointers: 1,
    activeOffsetX: -8,
    failOffsetX: 10,
    failOffsetY: [-15, 15],
    onActivate: (event) => {
      "worklet";
      closeDragging.set(true);
      cancelAnimation(progress);
      dragStartProgress.set(progress.get());
      dragStartTranslationX.set(event.translationX);
    },
    onUpdate: (event) => {
      "worklet";
      const deltaX = event.translationX - dragStartTranslationX.get();
      progress.set(Math.max(0, Math.min(1, dragStartProgress.get() + deltaX / drawerWidth)));
    },
    onDeactivate: (event) => {
      "worklet";
      closeDragging.set(false);
      const velocity = event.velocityX / drawerWidth;
      if (event.canceled) {
        settleDrawer(true, velocity);
        return;
      }
      const deltaX = event.translationX - dragStartTranslationX.get();
      const next = Math.max(0, Math.min(1, dragStartProgress.get() + deltaX / drawerWidth));
      if (event.velocityX < -450 || (1 - next > 0.33 && event.velocityX < 450)) {
        settleDrawer(false, velocity);
        runOnJS(close)();
      } else {
        settleDrawer(true, velocity);
      }
    },
    onFinalize: () => {
      "worklet";
      if (closeDragging.get()) {
        closeDragging.set(false);
        settleDrawer(true);
      }
    },
  });
  const preferences = useAtomValue(mobilePreferencesAtom);
  const organization: DrawerOrganization =
    (AsyncResult.isSuccess(preferences) ? preferences.value.drawerOrganization : undefined) ??
    "project";
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const organizationTitles: Record<DrawerOrganization, string> = {
    priority: gt`Priority`,
    project: gt`By project`,
    chronological: gt`Chronological list`,
  };
  const organizationIcons: Record<DrawerOrganization, string> = {
    priority: "bell",
    project: "folder",
    chronological: "clock.arrow.circlepath",
  };
  const openAgentActivity = () => {
    const state = rootStackState(navigation);
    const workspace = state
      ? workspaceRoutesOf(state.routes.slice(0, state.index + 1)).workspace
      : [];
    if (workspace.at(-1)?.name === "AgentActivity") return;
    if (state && settingsOpenIn(workspace)) {
      const home = workspace.find((route) => route.name === "Home") ?? { name: "Home" };
      const routes = [home, { name: "AgentActivity" }];
      dispatchRootStackReset(navigation, state, { ...state, index: routes.length - 1, routes });
      return;
    }
    navigation.dispatch(StackActions.push("AgentActivity"));
  };
  const openAutomations = () => {
    const state = rootStackState(navigation);
    const workspace = state
      ? workspaceRoutesOf(state.routes.slice(0, state.index + 1)).workspace
      : [];
    if (workspace.at(-1)?.name === "SettingsScheduledTasks") return;
    navigation.dispatch(StackActions.push("SettingsScheduledTasks"));
  };
  const openUsage = () => {
    const state = rootStackState(navigation);
    const workspace = state
      ? workspaceRoutesOf(state.routes.slice(0, state.index + 1)).workspace
      : [];
    if (workspace.at(-1)?.name === "SettingsUsage") return;
    if (state && settingsOpenIn(workspace)) {
      const home = workspace.find((route) => route.name === "Home") ?? { name: "Home" };
      const routes = [home, { name: "SettingsUsage", params: { returnToDrawer: true } }];
      dispatchRootStackReset(navigation, state, { ...state, index: routes.length - 1, routes });
      return;
    }
    navigation.dispatch(StackActions.push("SettingsUsage", { returnToDrawer: true }));
  };
  const pages: ReadonlyArray<{ id: string; title: string; image: string; open: () => void }> = [
    {
      id: "activity",
      title: gt`Agent activity`,
      image: "bolt.circle",
      open: openAgentActivity,
    },
    {
      id: "pull-requests",
      title: gt`Pull requests`,
      image: PullRequestGlyph.pullRequest,
      open: () => selectTab("pullRequests"),
    },
    {
      id: "issues",
      title: m(WORKSPACE_TAB_LABELS.issues),
      image: "smallcircle.filled.circle",
      open: () => selectTab("issues"),
    },
  ];
  const shortcuts = [
    {
      id: "automations",
      title: gt`Automations`,
      image: "clock",
      open: openAutomations,
    },
    { id: "usage", title: gt`Usage`, image: "chart.bar.xaxis", open: openUsage },
  ] as const;
  const menuActions = [
    {
      id: "organize",
      title: "",
      displayInline: true,
      subactions: DRAWER_ORGANIZATIONS.map((mode) => ({
        id: `organize:${mode}`,
        title: organizationTitles[mode],
        image: organizationIcons[mode],
        state: mode === organization ? ("on" as const) : ("off" as const),
      })),
    },
    {
      id: "pages",
      title: "",
      displayInline: true,
      subactions: pages.map(({ id, title, image }) => ({ id, title, image })),
    },
  ];
  const onMenuAction = (event: string) => {
    const mode = DRAWER_ORGANIZATIONS.find((candidate) => event === `organize:${candidate}`);
    if (mode) {
      void savePreferences({ drawerOrganization: mode });
      return;
    }
    const page = pages.find((candidate) => candidate.id === event);
    if (!page) return;
    close();
    page.open();
  };

  return (
    <PhoneWorkspaceDrawerContext value={props.enabled ? { open } : null}>
      <View style={{ flex: 1 }}>
        <GestureDetector gesture={openGesture}>
          <View
            style={{ flex: 1 }}
            accessibilityElementsHidden={visible}
            importantForAccessibility={visible ? "no-hide-descendants" : "auto"}
          >
            <PhoneDrawerOpenGestureContext value={props.enabled ? openGesture : null}>
              {props.children}
            </PhoneDrawerOpenGestureContext>
          </View>
        </GestureDetector>
        {props.enabled && mounted ? (
          <GestureDetector gesture={closeGesture}>
            <View
              style={StyleSheet.absoluteFill}
              pointerEvents={visible ? "auto" : "none"}
              accessibilityViewIsModal={visible}
              accessibilityElementsHidden={!visible}
              importantForAccessibility={visible ? "auto" : "no-hide-descendants"}
            >
              <Animated.View style={[StyleSheet.absoluteFill, styles.backdrop, backdropStyle]}>
                <Pressable
                  style={StyleSheet.absoluteFill}
                  accessibilityRole="button"
                  accessibilityLabel={gt`Close`}
                  onPress={close}
                />
              </Animated.View>
              <Animated.View
                style={[
                  styles.drawer,
                  {
                    width: drawerWidth,
                    bottom: searchFocused && keyboardVisible ? keyboardHeight : 0,
                    paddingTop: insets.top,
                    backgroundColor: colors["--color-drawer"],
                    borderRightColor: colors["--color-drawer-border"],
                  },
                  drawerStyle,
                ]}
              >
                <View style={styles.navigation}>
                  <View style={styles.header}>
                    <View className="flex-1 flex-row items-center px-3">
                      <WorkspaceConnectionTitle
                        grow
                        size="pageTitle"
                        onPress={() => {
                          close();
                          openSettings(navigation, "SettingsEnvironments");
                        }}
                        brand={
                          <View className="flex-row items-center gap-2.5">
                            <Image
                              source={HALO_ICON_SOURCE}
                              accessibilityIgnoresInvertColors
                              style={styles.logo}
                            />
                            <AppText className="text-xl font-semibold">Halo</AppText>
                          </View>
                        }
                      />
                    </View>
                    <View className="flex-row items-center gap-2">
                      <ControlPill
                        icon="gearshape"
                        accessibilityLabel={gt`Settings`}
                        onPress={() => {
                          close();
                          selectTab("settings");
                        }}
                      />
                      <Menu
                        accessible
                        accessibilityRole="button"
                        accessibilityLabel={gt`Sidebar options`}
                        actions={menuActions}
                        onPressAction={({ nativeEvent }) => onMenuAction(nativeEvent.event)}
                      >
                        <ControlPill icon="ellipsis" accessibilityLabel={gt`Sidebar options`} />
                      </Menu>
                    </View>
                  </View>
                  <View className="mb-1 flex-row">
                    <SearchField
                      inputRef={searchInputRef}
                      autoFocus={false}
                      accessibilityLabel={gt`Search threads`}
                      clearAccessibilityLabel={gt`Clear search`}
                      placeholder={gt({ context: "search field placeholder" })`Search`}
                      value={primarySidebarSearchQuery}
                      onChangeText={setPrimarySidebarSearchQuery}
                      onFocus={() => setSearchFocused(true)}
                      onBlur={() => setSearchFocused(false)}
                      onSubmit={() => {
                        searchInputRef.current?.blur();
                        dismissKeyboardIfVisible();
                      }}
                    />
                  </View>
                  {!searchFocused && primarySidebarSearchQuery.trim().length === 0 ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={gt`New chat`}
                      onPress={() => {
                        close();
                        startNewTask();
                      }}
                      style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
                    >
                      <SymbolView
                        name="square.and.pencil"
                        size={20}
                        tintColor={colors["--color-foreground"]}
                      />
                      <AppText className="ml-3 text-lg">{gt`New chat`}</AppText>
                    </Pressable>
                  ) : null}
                  {!searchFocused && primarySidebarSearchQuery.trim().length === 0
                    ? shortcuts.map((shortcut) => (
                        <Pressable
                          key={shortcut.id}
                          accessibilityRole="button"
                          accessibilityLabel={shortcut.title}
                          onPress={() => {
                            close();
                            shortcut.open();
                          }}
                          style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
                        >
                          <SymbolView
                            name={shortcut.image}
                            size={20}
                            tintColor={colors["--color-foreground"]}
                          />
                          <AppText className="ml-3 text-lg">{shortcut.title}</AppText>
                        </Pressable>
                      ))
                    : null}
                </View>
                <WorkspaceThreadSidebar
                  width={drawerWidth}
                  visible={visible}
                  onNavigate={close}
                  showProjectGroups
                  phoneDrawer
                  organization={organization}
                  expandedProjects={expandedProjects}
                  onToggleProject={toggleProject}
                />
              </Animated.View>
            </View>
          </GestureDetector>
        ) : null}
      </View>
    </PhoneWorkspaceDrawerContext>
  );
}

const styles = StyleSheet.create({
  backdrop: { backgroundColor: "rgba(0, 0, 0, 0.48)" },
  drawer: {
    position: "absolute",
    left: 0,
    top: 0,
    bottom: 0,
    borderRightWidth: StyleSheet.hairlineWidth,
  },
  navigation: { paddingHorizontal: 12, paddingBottom: 4 },
  header: { flexDirection: "row", alignItems: "center", paddingBottom: 8 },
  logo: { width: 30, height: 30, borderRadius: 8 },
  row: { minHeight: 52, paddingHorizontal: 12, flexDirection: "row", alignItems: "center" },
  rowPressed: { opacity: 0.6 },
});
