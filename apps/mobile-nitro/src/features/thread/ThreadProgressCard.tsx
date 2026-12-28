import { useAtomValue } from "@effect/atom-react";
import { progressOverview, progressRow } from "@t3tools/client-runtime/progress-reporter";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProgressLaneSnapshot, ProgressTaskSnapshot } from "@t3tools/contracts/progress";
import {
  summarizeProgress,
  formatProgressCpu,
  formatProgressEta,
} from "@t3tools/shared/progressReporter";
import { formatBytes } from "@t3tools/shared/formatBytes";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, part, plural } from "gt-i18n";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";
import { useState, type ReactNode } from "react";

import monoFont from "../../assets/fonts/MesloLGS-NF-Regular.ttf";
import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme, type Theme } from "../../ui/theme.ts";

function progressColor(theme: Theme, state: ProgressLaneSnapshot["state"]) {
  return {
    error: theme.danger,
    completed: theme.done,
    paused: theme.warning,
    normal: theme.secondary,
    indeterminate: theme.muted,
  }[state];
}

function DismissProgress({ onPress }: { onPress: () => void }) {
  const theme = useTheme();
  const m = useMessages();
  return (
    <Pressable
      accessibilityTitle={m(msg("Dismiss progress"))}
      onPress={onPress}
      layout={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}
    >
      <Icon name="xmark" size={12} color={theme.muted} />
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

  const theme = useTheme();
  const color = progressColor(theme, row.state);
  return (
    <View layout={{ gap: 4 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <View
          layout={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            flexWrap: "wrap",
            columnGap: 8,
            rowGap: 2,
          }}
        >
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              flexGrow: 1,
              width: 140,
            }}
          >
            <View layout={{ width: 6, height: 6 }} style={{ background: color, cornerRadius: 3 }} />
            <Text
              layout={{ flexShrink: 1 }}
              fontSize={lane ? 12 : 13}
              fontWeight="medium"
              color={theme.foreground}
            >
              {row.label}
            </Text>
            {row.detail && (
              <Text layout={{ flexShrink: 1 }} fontSize={12} color={theme.muted}>
                {row.detail}
              </Text>
            )}
          </View>
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              flexGrow: 1,
              maxWidth: "100%",
              justifyContent: "flex-end",
            }}
          >
            {!!metrics && (
              <Text layout={{ flexShrink: 1 }} fontSize={11} color={theme.muted}>
                {metrics}
              </Text>
            )}
            {!!stats && (
              <Text font={monoFont} fontSize={11} color={theme.foreground}>
                {stats}
              </Text>
            )}
          </View>
        </View>
        {action}
      </View>
      <View
        layout={{ height: 2.5, overflow: "hidden" }}
        style={{ background: theme.subtleStrong, cornerRadius: 2 }}
      >
        <View
          layout={{ height: 2.5, width: display.width }}
          style={{ background: color, cornerRadius: 2 }}
        />
      </View>
      {!lane && display.resources.length > 0 && (
        <Text fontSize={11} color={theme.muted}>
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
  const theme = useTheme();
  const m = useMessages();
  const [lanesExpanded, setLanesExpanded] = useState(true);
  const lanes = task.lanes.length;
  const headerAction = (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
      {lanes > 0 && (
        <Pressable
          accessibilityTitle={
            lanesExpanded
              ? m(msg`Collapse lanes for ${{ build: task.label }}`)
              : m(msg`Expand lanes for ${{ build: task.label }}`)
          }
          onPress={() => setLanesExpanded((open) => !open)}
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 3,
            paddingHorizontal: 6,
            paddingVertical: 4,
          }}
        >
          <Text fontSize={11} color={theme.muted}>
            {m(
              msg`${plural({ lanes }, { one: part`${{ lanes }} lane`, other: part`${{ lanes }} lanes` })}`,
            )}
          </Text>
          <Icon
            name={lanesExpanded ? "chevron.up" : "chevron.down"}
            size={11}
            color={theme.muted}
          />
        </Pressable>
      )}
      {onOpen ? (
        <Pressable
          accessibilityTitle={task.threadId ? m(msg("Open thread")) : m(msg("System monitor"))}
          onPress={onOpen}
          layout={{ width: 28, height: 28, alignItems: "center", justifyContent: "center" }}
        >
          <Icon name="arrow.up.right" size={13} color={theme.muted} />
        </Pressable>
      ) : (
        action
      )}
    </View>
  );
  return (
    <View
      layout={{ paddingHorizontal: 12, paddingVertical: 10, gap: 7 }}
      style={flat ? {} : { background: theme.subtle, cornerRadius: 20 }}
    >
      <ProgressRow row={task} action={headerAction} />
      {lanesExpanded &&
        task.lanes.map((lane, index) => (
          <View key={lane.id} layout={{ gap: 6 }}>
            {index > 0 && (
              <View layout={{ height: 0.5 }} style={{ background: theme.borderSubtle }} />
            )}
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

  const theme = useTheme();
  const color = progressColor(theme, row.state);
  return (
    <View layout={{ overflow: "hidden" }} style={{ background: theme.subtle, cornerRadius: 12 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", paddingRight: 4 }}>
        <Pressable
          onPress={onToggle}
          accessibilityTitle={summary}
          layout={{
            minHeight: 34,
            flex: 1,
            paddingHorizontal: 10,
            paddingVertical: 6,
            justifyContent: "center",
            gap: 2,
          }}
        >
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <View layout={{ width: 6, height: 6 }} style={{ background: color, cornerRadius: 3 }} />
            <Text
              layout={{ flex: 1 }}
              numberOfLines={1}
              fontSize={12}
              fontWeight="medium"
              color={theme.foreground}
            >
              {[title, !view.activity && detail].filter(Boolean).join(" · ")}
            </Text>
            {!!stats && (
              <Text font={monoFont} fontSize={11} color={theme.foreground}>
                {stats}
              </Text>
            )}
            {!!resources && (
              <Text
                layout={{ flexShrink: 1, maxWidth: "35%" }}
                numberOfLines={1}
                fontSize={11}
                color={theme.muted}
              >
                {resources}
              </Text>
            )}
            <Icon name={expanded ? "chevron.up" : "chevron.down"} size={12} color={theme.muted} />
          </View>
          {!expanded && !!view.activity && (
            <Text numberOfLines={1} fontSize={11} color={theme.muted} layout={{ paddingLeft: 12 }}>
              {view.activity}
            </Text>
          )}
        </Pressable>
        {action}
      </View>
      <View layout={{ height: 2 }} style={{ background: theme.subtleStrong }}>
        <View layout={{ height: 2, width: display.width }} style={{ background: color }} />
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
  const theme = useTheme();
  const m = useMessages();
  const result = useAtomValue(
    serverEnvironment.progressTasks({ environmentId, input: threadId ? { threadId } : {} }),
  );
  const allowed = useAtomValue(serverEnvironment.dismissProgressTask.permissionAtom(environmentId));
  const view = progressOverview(
    AsyncResult.isSuccess(result) ? result.value.tasks : [],
    m,
    threadId,
  );
  const [expanded, setExpanded] = useState(false);
  if (!view.tasks.length) return null;

  function dismissAction(task: ProgressTaskSnapshot) {
    if (!threadId || !allowed) return null;
    return (
      <DismissProgress
        onPress={() => {
          void runAtomCommand(appAtomRegistry, serverEnvironment.dismissProgressTask, {
            environmentId,
            input: { id: task.id },
          });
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
    <View layout={{ gap: 6 }}>
      {threadId ? (
        <ProgressStrip
          view={view}
          expanded={expanded}
          onToggle={() => setExpanded(!expanded)}
          action={single && dismissAction(single)}
        />
      ) : (
        <Pressable
          onPress={() => setExpanded(!expanded)}
          layout={{ minHeight: 34, flexDirection: "row", alignItems: "center", gap: 8 }}
        >
          <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
            {m(msg("Active Builds & Lanes"))}
          </Text>
          <Text layout={{ flex: 1 }} fontSize={12} color={theme.muted}>
            {view.title}
          </Text>
          <Icon name={expanded ? "chevron.up" : "chevron.down"} size={12} color={theme.muted} />
        </Pressable>
      )}
      {threadId
        ? expanded && (
            <ScrollView
              contentInsetAdjustmentBehavior="never"
              layout={{ flex: undefined, maxHeight: 224 }}
            >
              <ScrollViewContent>
                <View layout={{ gap: 6 }}>{cards}</View>
              </ScrollViewContent>
            </ScrollView>
          )
        : cards}
    </View>
  );
}
