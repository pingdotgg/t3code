import type { OrchestrationV2WorkflowOrigin } from "@t3tools/contracts/orchestrationV2";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

/** Names the workflow whose run sent a message, where "Sent by T3 Code" sits for server messages. */
export function WorkflowMessageSender(props: {
  readonly run: OrchestrationV2WorkflowOrigin;
  /** False where the run cannot be opened, as in a transcript read from elsewhere. */
  readonly opensRun: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { environmentId, runId, workflow } = props.run;
  const label = (
    <Text
      fontSize={11}
      fontWeight="medium"
      color={theme.muted}
      numberOfLines={1}
      iosRenderer="label"
      layout={{ marginRight: 4 }}
    >
      {m(msg`Sent by workflow ${{ name: workflow }}`)}
    </Text>
  );
  if (!props.opensRun) return label;
  return (
    <Pressable
      onPress={() => navigation.push("WorkflowRun", { environmentId, runId, title: workflow })}
    >
      {label}
    </Pressable>
  );
}
