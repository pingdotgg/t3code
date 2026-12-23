import { View } from "nitro-ui-renderer";

import { Icon } from "../../ui/Icon.tsx";
import { type MenuItem, MenuOverlay } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";

export type EllipsisMenuItem = Omit<MenuItem, "group" | "on"> & { readonly on?: boolean };

/**
 * An ellipsis button that opens a native menu: apps/mobile's ControlPill with `pill`,
 * or its bare row-action glyph without.
 */
export function EllipsisMenu(props: {
  readonly accessibilityTitle: string;
  readonly items: ReadonlyArray<EllipsisMenuItem>;
  readonly onSelect: (id: string) => void;
  readonly disabled?: boolean;
  readonly pill?: boolean;
}) {
  const theme = useTheme();
  const disabled = props.disabled === true;
  const pill = props.pill === true;
  return (
    <View
      layout={{
        width: pill ? 36 : 44,
        height: pill ? 36 : 44,
        alignItems: "center",
        justifyContent: "center",
      }}
      style={{
        ...(pill ? { background: theme.secondaryButton, cornerRadius: 18 } : {}),
        opacity: disabled ? 0.5 : 1,
      }}
    >
      <Icon
        name="ellipsis"
        size={pill ? 17 : 18}
        color={pill ? theme.secondaryButtonForeground : theme.secondary}
      />
      {disabled ? null : (
        <MenuOverlay
          items={props.items.map((item) => ({ ...item, group: "", on: item.on === true }))}
          accessibilityTitle={props.accessibilityTitle}
          onSelect={props.onSelect}
        />
      )}
    </View>
  );
}
