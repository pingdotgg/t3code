import type { NavigationFilter } from "app-t3uikit";
import type { ReactNode } from "react";
import { ScrollView, ScrollViewContent, Text, View } from "react-nitro-renderer";

import { Icon } from "./Icon.tsx";
import { MenuOverlay } from "./MenuButton.tsx";
import type { FilterGroup } from "./NavigationBar.tsx";
import { Pressable } from "./Pressable.tsx";
import { useTheme } from "./theme.ts";

/**
 * apps/mobile's ListFilterMenu: a pill with its label and a chevron (or a leading filter icon),
 * filled with the primary color while `active`, opening a native menu of `items`.
 */
export function FilterMenuChip(props: {
  readonly label: string;
  readonly accessibilityTitle: string;
  readonly items: ReadonlyArray<NavigationFilter>;
  readonly onSelect: (id: string) => void;
  readonly active?: boolean;
  readonly icon?: boolean;
}) {
  const theme = useTheme();
  const active = props.active === true;
  const tint = active ? theme.primaryForeground : theme.secondary;
  const { onSelect } = props;
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        height: 34,
        paddingLeft: props.icon === true ? 12 : 14,
        paddingRight: props.icon === true ? 14 : 12,
      }}
      style={{ background: active ? theme.primary : theme.groupedCard, cornerRadius: 17 }}
    >
      {props.icon === true ? (
        <Icon name="line.3.horizontal.decrease" size={13} color={tint} />
      ) : null}
      <Text
        fontSize={15}
        color={active ? theme.primaryForeground : theme.foreground}
        numberOfLines={1}
      >
        {props.label}
      </Text>
      {props.icon === true ? null : <Icon name="chevron.down" size={11} color={tint} />}
      <MenuOverlay
        items={props.items}
        accessibilityTitle={props.accessibilityTitle}
        onSelect={onSelect}
      />
    </View>
  );
}

/** A filter chip, like apps/mobile's list chips: its selection and a chevron, opening a native menu. */
function MenuChip(props: { readonly group: FilterGroup }) {
  const { group } = props;
  const label = group.items.find((item) => item.on)?.title ?? group.items[0]?.title ?? "";
  return (
    <FilterMenuChip
      label={label}
      accessibilityTitle={`${group.items[0]?.group ?? ""}: ${label}`}
      items={group.items}
      onSelect={(id) => {
        group.select(id);
      }}
    />
  );
}

/** A chip that opens a screen of its own (a searchable picker) instead of a menu. */
export interface ChipButton {
  readonly id: string;
  readonly label: string;
  readonly onPress: () => void;
  /** Filled like an active FilterMenuChip. */
  readonly active?: boolean;
}

export function ButtonChip(props: { readonly chip: ChipButton }) {
  const theme = useTheme();
  const active = props.chip.active === true;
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
      style={{ background: active ? theme.primary : theme.groupedCard, cornerRadius: 17 }}
    >
      <Text
        fontSize={15}
        color={active ? theme.primaryForeground : theme.foreground}
        numberOfLines={1}
      >
        {props.chip.label}
      </Text>
      <Icon
        name="chevron.down"
        size={11}
        color={active ? theme.primaryForeground : theme.secondary}
      />
    </Pressable>
  );
}

/** A sideways-scrolling row of chips, inset from the screen edges. */
export function ChipRow(props: { readonly children: ReactNode; readonly inset?: number }) {
  const inset = props.inset ?? 16;
  return (
    <ScrollView
      layout={{ flex: undefined, flexDirection: "row", height: 34, marginTop: 2, marginBottom: 8 }}
    >
      <ScrollViewContent
        layout={{ flexDirection: "row", gap: 8, paddingLeft: inset, paddingRight: inset }}
      >
        {props.children}
      </ScrollViewContent>
    </ScrollView>
  );
}

/** A row of filter chips, one per exclusive group or picker button. */
export function MenuChips(props: {
  readonly groups: ReadonlyArray<FilterGroup | ChipButton>;
  /** False inside lists that already pad their rows. */
  readonly inset?: boolean;
}) {
  return (
    <ChipRow inset={props.inset === false ? 0 : 16}>
      {props.groups.map((group) =>
        "onPress" in group ? (
          <ButtonChip key={group.id} chip={group} />
        ) : (
          <MenuChip key={group.items[0]?.group ?? ""} group={group} />
        ),
      )}
    </ChipRow>
  );
}
