import { resolvePastedPath } from "@t3tools/shared/path";
import { useGT } from "gt-react-native";
import { Pressable, View, type LayoutChangeEvent } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";

// 1rem is 14px here (metro.config.js), so small controls reach 44pt through their hit slop.
const ICON_BUTTON_HIT_SLOP = 8;

export interface FolderPathField {
  readonly value: string;
  readonly onChangeText: (value: string) => void;
  readonly onSubmit?: () => void;
  readonly placeholder?: string;
}

export interface PlaceItem {
  readonly id: string;
  readonly label: string;
  readonly path: string;
  readonly icon: AppSymbolName;
}

export interface PlaceSection {
  readonly id: "favorites" | "recent" | "locations";
  readonly title: string;
  readonly places: ReadonlyArray<PlaceItem>;
}

export function ProjectPathInput(props: FolderPathField & { readonly autoFocus: boolean }) {
  return (
    <TextInput
      className="min-h-12 rounded-[24px] px-4 py-2.5 text-base leading-snug"
      value={props.value}
      onChangeText={(text) => props.onChangeText(resolvePastedPath(props.value, text))}
      autoCapitalize="none"
      autoCorrect={false}
      autoFocus={props.autoFocus}
      disableFullscreenUI
      placeholder={props.placeholder ?? "~/projects/my-app"}
      returnKeyType="done"
      onSubmitEditing={props.onSubmit}
    />
  );
}

/**
 * A round toolbar control. Selected is a quiet tint, not the primary fill, so it never competes
 * with the screen's own call to action.
 */
export function ToolbarIconButton(props: {
  readonly icon: AppSymbolName;
  readonly label: string;
  readonly selected?: boolean;
  readonly disabled?: boolean;
  readonly loading?: boolean;
  readonly onPress: () => void;
}) {
  const disabled = Boolean(props.disabled || props.loading);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ selected: props.selected, disabled, busy: Boolean(props.loading) }}
      disabled={disabled}
      hitSlop={ICON_BUTTON_HIT_SLOP}
      onPress={props.onPress}
      className={cn(
        "size-8 items-center justify-center rounded-full border active:opacity-70",
        props.selected ? "border-primary/40 bg-primary/12" : "border-border bg-subtle-strong",
        disabled && !props.loading && "opacity-[0.45]",
      )}
    >
      {props.loading ? (
        <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
      ) : (
        <SymbolView
          name={props.icon}
          size={14}
          tintColorClassName={props.selected ? "accent-primary" : "accent-icon"}
          type="monochrome"
        />
      )}
    </Pressable>
  );
}

export function CrumbSeparator() {
  return (
    <SymbolView
      name="chevron.right"
      size={9}
      tintColorClassName="accent-chevron"
      type="monochrome"
    />
  );
}

export function Crumb(props: {
  readonly label: string;
  readonly icon?: AppSymbolName;
  /** `pending` is a typed folder name past the last folder that exists. */
  readonly tone: "current" | "ancestor" | "pending";
  readonly disabled: boolean;
  readonly accessibilityHint?: string;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityHint={props.accessibilityHint}
      disabled={props.disabled}
      hitSlop={{ top: 10, bottom: 10, left: 2, right: 2 }}
      onPress={props.onPress}
      className="min-h-7 flex-row items-center gap-1 rounded-full px-1 py-0.5 active:opacity-70"
    >
      {props.icon ? (
        <SymbolView
          name={props.icon}
          size={12}
          tintColorClassName={props.tone === "current" ? "accent-icon" : "accent-icon-muted"}
          type="monochrome"
        />
      ) : null}
      <Text
        className={cn(
          "text-xs",
          props.tone === "current" ? "max-w-[180px]" : "max-w-[136px]",
          props.tone === "current" && "font-t3-bold text-foreground",
          props.tone === "ancestor" && "font-t3-medium text-foreground-muted",
          props.tone === "pending" && "text-foreground-muted",
        )}
        numberOfLines={1}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

export function FolderSearchBar(props: {
  readonly value: string;
  readonly isSearching: boolean;
  readonly onChangeText: (value: string) => void;
}) {
  const gt = useGT();
  return (
    // The input's own surface with the regular border: several themes paint subtle and grouped
    // surfaces the same, and the input border is too faint in dark themes to give the bar an edge.
    <View className="min-h-[38px] flex-row items-center gap-2 rounded-full border border-border bg-input px-3 android:min-h-[40px]">
      <SymbolView
        name="magnifyingglass"
        size={14}
        tintColorClassName="accent-foreground-muted"
        type="monochrome"
      />
      <TextInput
        className="min-h-9 min-w-0 flex-1 rounded-none border-0 bg-transparent px-0 py-0 text-sm"
        accessibilityLabel={gt("Search folders")}
        placeholder={gt("Search folders")}
        value={props.value}
        onChangeText={props.onChangeText}
        autoCapitalize="none"
        autoCorrect={false}
        disableFullscreenUI
        returnKeyType="search"
      />
      {props.isSearching ? (
        <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
      ) : null}
      {props.value.length > 0 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt("Clear search")}
          hitSlop={14}
          onPress={() => props.onChangeText("")}
          className="active:opacity-70"
        >
          <SymbolView
            name="xmark.circle.fill"
            size={15}
            tintColorClassName="accent-foreground-muted"
            type="monochrome"
          />
        </Pressable>
      ) : null}
    </View>
  );
}

export function PlaceChip(props: {
  readonly icon: AppSymbolName;
  readonly label: string;
  readonly trailingIcon?: AppSymbolName;
  /** `toggle` opens the full places list, so it reads as a control, not a place. */
  readonly tone: "idle" | "active" | "toggle";
  readonly expanded?: boolean;
  readonly onPress: () => void;
  readonly onLayout?: (event: LayoutChangeEvent) => void;
}) {
  const active = props.tone === "active";
  const toggle = props.tone === "toggle";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={
        props.expanded === undefined ? { selected: active } : { expanded: props.expanded }
      }
      hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
      onPress={props.onPress}
      onLayout={props.onLayout}
      className="active:opacity-70"
    >
      <View
        className={cn(
          "min-h-8 flex-row items-center gap-1.5 rounded-full px-3 android:min-h-10",
          active
            ? "bg-primary"
            : toggle
              ? // An edge of its own, as the toolbar buttons have, so it reads in dark themes too.
                props.expanded
                ? "border border-primary/40 bg-primary/12"
                : "border border-border bg-subtle-strong"
              : "bg-grouped-card",
        )}
      >
        <SymbolView
          name={props.icon}
          size={14}
          tintColorClassName={active ? "accent-primary-foreground" : "accent-primary"}
          type="monochrome"
        />
        <Text
          className={cn(
            "max-w-[160px] text-sm font-t3-medium",
            active
              ? "text-primary-foreground"
              : toggle && !props.expanded
                ? "text-primary-text"
                : "text-foreground",
          )}
          numberOfLines={1}
        >
          {props.label}
        </Text>
        {props.trailingIcon ? (
          <SymbolView
            name={props.trailingIcon}
            size={10}
            tintColorClassName={active ? "accent-primary-foreground" : "accent-primary"}
            type="monochrome"
          />
        ) : null}
      </View>
    </Pressable>
  );
}

export function PlaceList(props: {
  readonly sections: ReadonlyArray<PlaceSection>;
  readonly activeId: string | null;
  readonly onSelect: (place: PlaceItem) => void;
  /** Two keep a phone's expanded list short enough to leave search and folders in view. */
  readonly columns?: 1 | 2;
}) {
  const grid = props.columns === 2;
  return (
    <View className="gap-3">
      {props.sections.map((section) => (
        <View key={section.id} className="gap-0.5">
          <Text
            accessibilityRole="header"
            className="px-2 pb-0.5 text-[11px] font-t3-bold text-foreground-muted"
          >
            {section.title}
          </Text>
          <View className={grid ? "flex-row flex-wrap gap-y-0.5" : "gap-0.5"}>
            {section.places.map((place) => {
              const active = place.id === props.activeId;
              return (
                <Pressable
                  key={place.id}
                  accessibilityRole="button"
                  accessibilityLabel={place.label}
                  accessibilityHint={place.path}
                  accessibilityState={{ selected: active }}
                  onPress={() => props.onSelect(place)}
                  className={cn(
                    "min-h-[34px] flex-row items-center gap-2 rounded-lg px-2 py-1 active:opacity-70 android:min-h-[36px]",
                    grid && "w-1/2",
                    active && "bg-primary",
                  )}
                >
                  <SymbolView
                    name={place.icon}
                    size={14}
                    tintColorClassName={active ? "accent-primary-foreground" : "accent-primary"}
                    type="monochrome"
                  />
                  <Text
                    className={cn(
                      "min-w-0 flex-1 text-[13px]",
                      active ? "font-t3-medium text-primary-foreground" : "text-foreground",
                    )}
                    numberOfLines={1}
                  >
                    {place.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      ))}
    </View>
  );
}

export function FolderRow(props: {
  readonly name: string;
  /** Where a deep search match sits under the folder being searched. */
  readonly subtitle?: string;
  readonly isFirst: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.name}
      accessibilityHint={props.subtitle}
      onPress={props.onPress}
      className="flex-row items-center gap-2.5 pl-3 active:opacity-70"
    >
      <SymbolView
        name="folder.fill"
        size={17}
        tintColorClassName="accent-primary"
        type="monochrome"
      />
      {/* The separator starts at the name, as in Finder and Files lists. */}
      <View
        className={cn(
          "min-h-[38px] min-w-0 flex-1 flex-row items-center gap-2 py-1.5 pr-3 android:min-h-[42px]",
          !props.isFirst && "border-t border-border-subtle",
        )}
      >
        <View className="min-w-0 flex-1 gap-0.5">
          <Text className="text-sm leading-snug" numberOfLines={1}>
            {props.name}
          </Text>
          {props.subtitle ? (
            <Text
              className="text-xs leading-snug text-foreground-muted"
              numberOfLines={1}
              // Deep matches keep their trailing folders, the part that tells them apart.
              ellipsizeMode="head"
            >
              {props.subtitle}
            </Text>
          ) : null}
        </View>
        <SymbolView
          name="chevron.right"
          size={11}
          tintColorClassName="accent-chevron"
          type="monochrome"
        />
      </View>
    </Pressable>
  );
}

/** A quiet line inside the folder card, for a list that has loaded with nothing to show. */
export function FolderNote(props: { readonly children: string; readonly isFirst: boolean }) {
  return (
    <View
      className={cn(
        "min-h-10 justify-center px-3 py-2.5",
        !props.isFirst && "border-t border-border-subtle",
      )}
    >
      <Text className="text-xs leading-snug text-foreground-muted">{props.children}</Text>
    </View>
  );
}
