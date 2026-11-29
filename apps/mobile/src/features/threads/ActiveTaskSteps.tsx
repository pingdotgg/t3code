import type { deriveThreadActiveSteps } from "@t3tools/client-runtime/state/orchestration-v2-projection";
import { useGT } from "gt-react-native";
import { useId, useState } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { isMobileStockDark, themeColorWithAlpha } from "../../lib/mobileTheme";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

type ProjectedProgress = NonNullable<ReturnType<typeof deriveThreadActiveSteps>>;
type ProjectedStep = ProjectedProgress["steps"][number];
// The current wire projection only supplies pending, running and completed.
type TaskStep = Omit<ProjectedStep, "status"> & {
  readonly status: ProjectedStep["status"] | "failed" | "skipped";
};
export type ActiveTaskProgress = Omit<ProjectedProgress, "steps" | "activeStep"> & {
  readonly steps: readonly TaskStep[];
  readonly activeStep: TaskStep | undefined;
};

const TASK_CARD_RADIUS = 16;
const SEGMENT_HEIGHT = 4;
const CHECKLIST_MAX_HEIGHT = 192;

type GradientStop = string | { readonly color: string; readonly opacity: number };

const STOCK_SURFACE: readonly GradientStop[] = [
  { color: "#19162c", opacity: 0.925 },
  { color: "#0e0d19", opacity: 0.97 },
];
const DARK_SEGMENTS = {
  completed: ["#ec4899", "#8b5cf6", "#22d3ee"],
  running: ["#ff54b0", "#b676ff", "#36eeff"],
  complete: ["#22c55e", "#34d399", "#22d3ee"],
};
const LIGHT_SEGMENTS = {
  completed: ["#c02683", "#7c3aed", "#0891b2"],
  running: ["#db2777", "#9333ea", "#06b6d4"],
  complete: ["#15803d", "#059669", "#0891b2"],
};

function TaskGradient({
  colors,
  radius,
  vertical = false,
}: {
  readonly colors: readonly GradientStop[];
  readonly radius: number;
  readonly vertical?: boolean;
}) {
  const id = `task-gradient-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  return (
    <Svg width="100%" height="100%">
      <Defs>
        <LinearGradient
          id={id}
          x1="0%"
          y1="0%"
          x2={vertical ? "0%" : "100%"}
          y2={vertical ? "100%" : "0%"}
        >
          {colors.map((stop, index) => {
            const color = typeof stop === "string" ? stop : stop.color;
            const opacity = typeof stop === "string" ? 1 : stop.opacity;
            return (
              <Stop
                key={`${color}-${opacity}`}
                offset={index / (colors.length - 1)}
                stopColor={color}
                stopOpacity={opacity}
              />
            );
          })}
        </LinearGradient>
      </Defs>
      <Rect width="100%" height="100%" rx={radius} fill={`url(#${id})`} />
    </Svg>
  );
}

export function ActiveTaskSteps({ progress }: { readonly progress: ActiveTaskProgress }) {
  const gt = useGT();
  const { themeVariables: colors, themeAppearance, themeId } = useAppearancePreferences();
  const [expanded, setExpanded] = useState(false);
  const { activeStep, currentNumber, total, steps, completedCount } = progress;
  const failedIndex = steps.findIndex((step) => step.status === "failed");
  const failed = failedIndex !== -1;
  const complete = !failed && completedCount === total;
  const current = failed ? failedIndex + 1 : currentNumber;
  const title = (failed ? steps[failedIndex] : activeStep)?.text ?? "";
  const dark = themeAppearance === "dark";
  const stockDark = isMobileStockDark(themeId, themeAppearance);
  const segments = dark ? DARK_SEGMENTS : LIGHT_SEGMENTS;
  const green = dark ? "#4ade80" : "#15803d";
  const coral = stockDark ? "#ff8796" : colors["--color-danger-foreground"];
  const cyan = dark ? "#78e8fa" : "#0e7490";
  const activeColor = stockDark ? "#c2adff" : colors["--color-primary-text"];
  const badgeColor = failed ? coral : complete ? green : activeColor;
  const badgeBackground =
    stockDark && !failed && !complete ? "#27203c" : themeColorWithAlpha(badgeColor, 0.12);
  const cardBorder = stockDark ? "rgba(168, 155, 226, 0.21)" : colors["--color-border-subtle"];
  const divider = stockDark ? "rgba(168, 155, 226, 0.13)" : colors["--color-separator"];
  const track = stockDark
    ? "rgba(148, 138, 188, 0.16)"
    : themeColorWithAlpha(colors["--color-foreground-muted"], 0.21);
  const statusLabels = {
    completed: gt("Completed"),
    running: gt("Running"),
    pending: gt("Pending"),
    failed: gt("Failed", { $context: "checklist step status" }),
    skipped: gt("Skipped", { $context: "checklist step status" }),
  };
  const position = failed
    ? gt("Failed {current}/{total}", { current, total })
    : complete
      ? gt("Completed {current}/{total}", { current, total })
      : gt("Step {current}/{total}", { current, total });
  const accessibilityLabel =
    failed || complete
      ? gt("Step {current} of {total}: {step} ({status})", {
          current,
          total,
          step: title,
          status: statusLabels[failed ? "failed" : "completed"],
        })
      : gt("Step {current} of {total}: {step}", { current, total, step: title });

  return (
    <View
      className="mx-3 mt-1.5 mb-1 shrink-0"
      style={{
        borderRadius: TASK_CARD_RADIUS,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: cardBorder,
        borderTopColor: stockDark ? "rgba(194, 173, 255, 0.33)" : cardBorder,
        backgroundColor: stockDark ? undefined : colors["--color-card"],
        boxShadow: dark ? "0 -3px 14px rgba(4, 3, 12, 0.35)" : "0 -2px 10px rgba(33, 22, 47, 0.07)",
      }}
    >
      {stockDark ? (
        <View
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={StyleSheet.absoluteFill}
        >
          <TaskGradient colors={STOCK_SURFACE} radius={TASK_CARD_RADIUS} vertical />
        </View>
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((value) => !value)}
        className="min-h-11 justify-center gap-2 px-3 py-2.5 active:opacity-70"
        testID="thread-task-steps"
      >
        <View className="flex-row items-center gap-2">
          <View
            className="max-w-[56%] shrink-0 rounded-full px-2 py-0.5"
            style={{ backgroundColor: badgeBackground }}
          >
            <Text
              numberOfLines={1}
              className="text-xs font-semibold tabular-nums"
              style={{ color: badgeColor }}
            >
              {position}
            </Text>
          </View>
          <Text
            numberOfLines={1}
            ellipsizeMode="tail"
            className="min-w-0 flex-1 text-sm font-semibold"
          >
            {title}
          </Text>
          <SymbolView
            name={expanded ? "chevron.up" : "chevron.down"}
            size={14}
            tintColorClassName="accent-icon-muted"
          />
        </View>
        <View
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          className="flex-row"
          style={{ gap: Math.min(5, 60 / Math.max(1, total - 1)) }}
        >
          {steps.map(({ id, status }) => {
            const gradient =
              status === "completed"
                ? segments[complete ? "complete" : "completed"]
                : status === "running"
                  ? segments.running
                  : undefined;
            return (
              <View
                key={id}
                testID={`thread-task-segment-${status}`}
                className="min-w-0 flex-1"
                style={{
                  height: SEGMENT_HEIGHT,
                  borderRadius: SEGMENT_HEIGHT / 2,
                  backgroundColor: status === "failed" ? coral : gradient ? undefined : track,
                  boxShadow:
                    status === "running"
                      ? dark
                        ? "0 0 8px rgba(56, 189, 248, 0.45)"
                        : "0 0 5px rgba(8, 145, 178, 0.2)"
                      : undefined,
                }}
              >
                {gradient ? <TaskGradient colors={gradient} radius={SEGMENT_HEIGHT / 2} /> : null}
              </View>
            );
          })}
        </View>
      </Pressable>
      {expanded ? (
        <View style={{ borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: divider }}>
          <ScrollView
            nestedScrollEnabled
            keyboardShouldPersistTaps="handled"
            style={{ maxHeight: CHECKLIST_MAX_HEIGHT }}
            contentContainerStyle={{ paddingHorizontal: 10, paddingVertical: 8 }}
          >
            {steps.map(({ id, text, status }) => (
              <View
                key={id}
                className="min-h-8 flex-row items-start gap-2 rounded-[9px] px-1.5 py-1.5"
                style={{
                  backgroundColor:
                    status === "running"
                      ? themeColorWithAlpha(cyan, dark ? 0.08 : 0.07)
                      : status === "failed"
                        ? themeColorWithAlpha(coral, 0.08)
                        : undefined,
                }}
              >
                <View
                  className="h-5 w-4 shrink-0 items-center justify-center"
                  accessibilityElementsHidden
                  importantForAccessibility="no-hide-descendants"
                >
                  {status === "completed" || status === "failed" ? (
                    <SymbolView
                      name={status === "completed" ? "checkmark" : "exclamationmark.circle"}
                      size={14}
                      tintColor={status === "completed" ? green : coral}
                    />
                  ) : (
                    <View
                      className={
                        status === "running" ? "size-[7px] rounded-full" : "size-1.5 rounded-full"
                      }
                      style={{
                        backgroundColor:
                          status === "running"
                            ? cyan
                            : themeColorWithAlpha(colors["--color-foreground-muted"], 0.65),
                        boxShadow:
                          status === "running" && dark
                            ? "0 0 7px rgba(120, 232, 250, 0.48)"
                            : undefined,
                      }}
                    />
                  )}
                </View>
                <Text
                  accessibilityLabel={gt("{step} ({status})", {
                    step: text,
                    status: statusLabels[status],
                  })}
                  className={
                    status === "running"
                      ? "min-w-0 flex-1 text-sm font-semibold"
                      : status === "pending" || status === "skipped"
                        ? "min-w-0 flex-1 text-sm text-foreground-muted"
                        : "min-w-0 flex-1 text-sm"
                  }
                  style={status === "failed" ? { color: coral } : undefined}
                >
                  {text}
                </Text>
              </View>
            ))}
          </ScrollView>
        </View>
      ) : null}
    </View>
  );
}
