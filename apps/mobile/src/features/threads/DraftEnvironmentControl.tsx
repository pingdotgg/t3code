import { T, useGT, Var } from "gt-react-native";
import { Pressable } from "react-native";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";

import { ConnectionStatusDot } from "../connection/ConnectionStatusDot";

export function DraftEnvironmentControl(props: {
  readonly label: string;
  readonly connectionState: EnvironmentConnectionPhase;
  readonly machineKind: EnvironmentMachineKind;
  readonly disabled: boolean;
  /** Shows the machine without offering another. */
  readonly locked: boolean;
  readonly onChooseEnvironment: () => void;
}) {
  const gt = useGT();
  const disconnected = props.connectionState !== "connected";
  return (
    <Pressable
      accessibilityRole={props.locked ? "text" : "button"}
      accessibilityLabel={
        props.locked
          ? gt`${{ label: props.label }}, ${{ status: disconnected ? gt({ context: "connection status" })`Offline` : gt({ context: "connection status" })`Connected` }}`
          : disconnected
            ? gt`Choose environment, ${{ label: props.label }}, Offline`
            : gt`Choose environment, ${{ label: props.label }}, Connected`
      }
      disabled={props.disabled || props.locked}
      onPress={props.onChooseEnvironment}
      className="flex-row items-center gap-1.5 rounded-xl px-3 py-2 active:opacity-65"
    >
      <EnvironmentMachineSymbol
        kind={props.machineKind}
        size={13}
        tintColorClassName="accent-icon-muted"
      />
      <Text className="shrink text-sm text-foreground-muted" numberOfLines={1}>
        <T>
          on <Var>{props.label}</Var>
        </T>
      </Text>
      {props.locked ? null : (
        <SymbolView name="chevron.right" size={11} tintColorClassName="accent-icon-muted" />
      )}
      {disconnected ? <ConnectionStatusDot state="error" pulse={false} size={6} /> : null}
    </Pressable>
  );
}
