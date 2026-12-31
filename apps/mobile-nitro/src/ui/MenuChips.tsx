import type { NavigationFilter } from "app-t3uikit";
import {
  Children,
  cloneElement,
  createContext,
  Fragment,
  isValidElement,
  type ReactNode,
  useContext,
  useMemo,
} from "react";
import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";

import { HorizontalChipList } from "./HorizontalChipList.tsx";
import { Icon } from "./Icon.tsx";
import { MenuOverlay } from "./MenuButton.tsx";
import type { FilterGroup } from "./NavigationBar.tsx";
import { Pressable } from "./Pressable.tsx";
import { type Theme, useTheme } from "./theme.ts";

// apps/mobile's Chip: a 32 pt pill, footnote medium in the muted foreground.
const CHIP_HEIGHT = 32;
const CHIP_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  gap: 6,
  height: CHIP_HEIGHT,
  paddingLeft: 12,
  paddingRight: 12,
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
    <View layout={CHIP_LAYOUT} style={chipStyle(theme, active)}>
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
    <Pressable onPress={props.chip.onPress} layout={CHIP_LAYOUT} style={chipStyle(theme, active)}>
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
  height: CHIP_HEIGHT,
  marginTop: Platform.OS === "android" ? 12 : 2,
  marginBottom: 10,
};

const ChipNodesContext = createContext<ReadonlyMap<string, ReactNode>>(new Map());

function ChipContent(props: { readonly chipKey: string }) {
  return useContext(ChipNodesContext).get(props.chipKey) ?? null;
}

function flattenChipChildren(children: ReactNode, prefix = ""): ReactNode[] {
  return Children.toArray(children).flatMap((child) =>
    isValidElement<{ readonly children?: ReactNode }>(child) && child.type === Fragment
      ? flattenChipChildren(child.props.children, `${prefix}${String(child.key)}/`)
      : isValidElement(child) && prefix !== ""
        ? [cloneElement(child, { key: `${prefix}${String(child.key)}` })]
        : [child],
  );
}

/** A sideways-scrolling row of chips, inset from the screen edges. */
export function ChipRow(props: { readonly children: ReactNode; readonly inset?: number }) {
  const inset = props.inset ?? 16;
  const nodes = new Map(
    flattenChipChildren(props.children).map((node, index) => [
      isValidElement(node) && node.key !== null ? String(node.key) : String(index),
      node,
    ]),
  );
  const keysSignature = [...nodes.keys()].join("\0");
  // Chip content flows through context, so typing in a list's search field rebinds no native cells.
  const items = useMemo(
    () =>
      (keysSignature === "" ? [] : keysSignature.split("\0")).map((key) => ({
        key,
        node: <ChipContent chipKey={key} />,
      })),
    [keysSignature],
  );

  return (
    <ChipNodesContext.Provider value={nodes}>
      <HorizontalChipList
        items={items}
        gap={8}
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
