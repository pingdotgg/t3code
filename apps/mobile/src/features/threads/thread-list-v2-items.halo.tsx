import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentMachineKind } from "@t3tools/contracts";
import { msg, part, plural, useGT } from "gt-react-native";
import { View } from "react-native";

import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import { LiveActivityDots } from "./live-activity-dots";
import { modelAccentColor } from "./model-preset-switcher";
import { QueuedMessageIcon } from "./queued-message-icon";
import { selectedThreadRowColors } from "./thread-list-v2-row-appearance";
import type { ThreadRowProviderInstance } from "./thread-provider-instance";

type Gt = ReturnType<typeof useGT>;

/** Draft and queued rows match thread rows, which carry no project favicon. */
export const HALO_PENDING_ROW_SHOWS_PROJECT_ICON: boolean = false;

export const HALO_SETTLED_SHELF_COPY = {
  label: msg({ context: "thread list section" })`History`,
  count: ({ count }: { count: number }) =>
    msg`${plural(
      { count },
      {
        one: part`${{ count }} completed thread`,
        other: part`${{ count }} completed threads`,
      },
    )}`,
  collapse: msg("Collapses the history."),
  expand: msg("Expands the history."),
} as const;

export function ThreadRowStatusIcon(props: {
  readonly name: AppSymbolName;
  readonly size: number;
  readonly tintColorClassName: string;
  /** A working chat hops dots in its model's color, or the app accent without one. */
  readonly working: boolean;
  readonly workingColor: string | undefined;
}) {
  if (props.working) {
    return (
      <View
        className="items-center justify-center"
        style={{ width: props.size, height: props.size }}
      >
        <LiveActivityDots {...(props.workingColor ? { color: props.workingColor } : {})} />
      </View>
    );
  }
  return (
    <SymbolView
      name={props.name}
      size={props.size}
      tintColorClassName={props.tintColorClassName}
      type="monochrome"
      weight="semibold"
    />
  );
}

// A working chat shows the hopping dots in its model's color instead of a still symbol.
export function haloThreadRowWorkingColor(
  working: boolean,
  thread: EnvironmentThreadShell,
  providerInstance: ThreadRowProviderInstance | null,
) {
  return working
    ? modelAccentColor(
        thread.modelSelection.model,
        providerInstance?.driverKind,
        providerInstance?.accentColor,
      )
    : undefined;
}

interface HaloCompactRow {
  readonly thread: EnvironmentThreadShell;
  readonly compact?: "indented" | "flush";
  readonly compactContext?: string | null;
  readonly phoneDrawer?: boolean;
  readonly environmentLabel: string | null;
  readonly environmentMachine?: EnvironmentMachineKind;
  readonly hasQueuedMessages?: boolean;
}

/** Screen readers hear the drawer's environment and project, which a compact row shows. */
export function haloThreadRowAccessibilityLabel(
  baseLabel: string,
  row: HaloCompactRow,
  hostPressureTitle: string | undefined,
) {
  return [
    baseLabel,
    row.compact === "flush" ? row.environmentLabel : null,
    row.compactContext,
    hostPressureTitle,
  ]
    .filter(Boolean)
    .join(", ");
}

/** Swipe actions are also screen-reader actions, since VoiceOver cannot swipe a row. */
export function haloTriageAccessibility(
  gt: Gt,
  input: {
    readonly preview: boolean | undefined;
    readonly canOperateThread: boolean;
    readonly title: string;
    readonly primaryAction: { readonly accessibilityLabel: string; readonly onPress: () => void };
    readonly onDelete: () => void;
  },
) {
  const triageActions =
    !input.preview && input.canOperateThread
      ? [
          { name: "primaryTriage", label: input.primaryAction.accessibilityLabel },
          { name: "delete", label: gt`Delete ${{ title: input.title }}` },
        ]
      : [];
  return {
    withActions: <Action extends { readonly name: string }>(actions: readonly Action[]) =>
      triageActions.length === 0 ? actions : [...actions, ...triageActions],
    onAction: (actionName: string) => {
      if (actionName === "primaryTriage") input.primaryAction.onPress();
      if (actionName === "delete") input.onDelete();
    },
  };
}

export function haloPendingRowAccessibility(
  gt: Gt,
  row: {
    readonly environmentLabel: string | null;
    readonly compactContext?: string | null;
    readonly onDeletePendingTask: (pendingTask: PendingNewTask) => void;
  },
  pendingTask: PendingNewTask,
  isDraft: boolean,
) {
  return {
    accessibilityLabel: [pendingTask.title, row.environmentLabel, row.compactContext]
      .filter(Boolean)
      .join(", "),
    accessibilityActions: [
      { name: "delete", label: isDraft ? gt`Discard draft` : gt`Delete queued task` },
    ],
    onAccessibilityAction: (event: { readonly nativeEvent: { readonly actionName: string } }) => {
      if (event.nativeEvent.actionName === "delete") row.onDeletePendingTask(pendingTask);
    },
  };
}

/** One line for the iPhone chat list: the title, plus a status only when the chat has one. */
export function HaloCompactThreadRowContent(props: {
  readonly row: HaloCompactRow & { readonly compact: "indented" | "flush" };
  readonly selected: boolean;
  readonly recede: boolean;
  readonly regeneratingTitle: boolean;
  readonly appearance: {
    readonly foregroundClassName: string;
    readonly mutedForegroundClassName: string;
  };
  readonly tone: { readonly icon: string; readonly text: string };
  readonly woke: boolean;
  readonly statusLabel:
    | {
        readonly label: string | null;
        readonly icon: AppSymbolName;
        readonly className: string;
        readonly iconTintClassName: string;
      }
    | undefined;
  readonly working: boolean;
  readonly workingColor: string | undefined;
}) {
  const gt = useGT();
  const { row, selected, statusLabel, woke } = props;
  const phoneDrawer = row.phoneDrawer === true;
  return (
    <View
      className={cn(
        phoneDrawer ? "min-h-[52px]" : "min-h-11",
        "flex-row items-center gap-2 py-2 pr-3",
        row.compact === "indented" ? "pl-10" : "pl-3",
      )}
    >
      <View className="min-w-0 flex-1">
        <Text
          className={cn(
            phoneDrawer ? "text-lg" : "text-sm",
            selected
              ? selectedThreadRowColors.foregroundClassName
              : props.recede
                ? props.appearance.mutedForegroundClassName
                : props.appearance.foregroundClassName,
            props.regeneratingTitle && "opacity-55",
          )}
          numberOfLines={1}
        >
          {row.thread.title}
        </Text>
        {row.compact === "flush" && (row.environmentLabel || row.compactContext) ? (
          <View className="mt-0.5 flex-row items-center gap-2">
            {row.environmentLabel ? (
              <View
                className={cn(
                  "min-w-0 shrink flex-row items-center gap-1",
                  row.compactContext && "max-w-[45%]",
                )}
              >
                {row.environmentMachine ? (
                  <EnvironmentMachineSymbol
                    kind={row.environmentMachine}
                    size={13}
                    tintColorClassName={props.tone.icon}
                  />
                ) : null}
                <Text className={cn("shrink text-sm", props.tone.text)} numberOfLines={1}>
                  {row.environmentLabel}
                </Text>
              </View>
            ) : null}
            {row.compactContext ? (
              <View className="min-w-0 flex-1 flex-row items-center gap-1">
                <SymbolView name="folder" size={13} tintColorClassName={props.tone.icon} />
                <Text className={cn("shrink text-sm", props.tone.text)} numberOfLines={1}>
                  {row.compactContext}
                </Text>
              </View>
            ) : null}
          </View>
        ) : null}
      </View>
      {row.hasQueuedMessages ? <QueuedMessageIcon selected={selected} /> : null}
      {woke || statusLabel ? (
        <View className="flex-row items-center gap-1">
          <ThreadRowStatusIcon
            name={woke ? "alarm" : statusLabel!.icon}
            size={phoneDrawer ? 14 : 12}
            tintColorClassName={
              selected
                ? selectedThreadRowColors.iconTintClassName
                : woke
                  ? "accent-warning-foreground"
                  : statusLabel!.iconTintClassName
            }
            working={!woke && props.working}
            workingColor={props.workingColor}
          />
          {woke || statusLabel!.label ? (
            <Text
              className={cn(
                phoneDrawer ? "text-sm font-t3-medium" : "text-xs font-t3-medium",
                selected
                  ? selectedThreadRowColors.foregroundClassName
                  : woke
                    ? "text-warning-foreground"
                    : statusLabel!.className,
              )}
            >
              {woke ? gt({ context: "thread came back from snooze" })`Woke` : statusLabel!.label}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
