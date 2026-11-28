import { MenuButton, type NavigationFilter } from "app-t3uikit";
import {
  registerView,
  type SharedViewProps,
  Text,
  View,
  viewPropsSetters,
} from "react-nitro-renderer";

import { Icon } from "./Icon.tsx";
import type { FilterGroup } from "./NavigationBar.tsx";
import { useTheme } from "./theme.ts";

interface NativeProps extends SharedViewProps {
  items?: NavigationFilter[];
  accessibilityTitle?: string;
}

declare module "react-nitro-renderer" {
  interface ViewDefinitionMap {
    MenuButton: { view: MenuButton; props: NativeProps };
  }
}

const NativeMenuButton = registerView("MenuButton", () => new MenuButton(), {
  ...viewPropsSetters,
  items: (view, value) => {
    view.items = value ?? [];
  },
  accessibilityTitle: (view, value) => {
    view.accessibilityTitle = value ?? "";
  },
});

/** A filter chip, like apps/mobile's list chips: its selection and a chevron, opening a native menu. */
function MenuChip(props: { readonly group: FilterGroup }) {
  const theme = useTheme();
  const { group } = props;
  const label = group.items.find((item) => item.on)?.title ?? group.items[0]?.title ?? "";
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        height: 34,
        paddingLeft: 14,
        paddingRight: 12,
      }}
      style={{ background: theme.groupedCard, cornerRadius: 17 }}
    >
      <Text fontSize={15} color={theme.foreground} numberOfLines={1}>
        {label}
      </Text>
      <Icon name="chevron.down" size={11} color={theme.secondary} />
      <NativeMenuButton
        items={[...group.items]}
        accessibilityTitle={`${group.items[0]?.group ?? ""}: ${label}`}
        layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
        ref={(view) => {
          if (view === null) return;
          view.setOnSelect(group.select);
          return () => view.setOnSelect(undefined);
        }}
      />
    </View>
  );
}

/** A row of filter chips, one per exclusive group. */
export function MenuChips(props: {
  readonly groups: ReadonlyArray<FilterGroup>;
  /** False inside lists that already pad their rows. */
  readonly inset?: boolean;
}) {
  const inset = props.inset === false ? 0 : 16;
  return (
    <View
      layout={{
        flexDirection: "row",
        flexWrap: "wrap",
        gap: 8,
        paddingLeft: inset,
        paddingRight: inset,
        paddingTop: 4,
        paddingBottom: 8,
      }}
    >
      {props.groups.map((group) => (
        <MenuChip key={group.items[0]?.group ?? ""} group={group} />
      ))}
    </View>
  );
}
