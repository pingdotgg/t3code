import { T, useGT, Var } from "gt-react-native";
import { Pressable } from "react-native";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { ComposerInlineControl } from "../../components/ComposerToolbar";
import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";

import { ConnectionStatusDot } from "../connection/ConnectionStatusDot";

export function DraftEnvironmentControl(props: {
  readonly label: string;
  readonly compact: boolean;
  readonly freshSandboxes: boolean;
  readonly connected: boolean;
  /** False while the opened app connects, which is not worth a mark yet. */
  readonly showsOffline: boolean;
  readonly machineKind: EnvironmentMachineKind;
  readonly disabled: boolean;
  readonly onChooseEnvironment: () => void;
}) {
  const gt = useGT();
  const control = {
    accessibilityLabel: props.showsOffline
      ? gt`Choose environment, ${{ label: props.label }}, Offline`
      : props.connected
        ? gt`Choose environment, ${{ label: props.label }}, Connected`
        : undefined,
    ...(props.freshSandboxes ? { accessibilityHint: gt`Fresh sandbox per model` } : {}),
    disabled: props.disabled,
    onPress: props.onChooseEnvironment,
  };
  const renderIcon = (size: number) =>
    props.freshSandboxes ? (
      <SymbolView name="display.2" size={size + 2} tintColorClassName="accent-icon" />
    ) : (
      <EnvironmentMachineSymbol
        kind={props.machineKind}
        size={size}
        tintColorClassName="accent-icon-muted"
      />
    );
  const status = props.showsOffline ? (
    <ConnectionStatusDot state="error" pulse={false} size={6} />
  ) : null;
  if (props.compact) {
    return (
      <ComposerInlineControl
        {...control}
        chevronDirection="right"
        renderIcon={renderIcon}
        label={props.label}
        maxWidth="100%"
        suffix={status}
      />
    );
  }
  return (
    <Pressable
      {...control}
      accessibilityRole="button"
      className="flex-row items-center gap-1.5 rounded-xl px-3 py-2 active:opacity-65"
    >
      {renderIcon(13)}
      <Text className="shrink text-sm text-foreground-muted" numberOfLines={1}>
        <T>
          on <Var>{props.label}</Var>
        </T>
      </Text>
      <SymbolView name="chevron.right" size={11} tintColorClassName="accent-icon-muted" />
      {status}
    </Pressable>
  );
}
