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
import {
  AnimationCurve,
  ScrollView,
  ScrollViewContent,
  Text,
  View,
  type ViewRef,
} from "nitro-ui-renderer";
import { useLayoutEffect, useRef, useState } from "react";
import { reducesMotion } from "../../ui/uikit.ts";

import { useMessages } from "../../i18n/messages.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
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
  if (details) {
    return (
      progress && (
        <Checklist
          key={threadRef.threadId}
          environmentId={threadRef.environmentId}
          progress={progress}
          details
        />
      )
    );
  }
  return (
    <TaskBar
      key={threadRef.threadId}
      environmentId={threadRef.environmentId}
      progress={progress?.active ? progress : null}
    />
  );
}

function TaskBar({
  progress,
  environmentId,
}: {
  progress: TaskProgress | null;
  environmentId: EnvironmentId;
}) {
  const ref = useRef<ViewRef | null>(null);
  const [retained, setRetained] = useState(progress);
  if (progress && retained !== progress) setRetained(progress);
  const visible = !!progress;
  const still = !!(progress ?? retained) && reducesMotion();
  const value = progress ?? (still ? null : retained);
  const mounted = !!value;
  if (!visible && still) setRetained(null);
  useLayoutEffect(() => {
    const view = ref.current;
    if (!mounted || !view) return;
    if (still) {
      view.opacity = 1;
      view.setTranslation(0, 0, 0);
      return;
    }
    if (visible) {
      view.opacity = 0;
      view.setTranslation(0, 5, 0);
    }
    const animator = view.animate(visible ? 0.18 : 0.12, AnimationCurve.EaseOut, () => {
      view.opacity = visible ? 1 : 0;
      view.setTranslation(0, visible ? 0 : -5, 0);
    });
    animator.startAnimation();
    const timer = visible ? undefined : setTimeout(() => setRetained(null), 120);
    return () => {
      clearTimeout(timer);
      animator.stopAnimation(true);
    };
  }, [mounted, visible, still]);
  return (
    value && (
      <View ref={ref}>
        <Checklist environmentId={environmentId} progress={value} details={false} />
      </View>
    )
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
  const labels = taskProgressLabels(progress, expanded, m, showCompleted);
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
          paddingHorizontal: 12,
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
            <Text fontSize={11} color={theme.muted}>
              {row.percentage ?? m(taskStepStatus[step.status])}
            </Text>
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
