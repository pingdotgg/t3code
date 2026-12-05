import { StackActions, useNavigation } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useState, type ReactNode } from "react";
import { Keyboard, Pressable, StyleSheet, View, useWindowDimensions } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  runOnJS,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useKeyboardState } from "react-native-keyboard-controller";

import { AppText, AppTextInput } from "../../../components/ui/AppText";
import { SymbolView, type AppSymbolName } from "../../../components/ui/AppSymbol";
import { useControlTheme } from "../../../components/ui/useControlTheme";
import { useAdaptiveWorkspaceLayout, useWorkspacePaneState } from "../adaptive-workspace-context";
import { useSelectWorkspaceTab } from "./useSelectWorkspaceTab";
import { WorkspaceThreadSidebar } from "./WorkspaceThreadSidebar";
import { PullRequestGlyph } from "../../pull-requests/pullRequestGlyphs";
import { PhoneWorkspaceDrawerContext } from "./phone-workspace-drawer-context";
import { WORKSPACE_TAB_LABELS } from "./navigation-tabs";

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
  const drawerWidth = Math.min(340, width - 48);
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
  if (!props.enabled && visible) setVisible(false);
  const progress = useSharedValue(0);
  const reducedMotion = useReducedMotion();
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the native animation in sync with drawer visibility
  useEffect(() => {
    progress.value = withTiming(
      visible ? 1 : 0,
      { duration: reducedMotion ? 0 : 200 },
      (finished) => {
        if (finished && !visible) runOnJS(setMounted)(false);
      },
    );
  }, [visible, progress, reducedMotion]);
  const drawerStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: (progress.value - 1) * drawerWidth }],
  }));
  const backdropStyle = useAnimatedStyle(() => ({ opacity: progress.value }));
  // oxlint-disable-next-line react/capitalized-calls -- Gesture.Pan is the native gesture builder
  const edgeGesture = Gesture.Pan()
    .activeOffsetX(12)
    .failOffsetY([-20, 20])
    .onEnd((event) => {
      if (event.translationX > 40) runOnJS(open)();
    });
  const rows: ReadonlyArray<{ label: string; icon: AppSymbolName; onPress: () => void }> = [
    { label: gt("New chat"), icon: "square.and.pencil", onPress: startNewTask },
    { label: gt("Threads"), icon: "text.bubble", onPress: () => selectTab("threads") },
    {
      label: gt("Projects"),
      icon: "folder",
      onPress: () => navigation.dispatch(StackActions.push("SettingsProjectOverview")),
    },
    {
      label: gt("Agent activity"),
      icon: "bolt.circle",
      onPress: () => navigation.dispatch(StackActions.push("AgentActivity")),
    },
    {
      label: gt("Automations"),
      icon: "clock",
      onPress: () => navigation.dispatch(StackActions.push("SettingsScheduledTasks")),
    },
    {
      label: gt("Pull requests"),
      icon: PullRequestGlyph.pullRequest,
      onPress: () => selectTab("pullRequests"),
    },
    {
      label: m(WORKSPACE_TAB_LABELS.issues),
      icon: "git.issue",
      onPress: () => selectTab("issues"),
    },
    { label: gt("Usage"), icon: "chart.bar.xaxis", onPress: () => selectTab("usage") },
    {
      label: gt("Environments"),
      icon: "desktopcomputer",
      onPress: () => navigation.dispatch(StackActions.push("SettingsEnvironments")),
    },
    { label: gt("Settings"), icon: "gearshape", onPress: () => selectTab("settings") },
  ];

  return (
    <PhoneWorkspaceDrawerContext value={props.enabled ? { open } : null}>
      <View style={{ flex: 1 }}>
        <View
          style={{ flex: 1 }}
          accessibilityElementsHidden={visible}
          importantForAccessibility={visible ? "no-hide-descendants" : "auto"}
        >
          {props.children}
        </View>
        {props.enabled && !mounted ? (
          <GestureDetector gesture={edgeGesture}>
            <View style={styles.edge} />
          </GestureDetector>
        ) : null}
        {props.enabled && mounted ? (
          <View
            style={StyleSheet.absoluteFill}
            pointerEvents={visible ? "auto" : "none"}
            accessibilityViewIsModal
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
                <AppText className="px-3 pb-2 text-xl font-semibold">Halo</AppText>
                <AppTextInput
                  accessibilityLabel={gt("Search threads")}
                  placeholder={gt("Search", { $context: "search field placeholder" })}
                  value={primarySidebarSearchQuery}
                  onChangeText={setPrimarySidebarSearchQuery}
                  onFocus={() => setSearchFocused(true)}
                  onBlur={() => setSearchFocused(false)}
                  autoCapitalize="none"
                  returnKeyType="search"
                  className="mb-2"
                />
                {!searchFocused && !keyboardVisible
                  ? rows.map((row) => (
                      <Pressable
                        key={row.label}
                        accessibilityRole="button"
                        accessibilityLabel={row.label}
                        onPress={() => {
                          close();
                          row.onPress();
                        }}
                        style={styles.row}
                      >
                        <SymbolView
                          name={row.icon}
                          size={18}
                          tintColor={colors["--color-foreground"]}
                        />
                        <AppText className="ml-3 text-base">{row.label}</AppText>
                      </Pressable>
                    ))
                  : null}
              </View>
              <WorkspaceThreadSidebar
                width={drawerWidth}
                visible={visible}
                onNavigate={close}
                showProjectGroups
                expandedProjects={expandedProjects}
                onToggleProject={toggleProject}
              />
            </Animated.View>
          </View>
        ) : null}
      </View>
    </PhoneWorkspaceDrawerContext>
  );
}

const styles = StyleSheet.create({
  edge: { position: "absolute", left: 0, top: 90, bottom: 0, width: 20 },
  backdrop: { backgroundColor: "rgba(0, 0, 0, 0.48)" },
  drawer: { position: "absolute", left: 0, top: 0, bottom: 0 },
  navigation: { paddingHorizontal: 12, paddingBottom: 4 },
  row: { minHeight: 44, paddingHorizontal: 12, flexDirection: "row", alignItems: "center" },
});
