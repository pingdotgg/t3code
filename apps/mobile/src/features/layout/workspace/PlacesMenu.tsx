import type { Ref } from "react";
import { useNavigation } from "@react-navigation/native";
import { msg, useGT, useMessages } from "gt-react-native";
import { Pressable, ScrollView, View, type ViewInstance } from "react-native";
import { SymbolView, type AppSymbolName } from "../../../components/ui/AppSymbol";
import { AppText } from "../../../components/ui/AppText";
import { cn } from "../../../lib/cn";
import { useWorkspaceEnvironments } from "../../../state/workspace";
import { useHomeListOptions } from "../../home/home-list-options";
import { openSettings } from "../../settings/settings-navigation";
import { openAccount } from "../account-presentation";
import { NAVIGATION_TAB_LABELS, type Place } from "./navigation-tab-order";
import { PLACES_TITLE } from "./PlacesButton";
import { NAVIGATION_TAB_ICONS } from "./navigation-tabs";

const icons = {
  ...NAVIGATION_TAB_ICONS,
  bots: "robot",
  work: "ticket",
  settings: "gearshape",
} as const satisfies Record<Place, AppSymbolName>;

export function PlacesMenu({
  closeRef,
  ...props
}: {
  readonly places: readonly Place[];
  readonly selected: Place;
  readonly badges: Partial<Record<Place, number>>;
  readonly onSelect: (place: Exclude<Place, "work">) => void;
  readonly onClose: () => void;
  readonly closeRef: Ref<ViewInstance>;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const environments = useWorkspaceEnvironments().filter((environment) => environment.isEnabled);
  const { options, setSelectedEnvironmentId, setSelectedProjectKey } = useHomeListOptions(
    new Set(environments.map((environment) => environment.environmentId)),
  );
  const labels = {
    ...NAVIGATION_TAB_LABELS,
    pullRequests: msg`Pull requests`,
    settings: msg`Settings`,
    work: msg`Work`,
  };
  return (
    <ScrollView contentContainerStyle={{ flexGrow: 1 }} className="flex-1">
      <View className="flex-row items-center px-4 py-2">
        <AppText className="flex-1 font-t3-bold text-foreground">{PLACES_TITLE}</AppText>
        <Pressable
          ref={closeRef}
          accessibilityRole="button"
          accessibilityLabel={gt`Close menu`}
          onPress={props.onClose}
          className="size-12 items-center justify-center"
        >
          <SymbolView name="xmark" size={20} tintColorClassName="accent-foreground-secondary" />
        </Pressable>
      </View>
      {props.places.map((place) => {
        const selected = props.selected === place;
        const count = props.badges[place];
        const label = m(labels[place]);
        const spoken =
          place === "work"
            ? gt`${{ label }}, coming soon`
            : !count
              ? label
              : place === "messaging"
                ? gt`${{ label }}, ${{ count }} unread`
                : gt`${{ label }}, items needing attention: ${{ count }}`;
        return (
          <View key={place}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={spoken}
              accessibilityState={{ selected, disabled: place === "work" }}
              disabled={place === "work"}
              onPress={place === "work" ? undefined : () => props.onSelect(place)}
              className={cn(
                "mx-3 min-h-12 flex-row items-center gap-3 rounded-xl px-3 py-3 active:bg-subtle",
                selected && "bg-grouped-card",
                place === "work" && "opacity-60",
              )}
            >
              <SymbolView
                name={icons[place]}
                size={21}
                tintColorClassName={selected ? "accent-primary" : "accent-foreground-secondary"}
              />
              <AppText className={cn("flex-1 text-foreground", selected && "font-t3-bold")}>
                {label}
              </AppText>
              {place === "work" ? (
                <AppText className="rounded-full bg-subtle px-2 py-1 text-xs text-foreground-secondary">{gt`Soon`}</AppText>
              ) : count ? (
                <View className="rounded-full bg-primary px-2 py-1">
                  <AppText className="text-xs font-t3-bold text-primary-foreground">
                    {count}
                  </AppText>
                </View>
              ) : null}
            </Pressable>
            {place === "work" ? <View className="mx-5 my-3 border-b border-border" /> : null}
          </View>
        );
      })}
      <View className="min-h-6 flex-1" />
      <View className="border-t border-border p-3">
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            props.onClose();
            openSettings(navigation, "SettingsEnvironments");
          }}
          className="min-h-12 flex-row items-center gap-3 px-3"
        >
          <AppText className="flex-1 text-foreground-secondary">{gt`Environments`}</AppText>
          <SymbolView
            name="chevron.right"
            size={16}
            tintColorClassName="accent-foreground-secondary"
          />
        </Pressable>
        {environments.map((environment) => {
          const canFilter = props.places.includes("threads");
          const connected = environment.connectionState === "connected";
          const selected = options.selectedEnvironmentId === environment.environmentId;
          return (
            <Pressable
              key={environment.environmentId}
              disabled={!canFilter}
              accessibilityRole={canFilter ? "button" : "text"}
              accessibilityState={{ selected }}
              accessibilityHint={
                !canFilter
                  ? undefined
                  : selected
                    ? gt`Show threads on all machines`
                    : gt`Show threads on this machine`
              }
              onPress={() => {
                setSelectedProjectKey(null);
                setSelectedEnvironmentId(selected ? null : environment.environmentId);
                props.onSelect("threads");
              }}
              className={cn(
                "min-h-12 flex-row items-center gap-3 rounded-xl px-3 py-2",
                selected && "bg-grouped-card",
              )}
            >
              <View
                className={cn(
                  "size-2 rounded-full",
                  connected ? "bg-primary" : "bg-foreground-muted",
                )}
              />
              <SymbolView
                name="desktopcomputer"
                size={18}
                tintColorClassName="accent-foreground-secondary"
              />
              <View className="flex-1">
                <AppText className="text-foreground">{environment.environmentLabel}</AppText>
                <AppText className="text-xs text-foreground-secondary">
                  {connected ? gt`Connected` : gt`Offline`}
                </AppText>
              </View>
              {selected ? (
                <SymbolView name="checkmark" size={18} tintColorClassName="accent-primary" />
              ) : null}
            </Pressable>
          );
        })}
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            props.onClose();
            openAccount();
          }}
          className="mt-2 min-h-12 flex-row items-center gap-3 px-3 py-2"
        >
          <SymbolView name="person.crop.circle" size={32} tintColorClassName="accent-primary" />
          <AppText className="flex-1 font-t3-bold text-foreground">{gt`TruSphere Account`}</AppText>
          <SymbolView
            name="chevron.right"
            size={16}
            tintColorClassName="accent-foreground-secondary"
          />
        </Pressable>
      </View>
    </ScrollView>
  );
}
