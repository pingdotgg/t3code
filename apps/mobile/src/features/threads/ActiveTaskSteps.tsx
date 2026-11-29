import type { deriveThreadActiveSteps } from "@t3tools/client-runtime/state/orchestration-v2-projection";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";

export type ActiveTaskProgress = NonNullable<ReturnType<typeof deriveThreadActiveSteps>>;

export function ActiveTaskSteps({ progress }: { readonly progress: ActiveTaskProgress }) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const { activeStep, currentNumber, total, steps } = progress;
  const position = gt("Step {current}/{total}", { current: currentNumber, total });

  return (
    <View className="mx-3 my-1.5 overflow-hidden rounded-2xl border border-border-subtle bg-card">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt("Step {current} of {total}: {step}", {
          current: currentNumber,
          total,
          step: activeStep?.text ?? "",
        })}
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((value) => !value)}
        className="min-h-11 flex-row items-center gap-2 px-3 py-2 active:opacity-70"
        testID="thread-task-steps"
      >
        <Text className="shrink-0 text-xs font-semibold text-foreground-muted">{position}</Text>
        <Text numberOfLines={1} className="min-w-0 flex-1 text-sm text-foreground">
          {activeStep?.text}
        </Text>
        <SymbolView
          name={expanded ? "chevron.up" : "chevron.down"}
          size={12}
          tintColorClassName="accent-icon-muted"
        />
      </Pressable>
      {expanded ? (
        <ScrollView
          nestedScrollEnabled
          keyboardShouldPersistTaps="handled"
          className="max-h-40 border-t border-border-subtle"
        >
          {steps.map((step) => {
            const status =
              step.status === "completed"
                ? gt("Completed")
                : step.status === "running"
                  ? gt("Running")
                  : gt("Pending");
            const icon =
              step.status === "completed"
                ? "checkmark.circle.fill"
                : step.status === "running"
                  ? "circle.inset.filled"
                  : "circle";
            return (
              <View key={step.id} className="flex-row items-start gap-2 px-3 py-2">
                <SymbolView name={icon} size={14} tintColorClassName="accent-icon-muted" />
                <Text className="min-w-0 flex-1 text-sm text-foreground">{step.text}</Text>
                <Text className="shrink-0 text-xs text-foreground-muted">{status}</Text>
              </View>
            );
          })}
        </ScrollView>
      ) : null}
    </View>
  );
}
