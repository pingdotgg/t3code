import { useAtomValue } from "@effect/atom-react";
import {
  buildHistoryLabel,
  buildHistorySubtitle,
  threadBuildHistory,
} from "@t3tools/client-runtime/progress-history";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProgressLaneSnapshot } from "@t3tools/contracts/progress";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";

function ResultRow({
  row,
  expanded,
  onToggle,
}: {
  row: ProgressLaneSnapshot;
  expanded?: boolean;
  onToggle?: () => void;
}) {
  const theme = useTheme();
  const { duration, subtitle } = buildHistorySubtitle(row, useMessages());
  return (
    <GroupedRow
      icon={
        row.state === "completed"
          ? "checkmark.circle"
          : row.state === "error"
            ? "xmark.circle"
            : "clock"
      }
      iconColor={
        row.state === "completed" ? theme.done : row.state === "error" ? theme.danger : theme.muted
      }
      title={row.label}
      detail={duration}
      subtitle={subtitle}
      subtitleLines={0}
      {...(onToggle
        ? {
            accessory: (
              <Icon
                name={expanded ? "chevron.down" : "chevron.right"}
                size={16}
                color={theme.chevron}
              />
            ),
            onPress: onToggle,
          }
        : {})}
    />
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
  const theme = useTheme();
  const [expanded, setExpanded] = useState(false);
  const [openBuild, setOpenBuild] = useState<string | null>(null);
  const result = useAtomValue(
    serverEnvironment.progressTasks({ environmentId, input: { threadId, includeHistory: true } }),
  );
  const tasks = threadBuildHistory(
    AsyncResult.isSuccess(result) ? result.value.tasks : [],
    threadId,
  );
  if (!tasks.length) return null;

  return (
    <GroupedSection separated>
      <GroupedRow
        icon="clock"
        title={m(buildHistoryLabel)}
        detail={String(tasks.length)}
        accessory={
          <Icon
            name={expanded ? "chevron.down" : "chevron.right"}
            size={16}
            color={theme.chevron}
          />
        }
        onPress={() => setExpanded(!expanded)}
      />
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
              <View layout={{ paddingLeft: 20 }}>
                {task.lanes.map((lane) => (
                  <ResultRow key={lane.id} row={lane} />
                ))}
              </View>
            )}
          </View>
        ))}
    </GroupedSection>
  );
}
