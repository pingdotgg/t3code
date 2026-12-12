import { Platform, Pressable } from "react-native";
import type { AppSymbolName } from "../../../components/ui/AppSymbol";
import { Chip } from "../../../components/ui/Chip";
import { Menu } from "../../../components/ui/Menu";
import type { MenuProps } from "../../../components/ui/Menu.types";
import { useAppearancePreferences } from "../../settings/appearance/AppearancePreferencesProvider";

export function ListFilterMenu(props: {
  readonly label: string;
  readonly accessibilityLabel: string;
  readonly active?: boolean;
  readonly icon?: boolean;
  readonly selectionIcon?: AppSymbolName;
  /** Lets the chip shrink inside a header title, truncating a long label. */
  readonly flexible?: boolean;
  readonly actions: MenuProps["actions"];
  readonly onSelect: (id: string) => void;
}) {
  const { themeAppearance } = useAppearancePreferences();
  return (
    <Menu
      style={props.flexible ? { flexShrink: 1, minWidth: 0 } : undefined}
      title={props.accessibilityLabel}
      actions={props.actions}
      onPressAction={({ nativeEvent }) => props.onSelect(nativeEvent.event)}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={props.accessibilityLabel}
        accessibilityState={{ selected: Boolean(props.active) }}
        style={
          props.flexible
            ? { minHeight: Platform.OS === "android" ? 48 : 44, justifyContent: "center" }
            : undefined
        }
        hitSlop={6}
      >
        <Chip
          label={props.label}
          selected={props.active}
          icon={props.icon ? "line.3.horizontal.decrease" : props.selectionIcon}
          trailingIcon={props.icon ? undefined : "chevron.down"}
          flexible={props.flexible}
          glass
          colorScheme={themeAppearance}
        />
      </Pressable>
    </Menu>
  );
}
