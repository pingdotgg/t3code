import { useAtomValue } from "@effect/atom-react";
import {
  findLatestTaskList,
  taskProgressLabels,
  taskStepStatus,
  type TaskProgress,
} from "@t3tools/client-runtime/task-progress";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ListSection } from "../../components/ui/ListSection";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { environmentThreadDetails } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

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
  const [expanded, setExpanded] = useState(details);
  const showPercent = useAtomValue(
    mobilePreferencesAtom,
    (result) => AsyncResult.isSuccess(result) && result.value.showTaskPercentage === true,
  );
  const save = useAtomCommand(saveMobilePreferences);
  const labels = taskProgressLabels(progress, expanded, showPercent, m);
  const header = (
    <View className="flex-row items-center">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={[labels.expand, labels.summary].join(" · ")}
        accessibilityState={{ expanded }}
        onPress={() => setExpanded(!expanded)}
        className="min-h-10 flex-1 flex-row items-center gap-2 pl-3"
      >
        <Text className="font-t3-medium text-xs">{labels.title}</Text>
        <Text numberOfLines={1} className="flex-1 text-xs text-foreground-muted">
          {!expanded && labels.summary}
        </Text>
        <Text className="font-t3-medium text-xs tabular-nums">{labels.count}</Text>
        <SymbolView
          name={expanded ? "chevron.up" : "chevron.down"}
          size={12}
          tintColorClassName="accent-foreground-muted"
        />
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={labels.toggle}
        onPress={() => void save({ showTaskPercentage: !showPercent })}
        className="min-h-10 min-w-11 items-center justify-center px-2"
      >
        <Text
          className={
            showPercent ? "font-t3-medium text-xs tabular-nums" : "text-xs text-foreground-muted"
          }
        >
          {showPercent ? labels.percentage : "%"}
        </Text>
      </Pressable>
    </View>
  );
  const rows = expanded && (
    <View className="gap-2 px-3 pb-3 pt-1">
      {progress.steps.map((step) => (
        <View
          key={step.id}
          accessible
          accessibilityLabel={[m(taskStepStatus[step.status]), step.text].join(" · ")}
          className="flex-row items-start gap-2"
        >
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
          <Text
            className={
              step.status === "running"
                ? "flex-1 font-t3-medium text-xs"
                : "flex-1 text-xs text-foreground-muted"
            }
          >
            {step.text}
          </Text>
        </View>
      ))}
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
    <View className="mx-3 mb-2 overflow-hidden rounded-xl bg-subtle">
      {header}
      <View
        className="h-0.5 bg-subtle-strong"
        accessibilityRole="progressbar"
        accessibilityLabel={labels.title}
        accessibilityValue={{ min: 0, max: 100, now: progress.percent }}
      >
        <View className="h-full bg-foreground-secondary" style={{ width: labels.percentage }} />
      </View>
      {expanded && (
        <ScrollView nestedScrollEnabled className="max-h-48" keyboardShouldPersistTaps="handled">
          {rows}
        </ScrollView>
      )}
    </View>
  );
}
