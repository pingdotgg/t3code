import type { OrchestrationV2WorkflowOrigin } from "@t3tools/contracts/orchestrationV2";
import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { Pressable } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";

/** Names the workflow whose run sent a message, where "Sent by T3 Code" sits for server messages. */
export function WorkflowMessageSender(props: {
  readonly run: OrchestrationV2WorkflowOrigin;
  /** False where the run cannot be opened, as in a transcript read from elsewhere. */
  readonly opensRun: boolean;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environmentId, runId, workflow } = props.run;
  const label = (
    <Text
      className="mb-1 pr-1 font-t3-medium text-2xs text-foreground-muted opacity-60"
      numberOfLines={1}
    >
      {gt`Sent by workflow ${{ name: workflow }}`}
    </Text>
  );
  if (!props.opensRun) return label;
  return (
    <Pressable
      accessibilityRole="link"
      hitSlop={6}
      onPress={() => navigation.navigate("WorkflowRun", { environmentId, runId })}
    >
      {label}
    </Pressable>
  );
}
