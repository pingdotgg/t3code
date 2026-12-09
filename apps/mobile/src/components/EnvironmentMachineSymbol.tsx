import { MACHINE_SYMBOLS } from "@t2code/client-runtime/machine-symbols";
import type { EnvironmentMachineKind } from "@t2code/contracts/environment";
import { msg, useMessages, type Msg } from "gt-react-native";

import { ENVIRONMENT_MACHINE_SYMBOLS } from "./environmentMachineSymbols";
import { SymbolView } from "./ui/AppSymbol";

export const ENVIRONMENT_MACHINE_SYMBOLS: typeof MACHINE_SYMBOLS &
  Record<EnvironmentMachineKind, AppSymbolName> = MACHINE_SYMBOLS;

const ENVIRONMENT_MACHINE_KIND_LABELS: Record<EnvironmentMachineKind, string | Msg> = {
  server: msg({ context: "machine type" })`Server`,
  cloud: msg("Cloud VM"),
  linux: msg("Linux/WSL"),
  desktop: msg({ context: "machine type" })`Desktop`,
  laptop: msg("Laptop"),
  "mac-mini": msg("Mini PC"),
  "mac-studio": msg("Workstation"),
};

export function EnvironmentMachineSymbol(props: {
  readonly kind: EnvironmentMachineKind;
  readonly size: number;
  readonly tintColorClassName: string;
}) {
  const m = useMessages();
  return (
    <SymbolView
      accessibilityLabel={m(ENVIRONMENT_MACHINE_KIND_LABELS[props.kind])}
      name={ENVIRONMENT_MACHINE_SYMBOLS[props.kind]}
      size={props.size}
      tintColorClassName={props.tintColorClassName}
      type="monochrome"
    />
  );
}
