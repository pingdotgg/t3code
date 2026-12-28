import { useAtomValue } from "@effect/atom-react";
import { progressOverview, progressRow } from "@t3tools/client-runtime/progress-reporter";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProgressLaneSnapshot, ProgressTaskSnapshot } from "@t3tools/contracts/progress";
import {
  summarizeProgress,
  formatProgressCpu,
  formatProgressEta,
} from "@t3tools/shared/progressReporter";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { useGT, useMessages, msg, part, plural } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

const progressTone = {
  error: "bg-danger-foreground",
  completed: "bg-emerald-500",
  paused: "bg-warning-foreground",
  normal: "bg-foreground-secondary",
  indeterminate: "bg-foreground-muted",
};

function DismissProgress({ onPress }: { onPress: () => void }) {
  const gt = useGT();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`Dismiss progress`}
      hitSlop={6}
      onPress={onPress}
      className="size-8 items-center justify-center"
    >
      <SymbolView name="xmark" size={12} tintColorClassName="accent-foreground-muted" />
    </Pressable>
  );
}

function ProgressRow({
  row,
  lane,
  action,
}: {
  row: ProgressLaneSnapshot;
  lane?: boolean;
  action?: ReactNode;
}) {
  const display = progressRow(row, useMessages());
  const metrics = [...(lane ? display.resources : []), display.rate].filter(Boolean).join(" · ");
  const stats = [display.status, display.percent].filter(Boolean).join(" · ");

  const tone = progressTone[row.state];
  return (
    <View className="gap-1">
      <View className="flex-row items-center gap-1.5">
        <View className="flex-1 flex-row flex-wrap items-center gap-x-2 gap-y-0.5">
          <View className="grow basis-36 flex-row items-center gap-1.5">
            <View className={`size-1.5 rounded-full ${tone}`} />
            <Text
              className={lane ? "shrink font-t3-medium text-xs" : "shrink font-t3-medium text-sm"}
            >
              {row.label}
            </Text>
            {row.detail && (
              <Text className="shrink text-xs text-foreground-muted">{row.detail}</Text>
            )}
          </View>
          <View className="max-w-full grow flex-row items-center justify-end gap-2">
            {!!metrics && (
              <Text className="shrink text-2xs text-foreground-muted tabular-nums">{metrics}</Text>
            )}
            {!!stats && <Text className="text-xs font-t3-medium tabular-nums">{stats}</Text>}
          </View>
        </View>
        {action}
      </View>
      <View
        className="h-[2.5px] overflow-hidden rounded-full bg-subtle-strong"
        accessibilityRole="progressbar"
        accessibilityLabel={row.label}
        accessibilityValue={
          row.percent == null ? undefined : { min: 0, max: 100, now: row.percent }
        }
      >
        <View className={`h-full rounded-full ${tone}`} style={{ width: display.width }} />
      </View>
      {!lane && display.resources.length > 0 && (
        <Text className="text-2xs text-foreground-muted tabular-nums">
          {display.resources.join(" · ")}
        </Text>
      )}
    </View>
  );
}

export function ProgressTaskRows({
  flat = false,
  task,
  action,
  onOpen,
}: {
  task: ProgressTaskSnapshot;
  flat?: boolean;
  action?: ReactNode;
  onOpen?: (() => void) | undefined;
}) {
  const gt = useGT();
  const [lanesExpanded, setLanesExpanded] = useState(true);
  const lanes = task.lanes.length;
  const headerAction = (
    <View className="flex-row items-center gap-1">
      {lanes > 0 && (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: lanesExpanded }}
          accessibilityLabel={
            lanesExpanded
              ? gt`Collapse lanes for ${{ build: task.label }}`
              : gt`Expand lanes for ${{ build: task.label }}`
          }
          hitSlop={6}
          onPress={() => setLanesExpanded((open) => !open)}
          className="flex-row items-center gap-0.5 rounded-md px-1.5 py-1"
        >
          <Text className="text-2xs text-foreground-muted tabular-nums">
            {gt`${plural({ lanes }, { one: part`${{ lanes }} lane`, other: part`${{ lanes }} lanes` })}`}
          </Text>
          <SymbolView
            name={lanesExpanded ? "chevron.up" : "chevron.down"}
            size={11}
            tintColorClassName="accent-foreground-muted"
          />
        </Pressable>
      )}
      {onOpen ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={task.threadId ? gt`Open thread` : gt`System monitor`}
          hitSlop={6}
          onPress={onOpen}
          className="size-7 items-center justify-center"
        >
          <SymbolView
            name="arrow.up.right"
            size={13}
            tintColorClassName="accent-foreground-muted"
          />
        </Pressable>
      ) : (
        action
      )}
    </View>
  );
  return (
    <View
      className={
        flat
          ? "gap-1.5 border-t border-separator py-2"
          : "gap-1.5 rounded-[20px] bg-subtle px-3 py-2.5"
      }
    >
      <ProgressRow row={task} action={headerAction} />
      {lanesExpanded &&
        task.lanes.map((lane, index) => (
          <View
            key={lane.id}
            className={index ? "border-t border-border-subtle pt-1.5" : undefined}
          >
            <ProgressRow row={lane} lane />
          </View>
        ))}
    </View>
  );
}

function ProgressStrip({
  view,
  expanded,
  onToggle,
  action,
}: {
  view: ReturnType<typeof progressOverview>;
  expanded: boolean;
  onToggle: () => void;
  action: ReactNode;
}) {
  const m = useMessages();
  const single = view.tasks.length === 1 ? view.tasks[0] : undefined;
  const active = view.tasks.filter((task) => task.state !== "completed");
  const count = active.length;
  const lanes = active.reduce(
    (total, task) => total + task.lanes.filter((lane) => lane.state !== "completed").length,
    0,
  );
  const title =
    single?.label ??
    (count
      ? m(
          msg`${plural({ count }, { one: part`${{ count }} build`, other: part`${{ count }} builds` })}`,
        )
      : view.title);
  const detail = lanes
    ? m(
        msg`${plural({ lanes }, { one: part`${{ lanes }} lane`, other: part`${{ lanes }} lanes` })}`,
      )
    : single?.detail;
  const row: ProgressLaneSnapshot = single ?? {
    ...view.tasks[0]!,
    ...summarizeProgress(count ? active : view.tasks, false),
    state: !count
      ? "completed"
      : active.some((task) => task.state === "error")
        ? "error"
        : active.every((task) => task.state === "paused")
          ? "paused"
          : "normal",
  };
  const display = progressRow(row, m);
  const status =
    row.state === "normal" && row.etaSeconds ? formatProgressEta(row.etaSeconds) : display.status;
  const stats = [display.percent, (single || count) && status].filter(Boolean).join(" · ");
  const resources = [
    formatProgressCpu(row.resources?.cpuPercent),
    row.resources?.memoryBytes != null ? formatBytes(row.resources.memoryBytes) : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const summary = single
    ? [
        title,
        detail,
        view.activity,
        display.percent,
        display.status,
        ...display.resources.slice(0, 2),
      ]
        .filter(Boolean)
        .join(" · ")
    : view.title;

  const tone = progressTone[row.state];
  return (
    <View className="overflow-hidden rounded-xl bg-subtle">
      <View className="flex-row items-center pr-1">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={summary}
          accessibilityState={{ expanded }}
          hitSlop={5}
          onPress={onToggle}
          className="min-h-[34px] flex-1 justify-center gap-0.5 px-2.5 py-1.5"
        >
          <View className="flex-row items-center gap-1.5">
            <View className={`size-1.5 rounded-full ${tone}`} />
            <Text className="flex-1 text-xs font-t3-medium" numberOfLines={1}>
              {title}
              {!view.activity && detail && (
                <Text className="text-xs text-foreground-muted"> · {detail}</Text>
              )}
            </Text>
            {!!stats && <Text className="font-t3-medium text-xs tabular-nums">{stats}</Text>}
            {!!resources && (
              <Text
                className="max-w-[35%] shrink text-2xs text-foreground-muted tabular-nums"
                numberOfLines={1}
              >
                {resources}
              </Text>
            )}
            <SymbolView
              name={expanded ? "chevron.up" : "chevron.down"}
              size={12}
              tintColorClassName="accent-foreground-muted"
            />
          </View>
          {!expanded && !!view.activity && (
            <Text className="pl-3 text-2xs text-foreground-muted" numberOfLines={1}>
              {view.activity}
            </Text>
          )}
        </Pressable>
        {action}
      </View>
      <View className="h-0.5 bg-subtle-strong">
        <View className={`h-full ${tone}`} style={{ width: display.width }} />
      </View>
    </View>
  );
}

export function ThreadProgressCard({
  environmentId,
  threadId,
  onOpenThread,
}: {
  environmentId: EnvironmentId;
  threadId?: string;
  onOpenThread?: (threadId: string) => void;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    serverEnvironment.progressTasks({ environmentId, input: threadId ? { threadId } : {} }),
  );
  const allowed = useAtomValue(serverEnvironment.dismissProgressTask.permissionAtom(environmentId));
  const dismiss = useAtomCommand(serverEnvironment.dismissProgressTask, { reportFailure: false });
  const view = progressOverview(query.data?.tasks ?? [], useMessages(), threadId);
  const [expanded, setExpanded] = useState(false);
  if (!view.tasks.length) return null;

  function dismissAction(task: ProgressTaskSnapshot) {
    if (!threadId || !allowed) return null;
    return (
      <DismissProgress
        onPress={() => {
          void dismiss({ environmentId, input: { id: task.id } }).then(() => query.refresh());
        }}
      />
    );
  }
  const single = view.tasks.length === 1 ? view.tasks[0] : undefined;
  const cards =
    expanded &&
    view.tasks.map((task) => {
      const target = task.threadId;
      return (
        <ProgressTaskRows
          flat={!threadId}
          key={task.id}
          task={task}
          action={!single && dismissAction(task)}
          onOpen={target && onOpenThread ? () => onOpenThread(target) : undefined}
        />
      );
    });

  return (
    <View className={threadId ? "mx-3 mb-2 gap-1.5" : "gap-1.5"}>
      {threadId ? (
        <ProgressStrip
          view={view}
          expanded={expanded}
          onToggle={() => setExpanded(!expanded)}
          action={single && dismissAction(single)}
        />
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={() => setExpanded(!expanded)}
          className="min-h-[34px] flex-row items-center gap-2"
        >
          <Text className="font-t3-medium text-foreground">{gt`Active Builds & Lanes`}</Text>
          <Text className="flex-1 text-xs text-foreground-muted tabular-nums">{view.title}</Text>
          <SymbolView
            name={expanded ? "chevron.up" : "chevron.down"}
            size={12}
            tintColorClassName="accent-foreground-muted"
          />
        </Pressable>
      )}
      {threadId
        ? expanded && (
            <ScrollView
              nestedScrollEnabled
              className="max-h-56"
              contentContainerClassName="gap-1.5"
              keyboardShouldPersistTaps="handled"
            >
              {cards}
            </ScrollView>
          )
        : cards}
    </View>
  );
}
