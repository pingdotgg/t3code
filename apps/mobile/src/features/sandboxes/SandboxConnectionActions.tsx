import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { Button } from "../../components/ui/Button";
import { cn } from "../../lib/cn";
import { threadSandboxAtom, wakeThreadSandbox } from "./threadSandboxMenu";

export function SandboxConnectionActions(props: {
  readonly environmentId: EnvironmentId | null;
  readonly className?: string;
  readonly prominent?: boolean;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environmentId } = props;
  const sandbox = useAtomValue(threadSandboxAtom(environmentId));
  if (!environmentId || !sandbox?.disconnected) return null;

  return (
    <View
      className={cn(
        props.prominent ? "gap-2" : "flex-row flex-wrap items-center justify-center gap-1",
        props.className,
      )}
    >
      {sandbox.canWake || sandbox.waking ? (
        <Button
          size={props.prominent ? "default" : "compact"}
          fullWidth={!!props.prominent}
          tone={props.prominent ? "primary" : "secondary"}
          label={sandbox.waking ? gt`Waking…` : gt`Wake sandbox`}
          accessibilityHint={gt`Reconnect this device`}
          loading={sandbox.waking}
          onPress={() => void wakeThreadSandbox(environmentId)}
        />
      ) : null}
      <Button
        size={props.prominent ? "default" : "compact"}
        fullWidth={!!props.prominent}
        tone={props.prominent ? "secondary" : "text"}
        label={gt`Manage sandbox`}
        onPress={() => {
          if (sandbox.canShowDetails)
            navigation.navigate("SettingsSandboxDetail", { name: sandbox.name });
          else navigation.navigate("SettingsSandboxes");
        }}
      />
    </View>
  );
}
