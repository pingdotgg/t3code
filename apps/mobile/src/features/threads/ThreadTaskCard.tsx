import { useAtomValue } from "@effect/atom-react";
import { subagentThreadTarget } from "@t3tools/client-runtime/state/thread-subagents";
import {
  findLatestTaskList,
  taskProgressLabels,
  taskStepStatus,
  type TaskProgress,
  type TaskRow,
} from "@t3tools/client-runtime/task-progress";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import Animated, { FadeInUp, FadeOut, ReduceMotion } from "react-native-reanimated";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ListSection } from "../../components/ui/ListSection";
import { useLinkedThreadReach } from "../../state/linkedThread";
import { environmentThreadDetails } from "../../state/threads";
import { useOpenLinkedThread, useOpenLinkedThreadRead } from "./useOpenLinkedThread";

const taskEnter = FadeInUp.duration(180)
  .withInitialValues({ transform: [{ translateY: 5 }] })
  .reduceMotion(ReduceMotion.System);
const taskExit = FadeOut.duration(120).reduceMotion(ReduceMotion.System);

function TaskAgent({
  agent,
  environmentId,
}: {
  agent: NonNullable<TaskRow["agent"]>;
  environmentId: EnvironmentId;
}) {
  const open = useOpenLinkedThread();
  const read = useOpenLinkedThreadRead();
  const reach = useLinkedThreadReach(environmentId, [agent.source]);
  const target = subagentThreadTarget(
    agent.source,
    environmentId,
    reach.ownConnection,
    reach.isLinked,
  );
  if (!target) return <Text className="text-2xs text-foreground-muted">{agent.title}</Text>;
  return (
    <Pressable
      accessibilityRole="link"
      onPress={() => (target.linked ? read(target, target.linked, agent.title) : open(target))}
      className="min-h-9 flex-row items-center gap-1"
    >
      <Text className="shrink text-xs text-primary-text" numberOfLines={1}>
        {agent.title}
      </Text>
      <SymbolView name="arrow.up.right" size={11} tintColorClassName="accent-primary-text" />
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
  const [showCompleted, setShowCompleted] = useState(false);
  const [expanded, setExpanded] = useState(details);
  const labels = taskProgressLabels(progress, expanded, m, showCompleted);
  const header = (
    <View className="flex-row items-center">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={[labels.expand, labels.summary, labels.currentPercent]
          .filter(Boolean)
          .join(" · ")}
        accessibilityState={{ expanded }}
        onPress={() => setExpanded(!expanded)}
        className="min-h-10 flex-1 flex-row items-center gap-2 px-3"
      >
        <Text className="font-t3-medium text-xs">{labels.title}</Text>
        <Text numberOfLines={1} className="flex-1 text-xs text-foreground-muted">
          {!expanded && labels.summary}
        </Text>
        {labels.currentPercent && (
          <Text className="text-xs tabular-nums">{labels.currentPercent}</Text>
        )}
        <Text className="font-t3-medium text-xs tabular-nums">{labels.count}</Text>
        <SymbolView
          name={expanded ? "chevron.up" : "chevron.down"}
          size={12}
          tintColorClassName="accent-foreground-muted"
        />
      </Pressable>
    </View>
  );
  const rows = expanded && (
    <View className="gap-2 px-3 pb-3 pt-1">
      {labels.visibleRows.map((row) => {
        const { step } = row;
        return (
          <View key={step.id} className="flex-row items-center gap-2">
            <SymbolView
              name={
                step.status === "completed"
                  ? "checkmark.circle"
                  : step.status === "running"
                    ? "circle.inset.filled"
                    : "circle"
              }
              size={15}
              tintColorClassName={
                step.status === "running" ? "accent-primary-text" : "accent-foreground-muted"
              }
            />
            <View className="flex-1">
              <Text
                accessibilityLabel={[m(taskStepStatus[step.status]), step.text].join(" · ")}
                className={
                  step.status === "running"
                    ? "font-t3-medium text-xs"
                    : "text-xs text-foreground-muted"
                }
              >
                {step.text}
              </Text>
              {row.agent && <TaskAgent agent={row.agent} environmentId={environmentId} />}
            </View>
            {row.percentage && (
              <Text className="text-xs text-foreground-muted tabular-nums">{row.percentage}</Text>
            )}
          </View>
        );
      })}
      {progress.done > 0 && (
        <Pressable
          onPress={() => setShowCompleted(!showCompleted)}
          accessibilityRole="button"
          accessibilityState={{ expanded: showCompleted }}
          className="min-h-10 flex-row items-center gap-1"
        >
          <SymbolView
            name={showCompleted ? "chevron.up" : "chevron.down"}
            size={12}
            tintColorClassName="accent-foreground-muted"
          />
          <Text className="text-xs text-foreground-muted">{labels.completedLabel}</Text>
        </Pressable>
      )}
    </View>
  );
  if (details)
    return (
      <ListSection>
        {header}
        {rows}
      </ListSection>
    );
  return (
    <Animated.View
      entering={taskEnter}
      exiting={taskExit}
      className="mx-3 mb-2 overflow-hidden rounded-xl bg-subtle"
    >
      {header}
      <View
        className="h-0.5 bg-subtle-strong"
        accessibilityRole="progressbar"
        accessibilityLabel={labels.title}
        accessibilityValue={{ min: 0, max: 100, now: labels.percent }}
      >
        <View className="h-full bg-foreground-secondary" style={{ width: labels.percentage }} />
      </View>
      {expanded && (
        <ScrollView nestedScrollEnabled className="max-h-48" keyboardShouldPersistTaps="handled">
          {rows}
        </ScrollView>
      )}
    </Animated.View>
  );
}
