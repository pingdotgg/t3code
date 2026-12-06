import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation, useNavigationState } from "@react-navigation/native";
import { AsyncResult } from "effect/reactivity";
import { Image } from "expo-image";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useState, type ReactNode } from "react";
import { Keyboard, Pressable, StyleSheet, View, useWindowDimensions } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  cancelAnimation,
  runOnJS,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useKeyboardState } from "react-native-keyboard-controller";

import { HALO_ICON_SOURCE } from "../../../components/brandAssets";
import { AppText, AppTextInput } from "../../../components/ui/AppText";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { ControlPill } from "../../../components/ui/ControlPill";
import { Menu } from "../../../components/ui/Menu";
import { useControlTheme } from "../../../components/ui/useControlTheme";
import { dispatchRootStackReset, rootStackState } from "../../../lib/root-stack-reset";
import { settingsOpenIn } from "../../settings/settings-navigation";
import { workspaceRoutesOf } from "../workspace-overlay-routes";
import { useAdaptiveWorkspaceLayout, useWorkspacePaneState } from "../adaptive-workspace-context";
import { phoneDrawerTouchBlock } from "./phone-drawer-touch-block";
import { useSelectWorkspaceTab } from "./useSelectWorkspaceTab";
import { WorkspaceThreadSidebar } from "./WorkspaceThreadSidebar";
import { PullRequestGlyph } from "../../pull-requests/pullRequestGlyphs";
import {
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
  if ((!props.enabled || hasOverlay) && visible) {
    setSearchFocused(false);
    setVisible(false);
  }
  const swipeBlocked = usePhoneDrawerSwipeBlocked();
  const progress = useSharedValue(0);
  const targetProgress = useSharedValue(0);
  const dragStartProgress = useSharedValue(0);
  const openDragging = useSharedValue(false);
  const closeDragging = useSharedValue(false);
  const reducedMotion = useReducedMotion();
  const beginOpenDrag = () => {
    Keyboard.dismiss();
    setMounted(true);
  };
  const open = () => {
    Keyboard.dismiss();
    setMounted(true);
    setVisible(true);
  };
  const close = () => {
    Keyboard.dismiss();
    setSearchFocused(false);
    setVisible(false);
  };
  const settleDrawer = (targetOpen: boolean) => {
    "worklet";
    const target = targetOpen ? 1 : 0;
    targetProgress.set(target);
    if (reducedMotion) {
      progress.set(target);
      if (!targetOpen) runOnJS(setMounted)(false);
      return;
    }
    progress.set(
      withTiming(target, { duration: 200 }, (finished) => {
        if (finished && targetProgress.get() === 0) runOnJS(setMounted)(false);
      }),
    );
  };
  // An overlay can cancel a swipe-open before `visible` commits, so the target also reads overlay and enabled.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the native animation in sync with drawer visibility
  useEffect(() => {
    const target = visible && props.enabled && !hasOverlay ? 1 : 0;
    if (targetProgress.get() === target) return;
    targetProgress.set(target);
    progress.set(
      withTiming(target, { duration: reducedMotion ? 0 : 200 }, (finished) => {
        if (finished && targetProgress.get() === 0) runOnJS(setMounted)(false);
      }),
    );
  }, [visible, hasOverlay, props.enabled, progress, targetProgress, reducedMotion]);
  const drawerStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: (progress.get() - 1) * drawerWidth }],
  }));
  const backdropStyle = useAnimatedStyle(() => ({ opacity: progress.get() }));
  const edgeTop = insets.top + 44;
  // oxlint-disable-next-line react/capitalized-calls -- Gesture.Pan is the native gesture builder
  const openGesture = Gesture.Pan()
    .enabled(props.enabled && !visible && canEdgeOpen && !swipeBlocked)
    .maxPointers(1)
    .activeOffsetX(12)
    .failOffsetX(-10)
    .failOffsetY([-15, 15])
    .onTouchesDown((event, stateManager) => {
      const touch = event.allTouches[0];
      // A new touch clears a block a missed touch-end left behind; a scroller sets it again in JS.
      phoneDrawerTouchBlock.set(false);
      if (!touch || touch.absoluteY < edgeTop) stateManager.fail();
    })
    .onTouchesMove((_event, stateManager) => {
      if (phoneDrawerTouchBlock.get()) stateManager.fail();
    })
    .onStart(() => {
      openDragging.set(true);
      cancelAnimation(progress);
      dragStartProgress.set(progress.get());
      runOnJS(beginOpenDrag)();
    })
    .onUpdate((event) => {
      progress.set(
        Math.max(0, Math.min(1, dragStartProgress.get() + event.translationX / drawerWidth)),
      );
    })
    .onEnd((event, success) => {
      openDragging.set(false);
      if (!success) {
        settleDrawer(false);
        return;
      }
      const next = Math.max(
        0,
        Math.min(1, dragStartProgress.get() + event.translationX / drawerWidth),
      );
      if (event.velocityX > 500 || (next > 0.33 && event.velocityX > -500)) {
        settleDrawer(true);
        runOnJS(open)();
      } else {
        settleDrawer(false);
      }
    })
    .onFinalize(() => {
      if (openDragging.get()) {
        openDragging.set(false);
        settleDrawer(false);
      }
    });
  // oxlint-disable-next-line react/capitalized-calls -- Gesture.Pan is the native gesture builder
  const closeGesture = Gesture.Pan()
    .enabled(props.enabled && visible)
    .maxPointers(1)
    .activeOffsetX(-12)
    .failOffsetX(10)
    .failOffsetY([-15, 15])
    .onStart(() => {
      closeDragging.set(true);
      cancelAnimation(progress);
      dragStartProgress.set(progress.get());
    })
    .onUpdate((event) => {
      progress.set(
        Math.max(0, Math.min(1, dragStartProgress.get() + event.translationX / drawerWidth)),
      );
    })
    .onEnd((event, success) => {
      closeDragging.set(false);
      if (!success) {
        settleDrawer(true);
        return;
      }
      const next = Math.max(
        0,
        Math.min(1, dragStartProgress.get() + event.translationX / drawerWidth),
      );
      if (event.velocityX < -500 || (1 - next > 0.33 && event.velocityX < 500)) {
        settleDrawer(false);
        runOnJS(close)();
      } else {
        settleDrawer(true);
      }
    })
    .onFinalize(() => {
      if (closeDragging.get()) {
        closeDragging.set(false);
        settleDrawer(true);
      }
    });
  const preferences = useAtomValue(mobilePreferencesAtom);
  const organization: DrawerOrganization =
    (AsyncResult.isSuccess(preferences) ? preferences.value.drawerOrganization : undefined) ??
    "project";
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const organizationTitles: Record<DrawerOrganization, string> = {
    priority: gt("Priority"),
    project: gt("By project"),
    chronological: gt("Chronological list"),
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
    navigation.dispatch(StackActions.push("SettingsUsage"));
  };
  const pages: ReadonlyArray<{ id: string; title: string; image: string; open: () => void }> = [
    {
      id: "activity",
      title: gt("Agent activity"),
      image: "bolt.circle",
      open: openAgentActivity,
    },
    {
      id: "pull-requests",
      title: gt("Pull requests"),
      image: PullRequestGlyph.pullRequest,
      open: () => selectTab("pullRequests"),
    },
    {
      id: "issues",
      title: m(WORKSPACE_TAB_LABELS.issues),
      image: "smallcircle.filled.circle",
      open: () => selectTab("issues"),
    },
    {
      id: "settings",
      title: gt("Settings"),
      image: "gearshape",
      open: () => selectTab("settings"),
    },
  ];
  const shortcuts = [
    {
      id: "automations",
      title: gt("Automations"),
      image: "clock",
      open: openAutomations,
    },
    { id: "usage", title: gt("Usage"), image: "chart.bar.xaxis", open: openUsage },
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
            {props.children}
          </View>
        </GestureDetector>
        {props.enabled && mounted ? (
          <GestureDetector gesture={closeGesture}>
            <View
              style={StyleSheet.absoluteFill}
              pointerEvents={visible ? "auto" : "none"}
              accessibilityViewIsModal={visible}
            >
              <Animated.View style={[StyleSheet.absoluteFill, styles.backdrop, backdropStyle]}>
                <Pressable
                  style={StyleSheet.absoluteFill}
                  accessibilityRole="button"
                  accessibilityLabel={gt("Close")}
                  onPress={close}
                />
              </Animated.View>
              <Animated.View
                style={[
                  styles.drawer,
                  {
                    width: drawerWidth,
                    bottom: keyboardVisible ? keyboardHeight : 0,
                    paddingTop: insets.top,
                    backgroundColor: colors["--color-drawer"],
                  },
                  drawerStyle,
                ]}
              >
                <View style={styles.navigation}>
                  <View style={styles.header}>
                    <View className="flex-1 flex-row items-center gap-2.5 px-3">
                      <Image
                        source={HALO_ICON_SOURCE}
                        accessibilityIgnoresInvertColors
                        style={styles.logo}
                      />
                      <AppText className="text-xl font-semibold">Halo</AppText>
                    </View>
                    <Menu
                      accessible
                      accessibilityRole="button"
                      accessibilityLabel={gt("Sidebar options")}
                      actions={menuActions}
                      onPressAction={({ nativeEvent }) => onMenuAction(nativeEvent.event)}
                    >
                      <ControlPill icon="ellipsis" accessibilityLabel={gt("Sidebar options")} />
                    </Menu>
                  </View>
                  <AppTextInput
                    accessibilityLabel={gt("Search threads")}
                    placeholder={gt("Search", { $context: "search field placeholder" })}
                    value={primarySidebarSearchQuery}
                    onChangeText={setPrimarySidebarSearchQuery}
                    onFocus={() => setSearchFocused(true)}
                    onBlur={() => setSearchFocused(false)}
                    autoCapitalize="none"
                    returnKeyType="search"
                    className="mb-1"
                  />
                  {!searchFocused && !keyboardVisible ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={gt("New chat")}
                      onPress={() => {
                        close();
                        startNewTask();
                      }}
                      style={styles.row}
                    >
                      <SymbolView
                        name="square.and.pencil"
                        size={20}
                        tintColor={colors["--color-foreground"]}
                      />
                      <AppText className="ml-3 text-lg">{gt("New chat")}</AppText>
                    </Pressable>
                  ) : null}
                  {!searchFocused && !keyboardVisible
                    ? shortcuts.map((shortcut) => (
                        <Pressable
                          key={shortcut.id}
                          accessibilityRole="button"
                          accessibilityLabel={shortcut.title}
                          onPress={() => {
                            close();
                            shortcut.open();
                          }}
                          style={styles.row}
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
  drawer: { position: "absolute", left: 0, top: 0, bottom: 0 },
  navigation: { paddingHorizontal: 12, paddingBottom: 4 },
  header: { flexDirection: "row", alignItems: "center", paddingBottom: 8 },
  logo: { width: 30, height: 30, borderRadius: 8 },
  row: { minHeight: 52, paddingHorizontal: 12, flexDirection: "row", alignItems: "center" },
});
