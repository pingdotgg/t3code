import { useAtomValue } from "@effect/atom-react";
import { subagentThreadTarget } from "@t3tools/client-runtime/state/thread-subagents";
import {
  findLatestTaskList,
  parseTaskPercentage,
  setTaskPercentage,
  taskPercentageHint,
  taskProgressLabels,
  taskStepStatus,
  type TaskProgress,
  type TaskRow,
} from "@t3tools/client-runtime/task-progress";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { preferencesAtom, readPreferences, savePreferences } from "../../state/preferences.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, prompt } from "../../ui/uikit.ts";
import { useLinkedThreadReach } from "./ThreadAgentsScreen.tsx";
import { useOpenAgentThread } from "./threadInspectorContext.ts";

function TaskAgent({
  agent,
  environmentId,
}: {
  agent: NonNullable<TaskRow["agent"]>;
  environmentId: EnvironmentId;
}) {
  const theme = useTheme();
  const open = useOpenAgentThread();
  const reach = useLinkedThreadReach(environmentId, [agent.source]);
  const target = subagentThreadTarget(
    agent.source,
    environmentId,
    reach.ownConnection,
    reach.isLinked,
  );
  if (!target)
    return (
      <Text fontSize={11} color={theme.muted}>
        {agent.title}
      </Text>
    );
  return (
    <Pressable
      onPress={() => open(target, agent.title)}
      layout={{ flexDirection: "row", alignItems: "center", minHeight: 36, gap: 4 }}
    >
      <Text layout={{ flexShrink: 1 }} numberOfLines={1} fontSize={12} color={theme.primaryText}>
        {agent.title}
      </Text>
      <Icon name="arrow.up.right" size={11} color={theme.primaryText} />
    </Pressable>
  );
}

export function ThreadTaskCard({
  threadRef,
  details = false,
}: {
  threadRef: ScopedThreadRef;
  details?: boolean;
}) {
  const progress = useAtomValue(
    environmentThreadDetails.structureValueAtom(threadRef, findLatestTaskList),
  );
  if (!progress || (!details && !progress.active)) return null;
  return (
    <Checklist
      key={threadRef.threadId}
      environmentId={threadRef.environmentId}
      progress={progress}
      details={details}
    />
  );
}

function Checklist({
  progress,
  details,
  environmentId,
}: {
  progress: TaskProgress;
  details: boolean;
  environmentId: EnvironmentId;
}) {
  const m = useMessages();
  const theme = useTheme();
  const [showCompleted, setShowCompleted] = useState(false);
  const [expanded, setExpanded] = useState(details);
  const showPercent = useAtomValue(
    preferencesAtom,
    (preferences) => preferences.showTaskPercentage,
  );
  const overrides = useAtomValue(
    preferencesAtom,
    (preferences) => preferences.taskPercentageOverrides,
  );
  const labels = taskProgressLabels(
    progress,
    expanded,
    showPercent,
    m,
    environmentId,
    overrides,
    showCompleted,
  );
  const edit = async (row: TaskRow) => {
    const input = await prompt({
      title: row.step.text,
      message: m(taskPercentageHint),
      initialValue: String(row.value ?? ""),
      confirmText: m(msg("Save")),
    });
    if (input === undefined) return;
    const value = parseTaskPercentage(input);
    if (value === undefined) {
      alert(row.step.text, m(taskPercentageHint));
      return;
    }
    await savePreferences({
      taskPercentageOverrides: setTaskPercentage(
        readPreferences().taskPercentageOverrides,
        row.key,
        value,
      ),
    }).catch(() => alert(m(msg("Could not save task")), row.step.text));
  };
  const header = (
    <View layout={{ flexDirection: "row", alignItems: "center" }}>
      <Pressable
        accessibilityTitle={[labels.expand, labels.summary, labels.currentPercent]
          .filter(Boolean)
          .join(" · ")}
        onPress={() => setExpanded(!expanded)}
        layout={{
          flex: 1,
          minHeight: 40,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingLeft: 12,
        }}
      >
        <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
          {labels.title}
        </Text>
        <Text numberOfLines={1} layout={{ flex: 1 }} fontSize={12} color={theme.muted}>
          {expanded ? "" : labels.summary}
        </Text>
        {labels.currentPercent && (
          <Text fontSize={12} color={theme.foreground}>
            {labels.currentPercent}
          </Text>
        )}
        <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
          {labels.count}
        </Text>
        <Icon name={expanded ? "chevron.up" : "chevron.down"} size={12} color={theme.muted} />
      </Pressable>
      <Pressable
        accessibilityTitle={labels.toggle}
        onPress={() => {
          if (!showPercent) setExpanded(true);
          void savePreferences({ showTaskPercentage: !showPercent });
        }}
        layout={{
          minHeight: 40,
          minWidth: 44,
          alignItems: "center",
          justifyContent: "center",
          paddingHorizontal: 8,
        }}
      >
        <View
          layout={{ paddingHorizontal: 7, paddingVertical: 4 }}
          style={{ cornerRadius: 6, background: showPercent ? theme.subtleStrong : "transparent" }}
        >
          <Text
            fontSize={12}
            fontWeight="medium"
            color={showPercent ? theme.foreground : theme.muted}
          >
            %
          </Text>
        </View>
      </Pressable>
    </View>
  );
  const rows = expanded && (
    <View layout={{ gap: 8, paddingHorizontal: 12, paddingBottom: 12, paddingTop: 4 }}>
      {labels.visibleRows.map((row) => {
        const { step } = row;
        return (
          <View key={step.id} layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Icon
              name={
                step.status === "completed"
                  ? "checkmark.circle"
                  : step.status === "running"
                    ? "smallcircle.filled.circle"
                    : "circle"
              }
              size={15}
              color={
                step.status === "running"
                  ? theme.primaryText
                  : step.status === "completed"
                    ? theme.done
                    : theme.muted
              }
            />
            <View layout={{ flex: 1 }}>
              <Text
                fontSize={12}
                color={step.status === "running" ? theme.foreground : theme.muted}
              >
                {step.text}
              </Text>
              {row.agent && <TaskAgent agent={row.agent} environmentId={environmentId} />}
            </View>
            {showPercent && step.status !== "completed" ? (
              <Pressable
                onPress={() => void edit(row)}
                accessibilityTitle={[step.text, row.percentage, m(taskPercentageHint)].join(" · ")}
                layout={{
                  minWidth: 48,
                  minHeight: 40,
                  justifyContent: "center",
                  alignItems: "center",
                }}
              >
                <View
                  layout={{ minWidth: 44, paddingVertical: 5, alignItems: "center" }}
                  style={{ background: theme.subtleStrong, cornerRadius: 8 }}
                >
                  <Text
                    fontSize={12}
                    fontWeight="medium"
                    color={row.manual === undefined ? theme.foreground : theme.primaryText}
                  >
                    {row.percentage}
                  </Text>
                </View>
              </Pressable>
            ) : (
              <Text fontSize={11} color={theme.muted}>
                {showPercent ? row.percentage : m(taskStepStatus[step.status])}
              </Text>
            )}
          </View>
        );
      })}
      {progress.done > 0 && (
        <Pressable
          onPress={() => setShowCompleted(!showCompleted)}
          accessibilityTitle={labels.completedLabel}
          layout={{ flexDirection: "row", gap: 6, alignItems: "center", minHeight: 40 }}
        >
          <Icon
            name={showCompleted ? "chevron.up" : "chevron.down"}
            size={12}
            color={theme.muted}
          />
          <Text fontSize={12} color={theme.muted}>
            {labels.completedLabel}
          </Text>
        </Pressable>
      )}
    </View>
  );
  if (details)
    return (
      <GroupedSection>
        {header}
        {rows}
      </GroupedSection>
    );
  return (
    <View layout={{ overflow: "hidden" }} style={{ background: theme.subtle, cornerRadius: 12 }}>
      {header}
      <View layout={{ height: 2 }} style={{ background: theme.subtleStrong }}>
        <View
          layout={{ height: 2, width: labels.percentage }}
          style={{ background: theme.secondary }}
        />
      </View>
      {expanded && (
        <ScrollView
          contentInsetAdjustmentBehavior="never"
          layout={{ flex: undefined, maxHeight: 192 }}
        >
          <ScrollViewContent>{rows}</ScrollViewContent>
        </ScrollView>
      )}
    </View>
  );
}
