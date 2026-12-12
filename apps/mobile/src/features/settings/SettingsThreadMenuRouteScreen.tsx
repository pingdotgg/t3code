import { useAtomValue } from "@effect/atom-react";
import type { MenuAction } from "@react-native-menu/menu";
import { AsyncResult } from "effect/reactivity";
import { useGT, useMessages } from "gt-react-native";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { IconButton } from "../../components/ui/IconButton";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { cn } from "../../lib/cn";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  MAX_QUICK_MENU_ITEMS,
  THREAD_CONTEXT_MENU_ITEM_BY_ID,
  THREAD_CONTEXT_MENU_ZONES,
  isDefaultThreadContextMenuLayout,
  moveThreadContextMenuItem,
  reorderThreadContextMenuItem,
  resolveThreadContextMenuLayout,
  storedThreadContextMenuLayout,
  type ThreadContextMenuItemId,
  type ThreadContextMenuLayout,
  type ThreadContextMenuZone,
} from "../threads/threadContextMenuLayout";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";

function ThreadMenuPreview(props: { readonly layout: ThreadContextMenuLayout }) {
  const gt = useGT();
  const m = useMessages();
  const { layout } = props;
  const hasPrimary = layout.primary.length > 0;
  const hasSecondary = layout.secondary.length > 0;
  const hasQuick = layout.quick.length > 0;

  return (
    <View className="gap-2">
      <Text textRole="footnote" className="px-2 font-t3-medium text-foreground-muted">
        {gt({ context: "sample of how the thread context menu looks" })`Preview`}
      </Text>
      <View className="items-center px-0.5">
        <View
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          className="w-[272px] max-w-full overflow-hidden rounded-2xl border border-border-subtle bg-card-alt py-1.5"
        >
          {hasQuick ? (
            <View className="flex-row items-center justify-evenly px-2 py-1.5">
              {layout.quick.map((id) => {
                const spec = THREAD_CONTEXT_MENU_ITEM_BY_ID[id];
                return (
                  <View key={id} className="size-10 items-center justify-center">
                    <SymbolView
                      name={spec.icon}
                      size={20}
                      tintColorClassName={
                        spec.destructive ? "accent-danger-foreground" : "accent-foreground"
                      }
                      type="monochrome"
                    />
                  </View>
                );
              })}
            </View>
          ) : null}
          {hasQuick && (hasPrimary || hasSecondary) ? (
            <View className="my-1 border-t border-border-subtle" />
          ) : null}
          {layout.primary.map((id) => {
            const spec = THREAD_CONTEXT_MENU_ITEM_BY_ID[id];
            return (
              <View key={id} className="flex-row items-center gap-3 px-4 py-2.5">
                <SymbolView
                  name={spec.icon}
                  size={18}
                  tintColorClassName={
                    spec.destructive ? "accent-danger-foreground" : "accent-foreground"
                  }
                  type="monochrome"
                />
                <Text
                  numberOfLines={1}
                  className={cn(
                    "min-w-0 flex-1 text-sm",
                    spec.destructive ? "text-danger-foreground" : "text-foreground",
                  )}
                >
                  {m(spec.label)}
                </Text>
                {spec.submenu ? (
                  <SymbolView
                    name="chevron.right"
                    size={14}
                    tintColorClassName="accent-foreground-muted"
                    type="monochrome"
                  />
                ) : null}
              </View>
            );
          })}
          {hasPrimary && hasSecondary ? (
            <View className="my-1 border-t border-border-subtle" />
          ) : null}
          {hasSecondary ? (
            <View className="flex-row items-center gap-3 px-4 py-2.5">
              <SymbolView
                name="ellipsis.circle"
                size={18}
                tintColorClassName="accent-foreground"
                type="monochrome"
              />
              <Text numberOfLines={1} className="min-w-0 flex-1 text-sm text-foreground">
                {gt({ context: "menu that holds more thread actions" })`More`}
              </Text>
              <Text className="text-xs tabular-nums text-foreground-muted">
                {layout.secondary.length}
              </Text>
              <SymbolView
                name="chevron.right"
                size={14}
                tintColorClassName="accent-foreground-muted"
                type="monochrome"
              />
            </View>
          ) : null}
          {!hasQuick && !hasPrimary && !hasSecondary ? (
            <Text className="px-4 py-3 text-sm text-foreground-muted">
              {gt`All menu actions are hidden.`}
            </Text>
          ) : null}
        </View>
      </View>
    </View>
  );
}

export function SettingsThreadMenuRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const { buttonSize } = useAndroidControlSizing();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const ready = AsyncResult.isSuccess(preferences) && !preferences.waiting;
  const save = useAtomCommand(saveMobilePreferences);

  const layout = resolveThreadContextMenuLayout(
    AsyncResult.isSuccess(preferences) ? preferences.value.threadContextMenuLayout : undefined,
  );
  const quickFull = layout.quick.length >= MAX_QUICK_MENU_ITEMS;

  const edit = (change: (current: ThreadContextMenuLayout) => ThreadContextMenuLayout) => {
    void save({
      transform: (current) => ({
        threadContextMenuLayout: storedThreadContextMenuLayout(
          change(resolveThreadContextMenuLayout(current.threadContextMenuLayout)),
        ),
      }),
    });
  };

  const zoneTitles: Record<ThreadContextMenuZone, string> = {
    quick: gt({ context: "top icon bar of thread context menu" })`Pinned icons`,
    primary: gt({ context: "main level of thread context menu" })`Primary menu`,
    secondary: gt({ context: "More submenu of thread context menu" })`More menu`,
    hidden: gt({ context: "hidden thread menu items section" })`Hidden`,
  };
  const zoneFooters: Record<ThreadContextMenuZone, string> = {
    quick: gt`Up to 5 icons shown in the horizontal quick-action bar at the top of the menu.`,
    primary: gt`Shown directly when long-pressing a thread.`,
    secondary: gt`Grouped inside the More submenu.`,
    hidden: gt`Hidden actions do not appear in the thread menu.`,
  };

  const zoneActionsFor = (
    itemId: ThreadContextMenuItemId,
    currentZone: ThreadContextMenuZone,
  ): MenuAction[] => {
    const canMoveToQuick = currentZone === "quick" || !quickFull;
    return [
      {
        id: "quick",
        title: zoneTitles.quick,
        subtitle: canMoveToQuick ? undefined : gt`Full (max 5)`,
        image: "pin",
        state: currentZone === "quick" ? "on" : "off",
        attributes: { disabled: !canMoveToQuick },
      },
      {
        id: "primary",
        title: zoneTitles.primary,
        image: "line.3.horizontal",
        state: currentZone === "primary" ? "on" : "off",
      },
      {
        id: "secondary",
        title: zoneTitles.secondary,
        image: "ellipsis.circle",
        state: currentZone === "secondary" ? "on" : "off",
      },
      {
        id: "hidden",
        title: zoneTitles.hidden,
        image: "eye.slash",
        state: currentZone === "hidden" ? "on" : "off",
      },
    ];
  };

  return (
    <SettingsScreen title={gt`Thread menu`}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 24 }}
      >
        <ThreadMenuPreview layout={layout} />
        {THREAD_CONTEXT_MENU_ZONES.map((zone) => {
          const items = layout[zone];
          return (
            <SettingsSection
              key={zone}
              title={zoneTitles[zone]}
              trailing={
                zone === "quick" ? (
                  <Text textRole="footnote" className="tabular-nums text-foreground-muted">
                    {`${items.length}/${MAX_QUICK_MENU_ITEMS}`}
                  </Text>
                ) : undefined
              }
              footer={zoneFooters[zone]}
            >
              {items.length === 0 ? (
                <View className="px-4 py-3.5">
                  <Text className="text-sm text-foreground-tertiary">
                    {zone === "hidden"
                      ? gt`No hidden actions.`
                      : gt`Move an item here from another section.`}
                  </Text>
                </View>
              ) : (
                items.map((itemId, index) => {
                  const spec = THREAD_CONTEXT_MENU_ITEM_BY_ID[itemId];
                  const label = m(spec.label);
                  const menuButton = (
                    <View
                      accessibilityState={ready ? undefined : { disabled: true }}
                      className={cn("items-center justify-center", !ready && "opacity-40")}
                      style={
                        Platform.OS === "android"
                          ? { width: buttonSize, height: buttonSize }
                          : { width: 44, height: 44 }
                      }
                    >
                      <SymbolView
                        name="ellipsis"
                        size={18}
                        tintColorClassName="accent-icon"
                        type="monochrome"
                      />
                    </View>
                  );
                  return (
                    <View
                      key={itemId}
                      className={cn(
                        "flex-row items-center gap-2.5 pl-4 pr-1.5",
                        Platform.OS === "android" ? "min-h-[52px] py-1" : "min-h-[48px] py-1.5",
                      )}
                    >
                      <SymbolView
                        name={spec.icon}
                        size={20}
                        tintColorClassName={
                          spec.destructive ? "accent-danger-foreground" : "accent-icon"
                        }
                        type="monochrome"
                      />
                      <Text
                        numberOfLines={1}
                        className={cn(
                          "min-w-0 flex-1 text-base",
                          spec.destructive ? "text-danger-foreground" : "text-foreground",
                        )}
                      >
                        {label}
                      </Text>
                      {zone !== "hidden" ? (
                        <>
                          <IconButton
                            icon="arrow.up"
                            accessibilityLabel={gt`Move ${{ item: label }} up`}
                            disabled={!ready || index === 0}
                            onPress={() =>
                              edit((current) => reorderThreadContextMenuItem(current, itemId, -1))
                            }
                          />
                          <IconButton
                            icon="arrow.down"
                            accessibilityLabel={gt`Move ${{ item: label }} down`}
                            disabled={!ready || index === items.length - 1}
                            onPress={() =>
                              edit((current) => reorderThreadContextMenuItem(current, itemId, 1))
                            }
                          />
                        </>
                      ) : null}
                      {ready ? (
                        <Menu
                          title={label}
                          accessibilityLabel={gt`Move ${{ item: label }} to section`}
                          actions={zoneActionsFor(itemId, zone)}
                          onPressAction={({ nativeEvent }) => {
                            if (!ready) return;
                            const target = nativeEvent.event as ThreadContextMenuZone;
                            if (THREAD_CONTEXT_MENU_ZONES.includes(target) && target !== zone) {
                              edit((current) => moveThreadContextMenuItem(current, itemId, target));
                            }
                          }}
                        >
                          {menuButton}
                        </Menu>
                      ) : (
                        menuButton
                      )}
                    </View>
                  );
                })
              )}
            </SettingsSection>
          );
        })}
        <View className="rounded-full bg-grouped-card">
          <Button
            label={gt`Reset to default`}
            tone="text"
            fullWidth
            disabled={!ready || isDefaultThreadContextMenuLayout(layout)}
            onPress={() => {
              void save({ threadContextMenuLayout: {} });
            }}
          />
        </View>
      </ScreenScrollView>
    </SettingsScreen>
  );
}
