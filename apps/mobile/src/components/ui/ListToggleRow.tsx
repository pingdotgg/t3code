import { ListRowLayout, type ListRowContentProps } from "./ListRowLayout";
import { ThemedSwitch } from "./ThemedSwitch";

export function ListToggleRow(
  props: Omit<ListRowContentProps, "detail"> & {
    readonly value: boolean;
    readonly onValueChange: (value: boolean) => void;
  },
) {
  return (
    <ListRowLayout
      icon={props.icon}
      label={props.label}
      description={props.description}
      disabled={props.disabled}
      accessory={
        <ThemedSwitch
          accessibilityLabel={props.label}
          accessibilityHint={props.description}
          disabled={props.disabled}
          style={{ alignSelf: "center" }}
          onValueChange={props.onValueChange}
          value={props.value}
        />
      }
    />
  );
}
