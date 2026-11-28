import { useGT, useMessages } from "gt-react-native";
import { OPTIONAL_NAVIGATION_ENTRIES } from "@t3tools/client-runtime/navigation-entries";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useAdaptiveWorkspaceLayout } from "../layout/adaptive-workspace-context";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  moveNavigationTab,
  navigationCustomizationAvailable,
  toggleNavigationTabVisibility,
  resolveHiddenNavigationTabs,
} from "../layout/workspace/navigation-tab-order";
import { AppText as Text } from "../../components/ui/AppText";
import { IconButton } from "../../components/ui/IconButton";
import { Button } from "../../components/ui/Button";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SymbolView } from "../../components/ui/AppSymbol";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  NAVIGATION_TAB_ICONS,
  WORKSPACE_TAB_LABELS,
  useNavigationTabOrder,
  useEnabledNavigationTabs,
} from "../layout/workspace/navigation-tabs";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { resolveWorkspaceTabOrder } from "../layout/workspace/workspace-tabs-state";

export function SettingsNavigationRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const order = useNavigationTabOrder();
  const { layout } = useAdaptiveWorkspaceLayout();
  const capacity = Platform.OS === "android" && layout.usesSplitView ? 5 : 4;
  const enabled = useEnabledNavigationTabs();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const hidden = resolveHiddenNavigationTabs(
    AsyncResult.isSuccess(preferences) ? preferences.value.hiddenNavigationTabs : undefined,
  );
  const customizable = navigationCustomizationAvailable();
  const ready = AsyncResult.isSuccess(preferences) && !preferences.waiting;
  const save = useAtomCommand(saveMobilePreferences);
  return (
    <SettingsScreen title={gt("Navigation tabs")}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-4 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
      >
        <Text className="px-2 text-sm text-foreground-muted">
          {customizable
            ? gt(
                "Phones show the first four enabled sections; Android tablet rails show all enabled sections. Remaining sections appear at the top of Settings. Hidden sections appear only here. Settings always stays last. Saved on this device.",
              )
            : gt(
                "Choose which links appear in navigation. Settings always stays visible. Saved on this device.",
              )}
        </Text>
        <SettingsSection title={customizable ? gt("Tab order") : gt("Navigation entries")}>
          {order
            .filter(
              (tab) => customizable || OPTIONAL_NAVIGATION_ENTRIES.some((entry) => entry === tab),
            )
            .map((tab, index) => (
              <View key={tab} className="flex-row items-center gap-3 px-4 py-3">
                <SymbolView
                  name={NAVIGATION_TAB_ICONS[tab]}
                  size={22}
                  tintColorClassName="accent-icon"
                />
                <View className="flex-1">
                  <Text>{m(WORKSPACE_TAB_LABELS[tab])}</Text>
                  <Text className="text-xs text-foreground-muted">
                    {hidden.includes(tab)
                      ? gt("Hidden", { $context: "navigation tab visibility status" })
                      : !customizable
                        ? gt("Enabled")
                        : enabled.indexOf(tab) >= 0 && enabled.indexOf(tab) < capacity
                          ? gt("Tab {position}", { position: enabled.indexOf(tab) + 1 })
                          : gt("In Settings")}
                  </Text>
                </View>
                <IconButton
                  icon={hidden.includes(tab) ? "eye.slash" : "eye"}
                  accessibilityLabel={
                    hidden.includes(tab)
                      ? gt("Show {tab}", { tab: m(WORKSPACE_TAB_LABELS[tab]) })
                      : gt("Hide {tab}", { tab: m(WORKSPACE_TAB_LABELS[tab]) })
                  }
                  disabled={!ready}
                  onPress={() => {
                    void save({
                      transform: (current) => ({
                        hiddenNavigationTabs: toggleNavigationTabVisibility(
                          current.hiddenNavigationTabs,
                          tab,
                        ),
                      }),
                    });
                  }}
                />
                {customizable ? (
                  <>
                    <IconButton
                      icon="arrow.up"
                      accessibilityLabel={gt("Move {tab} up", {
                        tab: m(WORKSPACE_TAB_LABELS[tab]),
                      })}
                      disabled={!ready || index === 0}
                      onPress={() => {
                        void save({
                          transform: (current) => ({
                            navigationTabOrder: moveNavigationTab(
                              resolveWorkspaceTabOrder(current.navigationTabOrder),
                              tab,
                              index - 1,
                            ),
                          }),
                        });
                      }}
                    />
                    <IconButton
                      icon="arrow.down"
                      accessibilityLabel={gt("Move {tab} down", {
                        tab: m(WORKSPACE_TAB_LABELS[tab]),
                      })}
                      disabled={!ready || index === order.length - 1}
                      onPress={() => {
                        void save({
                          transform: (current) => ({
                            navigationTabOrder: moveNavigationTab(
                              resolveWorkspaceTabOrder(current.navigationTabOrder),
                              tab,
                              index + 1,
                            ),
                          }),
                        });
                      }}
                    />
                  </>
                ) : null}
              </View>
            ))}
        </SettingsSection>
        <Button
          label={gt("Reset tabs")}
          tone="text"
          disabled={!ready}
          onPress={() => {
            void save({ navigationTabOrder: [], hiddenNavigationTabs: [] });
          }}
        />
      </ScreenScrollView>
    </SettingsScreen>
  );
}
