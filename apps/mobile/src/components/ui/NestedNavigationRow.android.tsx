import { NavigationRow } from "./NavigationRow";
import type { NestedNavigationRowProps } from "./NestedNavigationRow.types";
export type { NestedNavigationRowProps } from "./NestedNavigationRow.types";

/** A row listed under an expanded parent row, indented past the parent's icon. */
export function NestedNavigationRow(props: NestedNavigationRowProps) {
  return (
    <NavigationRow
      className="bg-grouped-card pl-14"
      title={props.title}
      subtitle={props.subtitle}
      subtitleNumberOfLines={1}
      subtitleEllipsizeMode="middle"
      disabled={props.disabled}
      onPress={props.onPress}
      leading={props.leading}
    />
  );
}
