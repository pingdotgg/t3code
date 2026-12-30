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
import { Platform } from "nitro-ui-core";
import { ListDataSource, List, type ListRenderers, Text, View } from "nitro-ui-renderer";

import { usesIOSGlassFallback } from "./GlassSurface.tsx";
import { Icon } from "./Icon.tsx";
import { MenuOverlay } from "./MenuButton.tsx";
import type { FilterGroup } from "./NavigationBar.tsx";
import { Pressable } from "./Pressable.tsx";
import { type Theme, useTheme } from "./theme.ts";

// apps/mobile's Chip: a 32 pt pill, footnote medium in the muted foreground.
const CHIP_HEIGHT = 32;
// Use the space around the pill for taps under the classic search bar.
const CHIP_TARGET = usesIOSGlassFallback ? 44 : CHIP_HEIGHT;
const CHIP_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  gap: 6,
  height: CHIP_TARGET,
  paddingLeft: usesIOSGlassFallback ? 13 : 12,
  paddingRight: usesIOSGlassFallback ? 13 : 12,
  borderWidth: usesIOSGlassFallback ? 0 : 1,
};

const CHIP_BACKGROUND = {
  position: "absolute" as const,
  left: 0,
  right: 0,
  top: (CHIP_TARGET - CHIP_HEIGHT) / 2,
  height: CHIP_HEIGHT,
  borderWidth: 1,
};

const chipStyles = new WeakMap<Theme, ReturnType<typeof buildChipStyles>>();

/**
 * apps/mobile draws idle chips as glass. This is the theme's glass fallback with a rim: it stays
 * visible on a split view's drawer, where the grouped-card fill is the drawer's own color, and
 * costs no backdrop pass in a list's first cell.
 */
function buildChipStyles(theme: Theme) {
  return {
    active: {
      background: theme.primary,
      borderColor: theme.primary,
      cornerRadius: CHIP_HEIGHT / 2,
    },
    idle: {
      background: theme.glassFallback,
      borderColor: theme.inputBorder,
      cornerRadius: CHIP_HEIGHT / 2,
    },
  };
}

function chipStyle(theme: Theme, active: boolean) {
  let styles = chipStyles.get(theme);
  if (styles === undefined) {
    styles = buildChipStyles(theme);
    chipStyles.set(theme, styles);
  }
  return active ? styles.active : styles.idle;
}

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
  readonly selectionIcon?: string;
}) {
  const theme = useTheme();
  const active = props.active === true;
  const tint = active ? theme.primaryForeground : theme.iconMuted;
  const icon = props.icon ? "line.3.horizontal.decrease" : props.selectionIcon;
  const { onSelect } = props;
  return (
    <View layout={CHIP_LAYOUT} style={usesIOSGlassFallback ? undefined : chipStyle(theme, active)}>
      {usesIOSGlassFallback ? (
        <View
          layout={CHIP_BACKGROUND}
          style={chipStyle(theme, active)}
          isUserInteractionEnabled={false}
        />
      ) : null}
      {icon ? <Icon name={icon} size={15} color={tint} /> : null}
      <Text
        fontSize={13}
        fontWeight="medium"
        color={active ? theme.primaryForeground : theme.muted}
        numberOfLines={1}
        iosRenderer="core-text"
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
  const selected = group.items.find((item) => item.on);
  const label = selected?.title ?? group.items[0]?.title ?? "";
  return (
    <FilterMenuChip
      label={label}
      selectionIcon={selected?.systemImage}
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
  /** Optional leading SF Symbol; replaces the trailing chevron. */
  readonly icon?: string;
  /** Pressing removes what the chip shows, so it carries a cross where a picker has a chevron. */
  readonly dismisses?: boolean;
}

export function ButtonChip(props: { readonly chip: ChipButton }) {
  const theme = useTheme();
  const active = props.chip.active === true;
  const hasLeadingIcon = props.chip.icon !== undefined;
  return (
    <Pressable
      onPress={props.chip.onPress}
      layout={CHIP_LAYOUT}
      style={usesIOSGlassFallback ? undefined : chipStyle(theme, active)}
    >
      {usesIOSGlassFallback ? (
        <View
          layout={CHIP_BACKGROUND}
          style={chipStyle(theme, active)}
          isUserInteractionEnabled={false}
        />
      ) : null}
      {props.chip.icon ? (
        <Icon
          name={props.chip.icon}
          size={14}
          color={active ? theme.primaryForeground : theme.iconMuted}
        />
      ) : null}
      <Text
        fontSize={13}
        fontWeight="medium"
        color={active ? theme.primaryForeground : theme.muted}
        numberOfLines={1}
        iosRenderer="core-text"
      >
        {props.chip.label}
      </Text>
      {hasLeadingIcon && !props.chip.dismisses ? null : (
        <Icon
          name={props.chip.dismisses === true ? "xmark" : "chevron.down"}
          size={11}
          color={active ? theme.primaryForeground : theme.iconMuted}
        />
      )}
    </Pressable>
  );
}

// iOS lays the row under its glass header, which brings its own spacing; Android's content card
// starts right at the row, so it gets the same room above as below.
const CHIP_ROW_LAYOUT = {
  flex: undefined,
  height: CHIP_TARGET,
  marginTop: usesIOSGlassFallback ? 0 : Platform.OS === "android" ? 12 : 2,
  marginBottom: usesIOSGlassFallback ? 0 : 10,
};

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

  const [rows] = useState(
    () =>
      new ListDataSource<ChipRows>({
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
        layout={CHIP_ROW_LAYOUT}
      />
    </ChipNodesContext.Provider>
  );
}

/** A row of filter chips, one per exclusive group or picker button. */
export function MenuChips(props: {
  readonly groups: ReadonlyArray<FilterGroup | ChipButton>;
  /** False inside lists that already pad their rows; a number sets the edge inset. */
  readonly inset?: boolean | number;
}) {
  return (
    <ChipRow inset={props.inset === false ? 0 : typeof props.inset === "number" ? props.inset : 16}>
      {props.groups.map((group) =>
        "onPress" in group ? (
          <ButtonChip key={group.id} chip={group} />
        ) : (
          <MenuChip
            key={
              group.items.find((item) => item.on && item.systemImage)?.id ??
              group.items[0]?.group ??
              ""
            }
            group={group}
          />
        ),
      )}
    </ChipRow>
  );
}
