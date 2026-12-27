import { useAtomValue } from "@effect/atom-react";
import { progressOverview, progressRow } from "@t3tools/client-runtime/progress-reporter";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProgressLaneSnapshot, ProgressTaskSnapshot } from "@t3tools/contracts/progress";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

function ProgressRow({ row, onDismiss }: { row: ProgressLaneSnapshot; onDismiss?: () => void }) {
  const gt = useGT();
  const display = progressRow(row, useMessages());
  return (
    <View className="gap-1">
      <View className="flex-row items-center gap-2">
        <Text numberOfLines={1} className="flex-1 font-t3-medium text-sm text-foreground">
          {row.label}
        </Text>
        <Text className="text-xs text-foreground">
          {display.status} {display.percent}
        </Text>
        {onDismiss && (
          <Pressable
            accessibilityLabel={gt`Dismiss progress`}
            accessibilityRole="button"
            hitSlop={8}
            onPress={onDismiss}
            className="size-7 items-center justify-center"
          >
            <SymbolView name="xmark" size={12} tintColor="#888" />
          </Pressable>
        )}
      </View>
      <View className="h-1.5 overflow-hidden rounded-full bg-subtle-strong">
        <View
          className={
            row.state === "error"
              ? "h-full bg-danger-foreground"
              : row.state === "completed"
                ? "h-full bg-emerald-500"
                : "h-full bg-primary"
          }
          style={{ width: display.width }}
        />
      </View>
      {row.detail || display.rate ? (
        <View className="flex-row gap-2">
          <Text className="flex-1 text-xs text-foreground-muted" numberOfLines={1}>
            {row.detail}
          </Text>
          <Text className="text-xs text-foreground-muted">{display.rate}</Text>
        </View>
      ) : null}
      {display.resources.length > 0 && (
        <View className="flex-row flex-wrap gap-1">
          {display.resources.map((label) => (
            <Text
              key={label}
              className="rounded-md bg-subtle-strong px-1.5 py-0.5 text-xs text-foreground-muted"
            >
              {label}
            </Text>
          ))}
        </View>
      )}
    </View>
  );
}

export function ProgressTaskRows({
  task,
  expanded,
  onDismiss,
}: {
  task: ProgressTaskSnapshot;
  expanded: boolean;
  onDismiss?: () => void;
}) {
  return (
    <View className="gap-2 border-t border-border py-2">
      <ProgressRow row={task} {...(onDismiss ? { onDismiss } : {})} />
      {expanded &&
        task.lanes.map((lane) => (
          <View key={lane.id} className="ml-1 border-l border-border pl-3">
            <ProgressRow row={lane} />
          </View>
        ))}
    </View>
  );
}

export function ThreadProgressCard({
  environmentId,
  threadId,
}: {
  environmentId: EnvironmentId;
  threadId?: string;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    serverEnvironment.progressTasks({ environmentId, input: threadId ? { threadId } : {} }),
  );
  const allowed = useAtomValue(serverEnvironment.dismissProgressTask.permissionAtom(environmentId));
  const dismiss = useAtomCommand(serverEnvironment.dismissProgressTask, { reportFailure: false });
  const view = progressOverview(query.data?.tasks ?? [], useMessages(), threadId);
  const [expanded, setExpanded] = useState(!threadId);
  if (!view.tasks.length) return null;
  const cards = view.tasks.map((task) => (
    <ProgressTaskRows
      key={task.id}
      task={task}
      expanded={expanded}
      {...(threadId && allowed
        ? {
            onDismiss: () => {
              void dismiss({ environmentId, input: { id: task.id } }).then(() => query.refresh());
            },
          }
        : {})}
    />
  ));
  return (
    <View
      className={
        threadId ? "mx-3 mb-2 rounded-xl bg-subtle px-3" : "gap-1 rounded-xl bg-subtle px-3 py-2"
      }
    >
      {!threadId && (
        <Text className="font-t3-medium text-foreground">{gt`Active Builds & Lanes`}</Text>
      )}
      {view.showToggle && (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={() => setExpanded(!expanded)}
          className="min-h-11 justify-center"
        >
          <Text className="text-xs font-t3-medium text-foreground">
            {expanded ? "▾ " : "▸ "}
            {view.title}
          </Text>
        </Pressable>
      )}
      {threadId
        ? (expanded || !view.multiple) && (
            <ScrollView
              nestedScrollEnabled
              className="max-h-56"
              keyboardShouldPersistTaps="handled"
            >
              {cards}
            </ScrollView>
          )
        : expanded && cards}
    </View>
  );
}
