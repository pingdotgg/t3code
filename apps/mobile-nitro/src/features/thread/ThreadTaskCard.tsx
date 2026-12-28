import { useAtomValue } from "@effect/atom-react";
import {
  findLatestTaskList,
  taskProgressLabels,
  taskStepStatus,
  type TaskProgress,
} from "@t3tools/client-runtime/task-progress";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { preferencesAtom, savePreferences } from "../../state/preferences.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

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
  return <Checklist key={threadRef.threadId} progress={progress} details={details} />;
}

function Checklist({ progress, details }: { progress: TaskProgress; details: boolean }) {
  const m = useMessages();
  const theme = useTheme();
  const [expanded, setExpanded] = useState(details);
  const showPercent = useAtomValue(
    preferencesAtom,
    (preferences) => preferences.showTaskPercentage,
  );
  const labels = taskProgressLabels(progress, expanded, showPercent, m);
  const header = (
    <View layout={{ flexDirection: "row", alignItems: "center" }}>
      <Pressable
        accessibilityTitle={[labels.expand, labels.summary].join(" · ")}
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
        <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
          {labels.count}
        </Text>
        <Icon name={expanded ? "chevron.up" : "chevron.down"} size={12} color={theme.muted} />
      </Pressable>
      <Pressable
        accessibilityTitle={labels.toggle}
        onPress={() => void savePreferences({ showTaskPercentage: !showPercent })}
        layout={{
          minHeight: 40,
          minWidth: 44,
          alignItems: "center",
          justifyContent: "center",
          paddingHorizontal: 8,
        }}
      >
        <Text
          fontSize={12}
          fontWeight="medium"
          color={showPercent ? theme.foreground : theme.muted}
        >
          {showPercent ? labels.percentage : "%"}
        </Text>
      </Pressable>
    </View>
  );
  const rows = expanded && (
    <View layout={{ gap: 8, paddingHorizontal: 12, paddingBottom: 12, paddingTop: 4 }}>
      {progress.steps.map((step) => (
        <View key={step.id} layout={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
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
          <Text
            layout={{ flex: 1 }}
            fontSize={12}
            color={step.status === "running" ? theme.foreground : theme.muted}
          >
            {step.text}
          </Text>
          <Text fontSize={11} color={theme.muted}>
            {m(taskStepStatus[step.status])}
          </Text>
        </View>
      ))}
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
