import { useGT, plural, part } from "gt-react-native";
import {
  MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
} from "@t3tools/contracts/settings";
import type { ComponentProps } from "react";
import { NumberField } from "../../../components/ui/NumberField";

export type AutoSettleDaysFieldProps = Pick<
  ComponentProps<typeof NumberField>,
  "value" | "onValueChange" | "disabled"
> & {
  readonly min?: number;
  readonly max?: number;
  readonly label?: string;
};

export function AutoSettleDaysField(props: AutoSettleDaysFieldProps) {
  const gt = useGT();
  const { min, max, label, ...fieldProps } = props;
  return (
    <NumberField
      {...fieldProps}
      min={min ?? MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS}
      max={max ?? MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS}
      label={label ?? gt`Days before auto-settle`}
      formatValue={(value) =>
        gt`${plural(
          { count: value },
          {
            one: part`${{ count: value }} day`,
            other: part`${{ count: value }} days`,
          },
        )}`
      }
    />
  );
}
