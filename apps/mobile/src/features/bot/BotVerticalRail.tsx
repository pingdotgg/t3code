import { useIsFocused } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { BotWorkTab } from "@t3tools/client-runtime/state/bot-work";
import { resolveThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import { botThreadId, type EnvironmentId } from "@t3tools/contracts";
import { GlassView } from "expo-glass-effect";
import { part, plural, useGT } from "gt-react-native";
import { useEffect, useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { withUniwind } from "uniwind";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useAppActive, useReduceMotionEnabled } from "../../lib/appState";
import { cn } from "../../lib/cn";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../native/native-glass";
import { useQuietThreadShell } from "../../state/entities";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { useBotQuestions } from "./BotQuestions";
import { useBotTodos } from "./botTodoClose";

const WORKING_DOT_STEP_MS = 750;

const UniwindGlassView = withUniwind(GlassView, {
  style: { fromClassName: "className" },
});

/** Native Liquid Glass pill on iOS 26+, bordered translucent fallback elsewhere. */
export function BotGlassPillSurface(props: {
  readonly className?: string;
  readonly active?: boolean;
  readonly children: ReactNode;
}) {
  const { themeAppearance } = useAppearancePreferences();
  if (NATIVE_LIQUID_GLASS_SUPPORTED) {
    return (
      // No overflow-hidden on interactive GlassView: clipsToBounds clips UIKit's interactive glass highlight.
      <UniwindGlassView
        colorScheme={themeAppearance}
        glassEffectStyle="regular"
        isInteractive
        className={cn("rounded-full", props.className)}
      >
        {props.children}
      </UniwindGlassView>
    );
  }
  return (
    <View
      className={cn(
        "rounded-full border bg-glass-fallback shadow-md shadow-black/10",
        props.active ? "border-primary" : "border-border",
        props.className,
      )}
    >
      {props.children}
    </View>
  );
}

/** Slow-timer working dot state and waiting counts for the bot rail and header button. */
export function useBotChromeIndicators(environmentId: EnvironmentId) {
  const reducedMotion = useReduceMotionEnabled();
  const appIsActive = useAppActive();
  const screenIsFocused = useIsFocused();
  const botShell = useQuietThreadShell(scopeThreadRef(environmentId, botThreadId(environmentId)));
  const waitingQuestions = useBotQuestions(environmentId, botShell).waiting;
  const reviewTodos = useBotTodos(environmentId, botShell).reviewCount;
  const waitingCount = waitingQuestions + reviewTodos;
  const listStatus = botShell === null ? "ready" : resolveThreadListStatus(botShell);
  const working = listStatus === "working" || listStatus === "preparing";
  const stepping = working && !reducedMotion && appIsActive && screenIsFocused;
  const [lit, setLit] = useState(true);
  // Step opacity on a slow timer instead of a per-frame Reanimated loop (docs/internals/16_performance-regressions.md).
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- toggles the working indicator dot on an interval while active
  useEffect(() => {
    if (!stepping) return;
    const timer = setInterval(() => setLit((current) => !current), WORKING_DOT_STEP_MS);
    return () => clearInterval(timer);
  }, [stepping]);

  return {
    waitingQuestions,
    reviewTodos,
    waitingCount,
    working,
    dotOpacity: !stepping || lit ? 1 : 0.35,
  };
}

interface RailTabItem {
  readonly value: BotWorkTab;
  readonly icon: AppSymbolName;
  readonly label: string;
  readonly badgeCount?: number;
  readonly showWorkingDot?: boolean;
}

/**
 * Vertical Liquid Glass rail for iPhone Duo (native 84pt verticalBarEdge) and wide landscape
 * foldables/tablets: Close and Work toggle at top with mistap spacing, 4-tab capsule at bottom.
 */
export function BotVerticalRail(props: {
  readonly edge: "left" | "right";
  readonly width: number;
  readonly topInset: number;
  readonly usesNativeVerticalBar: boolean;
  readonly docked: boolean;
  readonly workOpen: boolean;
  readonly activeTab: BotWorkTab;
  readonly servesTokens: boolean;
  readonly environmentId: EnvironmentId;
  readonly onClose: () => void;
  readonly onToggleWork: () => void;
  readonly onSelectTab: (tab: BotWorkTab) => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { waitingQuestions, reviewTodos, waitingCount, working, dotOpacity } =
    useBotChromeIndicators(props.environmentId);

  const workBaseLabel = props.docked
    ? props.workOpen
      ? gt`Hide work panel`
      : gt`Show work panel`
    : gt`Agents, questions, and to-dos`;
  const workCountLabel =
    waitingCount === 0
      ? workBaseLabel
      : gt`${plural(
          { count: waitingCount },
          {
            one: part`${{ label: workBaseLabel }}, ${{ count: waitingCount }} waiting on you`,
            other: part`${{ label: workBaseLabel }}, ${{ count: waitingCount }} waiting on you`,
          },
        )}`;
  const workAccessibilityLabel = working
    ? gt`${{ label: workCountLabel }}, working`
    : workCountLabel;

  const tabs: ReadonlyArray<RailTabItem> = [
    {
      value: "coding",
      icon: "chevron.left.forwardslash.chevron.right",
      label: gt({ context: "tab, the threads and tasks the bot started" })`Coding`,
      showWorkingDot: working,
    },
    {
      value: "questions",
      icon: "questionmark.circle",
      label:
        waitingQuestions > 0
          ? gt`${plural(
              { count: waitingQuestions },
              {
                one: part`Questions, ${{ count: waitingQuestions }} waiting`,
                other: part`Questions, ${{ count: waitingQuestions }} waiting`,
              },
            )}`
          : gt({ context: "tab, the bot's questions for the user" })`Questions`,
      badgeCount: waitingQuestions,
    },
    {
      value: "todos",
      icon: "checklist",
      label:
        reviewTodos > 0
          ? gt`${plural(
              { count: reviewTodos },
              {
                one: part`To-dos, ${{ count: reviewTodos }} waiting for review`,
                other: part`To-dos, ${{ count: reviewTodos }} waiting for review`,
              },
            )}`
          : gt({ context: "tab, the bot's to-do list" })`To-dos`,
      badgeCount: reviewTodos,
    },
    ...(props.servesTokens
      ? [
          {
            value: "tokens" as const,
            icon: "chart.bar.xaxis" as const,
            label: gt({ context: "tab, the bot's token usage" })`Tokens`,
          },
        ]
      : []),
  ];

  // Synthetic Android/tablet rails extend into the outer horizontal safe area while centering controls.
  const trailingPad = props.usesNativeVerticalBar
    ? 0
    : props.edge === "right"
      ? Math.round(insets.right)
      : Math.round(insets.left);

  return (
    <View
      style={{
        width: props.width,
        paddingTop: props.topInset,
        paddingBottom: Math.max(insets.bottom, 12) + 4,
        paddingRight: props.edge === "right" ? trailingPad : 0,
        paddingLeft: props.edge === "left" ? trailingPad : 0,
      }}
      className={cn(
        "items-center bg-screen",
        !props.usesNativeVerticalBar &&
          (props.edge === "right"
            ? "border-l border-border-subtle"
            : "border-r border-border-subtle"),
      )}
    >
      <BotGlassPillSurface className="size-11 items-center justify-center">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Close bot`}
          onPress={props.onClose}
          className="size-11 items-center justify-center rounded-full active:opacity-70"
        >
          <SymbolView name="xmark" size={17} tintColorClassName="accent-foreground" />
        </Pressable>
      </BotGlassPillSurface>

      {/* Extra separation keeps the close button from absorbing taps aimed at the work toggle. */}
      <View className="h-4" />

      <View>
        <BotGlassPillSurface
          active={props.workOpen}
          className="size-11 items-center justify-center"
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={workAccessibilityLabel}
            accessibilityState={{ busy: working, selected: props.workOpen }}
            onPress={props.onToggleWork}
            className="size-11 items-center justify-center rounded-full active:opacity-70"
          >
            <SymbolView
              name="sidebar.right"
              size={20}
              tintColorClassName={props.workOpen ? "accent-primary-text" : "accent-foreground"}
            />
          </Pressable>
        </BotGlassPillSurface>
        {waitingCount > 0 ? (
          <View
            pointerEvents="none"
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            className="absolute -right-0.5 -top-0.5 min-w-[18px] items-center justify-center rounded-full bg-warning px-1 py-px"
          >
            <Text className="text-3xs font-t3-bold tabular-nums text-warning-foreground">
              {waitingCount}
            </Text>
          </View>
        ) : null}
        {working ? (
          <View
            pointerEvents="none"
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            className="absolute bottom-0.5 right-0.5 size-2.5 rounded-full border-[1.5px] border-screen bg-adaptive-sky-600-400"
            style={{ opacity: dotOpacity }}
          />
        ) : null}
      </View>

      <View className="flex-1" />

      <BotGlassPillSurface className="px-1.5 py-2">
        <View accessibilityRole="tablist" className="items-center gap-1.5">
          {tabs.map((item) => {
            const selected = item.value === props.activeTab;
            const highlighted = selected && (props.workOpen || !props.docked);
            return (
              <View key={item.value}>
                <Pressable
                  accessibilityRole="tab"
                  accessibilityLabel={item.label}
                  accessibilityState={{ selected }}
                  onPress={() => props.onSelectTab(item.value)}
                  className={cn(
                    "size-10 items-center justify-center rounded-full active:opacity-70",
                    highlighted && "bg-grouped-card",
                  )}
                >
                  <SymbolView
                    name={item.icon}
                    size={18}
                    tintColorClassName={highlighted ? "accent-primary-text" : "accent-icon-muted"}
                  />
                </Pressable>
                {item.badgeCount !== undefined && item.badgeCount > 0 ? (
                  <View
                    pointerEvents="none"
                    accessibilityElementsHidden
                    importantForAccessibility="no-hide-descendants"
                    className="absolute -right-0.5 -top-0.5 min-w-[16px] items-center justify-center rounded-full bg-warning px-1 py-px"
                  >
                    <Text className="text-3xs font-t3-bold tabular-nums text-warning-foreground">
                      {item.badgeCount}
                    </Text>
                  </View>
                ) : null}
                {item.showWorkingDot ? (
                  <View
                    pointerEvents="none"
                    accessibilityElementsHidden
                    importantForAccessibility="no-hide-descendants"
                    className="absolute bottom-0.5 right-0.5 size-2 rounded-full border border-screen bg-adaptive-sky-600-400"
                    style={{ opacity: dotOpacity }}
                  />
                ) : null}
              </View>
            );
          })}
        </View>
      </BotGlassPillSurface>
    </View>
  );
}
