import type { NavigationFilter } from "app-t3uikit";
import {
  Children,
  cloneElement,
  createContext,
  Fragment,
  isValidElement,
  type ReactNode,
  useContext,
  useEffect,
  useState,
} from "react";
import { createListDataSource, List, type ListRenderers, Text, View } from "nitro-ui-renderer";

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

/** A chip that opens a screen of its own (a searchable picker) or toggles an action. */
export interface ChipButton {
  readonly id: string;
  readonly label: string;
  readonly onPress: () => void;
  /** Filled like an active FilterMenuChip. */
  readonly active?: boolean;
  /** Optional leading SF Symbol; hides the trailing chevron when set without `showChevron`. */
  readonly icon?: string;
}

export function ButtonChip(props: { readonly chip: ChipButton }) {
  const theme = useTheme();
  const active = props.chip.active === true;
  const hasLeadingIcon = props.chip.icon !== undefined;
  return (
    <Pressable
      onPress={props.chip.onPress}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        height: 34,
        paddingLeft: hasLeadingIcon ? 12 : 14,
        paddingRight: hasLeadingIcon ? 14 : 12,
      }}
      style={{ background: active ? theme.primary : theme.groupedCard, cornerRadius: 17 }}
    >
      {props.chip.icon ? (
        <Icon
          name={props.chip.icon}
          size={14}
          color={active ? theme.primaryForeground : theme.secondary}
        />
      ) : null}
      <Text
        fontSize={15}
        color={active ? theme.primaryForeground : theme.foreground}
        numberOfLines={1}
      >
        {props.chip.label}
      </Text>
      {hasLeadingIcon ? null : (
        <Icon
          name="chevron.down"
          size={11}
          color={active ? theme.primaryForeground : theme.secondary}
        />
      )}
    </Pressable>
  );
}

type ChipRows = {
  chip: { readonly chipKey: string; readonly gap: number };
};

const ChipNodesContext = createContext<ReadonlyMap<string, ReactNode>>(new Map());

function ChipCell(props: ChipRows["chip"]) {
  const nodes = useContext(ChipNodesContext);
  const node = nodes.get(props.chipKey);
  if (node === undefined) return null;
  return <View layout={{ paddingRight: props.gap, justifyContent: "center" }}>{node}</View>;
}

const chipRenderers: ListRenderers<ChipRows> = {
  chip: ({ item }) => <ChipCell chipKey={item.data.chipKey} gap={item.data.gap} />,
};

function flattenChipChildren(children: ReactNode, prefix = ""): ReactNode[] {
  return Children.toArray(children).flatMap((child) =>
    isValidElement<{ readonly children?: ReactNode }>(child) && child.type === Fragment
      ? flattenChipChildren(child.props.children, `${prefix}${String(child.key)}/`)
      : isValidElement(child) && prefix !== ""
        ? [cloneElement(child, { key: `${prefix}${String(child.key)}` })]
        : [child],
  );
}

/**
 * A sideways-scrolling row of chips, inset from the screen edges. Uses a horizontal native List
 * because Starlight alpha.17 constrains ScrollViewContent to the viewport width.
 */
export function ChipRow(props: { readonly children: ReactNode; readonly inset?: number }) {
  const inset = props.inset ?? 16;
  const items = flattenChipChildren(props.children);
  const entries = items.map((node, index) => ({
    key: isValidElement(node) && node.key !== null ? String(node.key) : String(index),
    node,
  }));
  const nodes = new Map(entries.map(({ key, node }) => [key, node]));
  const keysSignature = entries.map(({ key }) => key).join("\0");

  const [rows] = useState(() =>
    createListDataSource<ChipRows>({
      isContentEqualByType: {
        chip: (left, right) =>
          left.data.chipKey === right.data.chipKey && left.data.gap === right.data.gap,
      },
    }),
  );

  // Only replace list items when chip keys/order change; content updates flow via context so
  // native horizontal scroll position is preserved across filter changes.
  useEffect(() => {
    const keys = keysSignature === "" ? [] : keysSignature.split("\0");
    rows.replaceData(
      keys.map((chipKey, index) => ({
        type: "chip",
        key: chipKey,
        data: { chipKey, gap: index === keys.length - 1 ? 0 : 8 },
      })),
    );
  }, [keysSignature, rows]);

  return (
    <ChipNodesContext.Provider value={nodes}>
      <List
        horizontal
        showsHorizontalScrollIndicator={false}
        dataSource={rows}
        renderers={chipRenderers}
        estimatedItemSize={96}
        contentPadding={{ left: inset, right: inset }}
        layout={{ flex: undefined, height: 34, marginTop: 2, marginBottom: 8 }}
      />
    </ChipNodesContext.Provider>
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
