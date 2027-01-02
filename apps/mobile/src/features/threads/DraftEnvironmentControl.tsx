import { T, useGT, Var } from "gt-react-native";
import { Pressable } from "react-native";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";

import { ConnectionStatusDot } from "../connection/ConnectionStatusDot";

export function DraftEnvironmentControl(props: {
  readonly label: string;
  readonly connected: boolean;
  /** False while the opened app connects, which is not worth a mark yet. */
  readonly showsOffline: boolean;
  /** The machine is most likely switched off, which is not an error. */
  readonly expectedOffline: boolean;
  readonly machineKind: EnvironmentMachineKind;
  readonly disabled: boolean;
  /** Shows the machine without offering another. */
  readonly locked: boolean;
  readonly onChooseEnvironment: () => void;
}) {
  const gt = useGT();
  return (
    <Pressable
      accessibilityRole={props.locked ? "text" : "button"}
      accessibilityLabel={
        props.locked
          ? props.showsOffline
            ? gt`${{ label: props.label }}, ${{ status: gt({ context: "connection status" })`Offline` }}`
            : props.connected
              ? gt`${{ label: props.label }}, ${{ status: gt({ context: "connection status" })`Connected` }}`
              : undefined
          : props.showsOffline
            ? gt`Choose environment, ${{ label: props.label }}, Offline`
            : props.connected
              ? gt`Choose environment, ${{ label: props.label }}, Connected`
              : undefined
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
      {props.showsOffline ? (
        <ConnectionStatusDot
          state={props.expectedOffline ? "available" : "error"}
          pulse={false}
          size={6}
        />
      ) : null}
    </Pressable>
  );
}
