import { Text, View } from "react-nitro-renderer";

import { Icon } from "./Icon.tsx";
import { MenuOverlay } from "./MenuButton.tsx";
import type { FilterGroup } from "./NavigationBar.tsx";
import { Pressable } from "./Pressable.tsx";
import { useTheme } from "./theme.ts";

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
      <MenuOverlay
        items={group.items}
        onSelect={group.select}
        accessibilityTitle={`${group.items[0]?.group ?? ""}: ${label}`}
      />
    </View>
  );
}

/**
 * A native menu over its parent's frame: a tap opens `items` (sections by `group`, checkmarks by
 * `on`). Render it as the last child of the view that opens the menu.
 */
export function MenuOverlay(props: {
  readonly items: ReadonlyArray<NavigationFilter>;
  readonly accessibilityTitle: string;
  readonly onSelect: (id: string) => void;
}) {
  return (
    <NativeMenuButton
      items={[...props.items]}
      accessibilityTitle={props.accessibilityTitle}
      layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
      ref={(view) => {
        if (view === null) return;
        view.setOnSelect(props.onSelect);
        return () => view.setOnSelect(undefined);
      }}
    />
  );
}

/** A chip that opens a screen of its own (a searchable picker) instead of a menu. */
export interface ChipButton {
  readonly id: string;
  readonly label: string;
  readonly onPress: () => void;
}

function ButtonChip(props: { readonly chip: ChipButton }) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={props.chip.onPress}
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
        {props.chip.label}
      </Text>
      <Icon name="chevron.down" size={11} color={theme.secondary} />
    </Pressable>
  );
}

/** A row of filter chips, one per exclusive group or picker button. */
export function MenuChips(props: {
  readonly groups: ReadonlyArray<FilterGroup | ChipButton>;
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
      {props.groups.map((group) =>
        "onPress" in group ? (
          <ButtonChip key={group.id} chip={group} />
        ) : (
          <MenuChip key={group.items[0]?.group ?? ""} group={group} />
        ),
      )}
    </View>
  );
}
