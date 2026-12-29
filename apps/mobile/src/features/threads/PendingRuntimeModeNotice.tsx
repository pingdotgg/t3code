import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { useGT, useMessages } from "gt-react-native";
import { View } from "react-native";

import { Notice } from "../../components/ui/Notice";
import { RUNTIME_MODE_CHOICES } from "./thread-settings-options";

export function PendingRuntimeModeNotice(props: { readonly mode: RuntimeMode }) {
  const gt = useGT();
  const messages = useMessages();
  const label = RUNTIME_MODE_CHOICES.find((choice) => choice.mode === props.mode)?.label;
  return (
    <View className="px-4 pb-3">
      <Notice
        title={messages(label) ?? props.mode}
        message={gt`Applies when the current work ends`}
        icon="clock"
        floating
      />
    </View>
  );
}
