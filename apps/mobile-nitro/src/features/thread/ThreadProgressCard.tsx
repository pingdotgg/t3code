import { useAtomValue } from "@effect/atom-react";
import { progressOverview, progressRow } from "@t3tools/client-runtime/progress-reporter";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProgressLaneSnapshot, ProgressTaskSnapshot } from "@t3tools/contracts/progress";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

function ProgressRow({ row, onDismiss }: { row: ProgressLaneSnapshot; onDismiss?: () => void }) {
  const theme = useTheme();
  const m = useMessages();
  const display = progressRow(row, m);
  return (
    <View layout={{ gap: 5 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <View layout={{ flex: 1 }}>
          <Text fontSize={13} fontWeight="medium" color={theme.foreground} numberOfLines={1}>
            {row.label}
          </Text>
        </View>
        <Text fontSize={12} color={theme.foreground}>
          {display.status} {display.percent}
        </Text>
        {onDismiss && (
          <Pressable
            accessibilityTitle={m(msg("Dismiss progress"))}
            onPress={onDismiss}
            layout={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}
          >
            <Icon name="xmark" size={12} color={theme.muted} />
          </Pressable>
        )}
      </View>
      <View
        layout={{ height: 5, width: "100%", overflow: "hidden" }}
        style={{ background: theme.borderSubtle, cornerRadius: 5 }}
      >
        <View
          layout={{ height: 5, width: display.width }}
          style={{
            background:
              row.state === "error"
                ? theme.danger
                : row.state === "completed"
                  ? theme.done
                  : theme.primary,
          }}
        />
      </View>
      {row.detail || display.rate ? (
        <View layout={{ flexDirection: "row", gap: 8 }}>
          <View layout={{ flex: 1 }}>
            <Text numberOfLines={1} fontSize={12} color={theme.muted}>
              {row.detail ?? ""}
            </Text>
          </View>
          <Text fontSize={12} color={theme.muted}>
            {display.rate}
          </Text>
        </View>
      ) : null}
      {display.resources.length > 0 && (
        <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
          {display.resources.map((label) => (
            <View
              key={label}
              layout={{ paddingHorizontal: 6, paddingVertical: 2 }}
              style={{ background: theme.screen, cornerRadius: 5 }}
            >
              <Text fontSize={12} color={theme.muted}>
                {label}
              </Text>
            </View>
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
    <View layout={{ gap: 8, paddingVertical: 8 }}>
      <ProgressRow row={task} {...(onDismiss ? { onDismiss } : {})} />
      {expanded &&
        task.lanes.map((lane) => (
          <View key={lane.id} layout={{ paddingLeft: 12 }}>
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
              void runAtomCommand(appAtomRegistry, serverEnvironment.dismissProgressTask, {
                environmentId,
                input: { id: task.id },
              });
            },
          }
        : {})}
    />
  ));
  return (
    <View
      layout={{ paddingHorizontal: 12, paddingVertical: 6, gap: 4 }}
      style={{ cornerRadius: 12, background: theme.subtle }}
    >
      {!threadId && (
        <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
          {m(msg("Active Builds & Lanes"))}
        </Text>
      )}
      {view.showToggle && (
        <Pressable
          onPress={() => setExpanded(!expanded)}
          layout={{ minHeight: 44, justifyContent: "center" }}
        >
          <Text fontSize={12} color={theme.foreground}>
            {expanded ? "▾ " : "▸ "}
            {view.title}
          </Text>
        </Pressable>
      )}
      {threadId
        ? (expanded || !view.multiple) && (
            <ScrollView
              contentInsetAdjustmentBehavior="never"
              layout={{ flex: undefined, maxHeight: 224 }}
            >
              <ScrollViewContent>{cards}</ScrollViewContent>
            </ScrollView>
          )
        : expanded && cards}
    </View>
  );
}
