import { MAX_MAX_RUNNING_TURNS, MIN_MAX_RUNNING_TURNS } from "@t3tools/contracts";
import { part, plural, useGT } from "gt-react-native";
import type { ComponentProps } from "react";
import { NumberField } from "../../../components/ui/NumberField";

export type HostCapacityTurnsFieldProps = Pick<
  ComponentProps<typeof NumberField>,
  "value" | "onValueChange" | "disabled"
>;

export function HostCapacityTurnsField(props: HostCapacityTurnsFieldProps) {
  const gt = useGT();
  return (
    <NumberField
      {...props}
      min={MIN_MAX_RUNNING_TURNS}
      max={MAX_MAX_RUNNING_TURNS}
      label={gt`Maximum running turns`}
      formatValue={(value) =>
        gt`${plural({ count: value }, { one: part`${{ count: value }} turn`, other: part`${{ count: value }} turns` })}`
      }
    />
  );
}
