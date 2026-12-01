import type { OrchestrationV2TaskProgress } from "@t3tools/contracts";
import { View } from "react-native";

/** How far the agent is through its task list. The row's accessibility label states the count. */
export function TaskProgressBar(props: { readonly progress: OrchestrationV2TaskProgress }) {
  const { completed, total } = props.progress;
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="h-0.5 overflow-hidden rounded-full bg-foreground/10"
    >
      <View
        className="h-full rounded-full bg-primary"
        style={{ width: `${Math.min(100, (completed / total) * 100)}%` }}
      />
    </View>
  );
}
