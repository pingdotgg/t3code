import {
  buildHistoryLabel,
  buildHistorySubtitle,
  threadBuildHistory,
} from "@t3tools/client-runtime/progress-history";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProgressLaneSnapshot } from "@t3tools/contracts/progress";
import { useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { RowPressable } from "../../components/ui/RowPressable";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";

function ResultRow({
  row,
  expanded,
  onToggle,
}: {
  row: ProgressLaneSnapshot;
  expanded?: boolean;
  onToggle?: () => void;
}) {
  const { duration, subtitle } = buildHistorySubtitle(row, useMessages());
  const content = (
    <ListRowLayout
      icon={
        row.state === "completed"
          ? "checkmark.circle"
          : row.state === "error"
            ? "xmark.circle"
            : "clock"
      }
      tone={row.state === "error" ? "danger" : "default"}
      label={row.label}
      detail={duration}
      description={subtitle}
      accessory={
        onToggle && (
          <SymbolView
            name={expanded ? "chevron.down" : "chevron.right"}
            size={16}
            tintColorClassName="accent-chevron"
          />
        )
      }
    />
  );
  if (!onToggle) return content;
  return (
    <RowPressable
      accessibilityRole="button"
      accessibilityState={{ expanded: !!expanded }}
      onPress={onToggle}
    >
      {content}
    </RowPressable>
  );
}

export function ThreadBuildHistory({
  environmentId,
  threadId,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
}) {
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const [openBuild, setOpenBuild] = useState<string | null>(null);
  const { data } = useEnvironmentQuery(
    serverEnvironment.progressTasks({ environmentId, input: { threadId, includeHistory: true } }),
  );
  const tasks = threadBuildHistory(data?.tasks ?? [], threadId);
  if (!tasks.length) return null;

  return (
    <ListSection separated>
      <RowPressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded(!expanded)}
      >
        <ListRowLayout
          icon="clock"
          label={m(buildHistoryLabel)}
          detail={String(tasks.length)}
          accessory={
            <SymbolView
              name={expanded ? "chevron.down" : "chevron.right"}
              size={16}
              tintColorClassName="accent-chevron"
            />
          }
        />
      </RowPressable>
      {expanded &&
        tasks.map((task) => (
          <View key={task.id}>
            {task.lanes.length > 0 ? (
              <ResultRow
                row={task}
                expanded={openBuild === task.id}
                onToggle={() => setOpenBuild(openBuild === task.id ? null : task.id)}
              />
            ) : (
              <ResultRow row={task} />
            )}
            {openBuild === task.id && (
              <View className="ps-5">
                {task.lanes.map((lane) => (
                  <ResultRow key={lane.id} row={lane} />
                ))}
              </View>
            )}
          </View>
        ))}
    </ListSection>
  );
}
