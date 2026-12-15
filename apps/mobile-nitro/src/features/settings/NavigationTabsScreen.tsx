import { useAtomValue } from "@effect/atom-react";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import {
  DEFAULT_NAVIGATION_TAB_CAPACITY,
  enabledNavigationTabs,
  moveNavigationTab,
  NAVIGATION_TAB_ORDER,
  NAVIGATION_TAB_SETTINGS_LABELS,
  resolveHiddenNavigationTabs,
  resolveNavigationTabOrder,
  toggleNavigationTabVisibility,
  type NavigationTab,
} from "../../navigation/navigationTabs.ts";
import { preferencesAtom, savePreferences } from "../../state/preferences.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Note, SettingsPage } from "./controls.tsx";

export const NAVIGATION_TAB_ICONS: Readonly<Record<NavigationTab, string>> = {
  threads: "text.bubble",
  messaging: "bubble.left.and.bubble.right",
  bots: "bolt.circle",
  pullRequests: "arrow.triangle.branch",
  usage: "chart.bar.xaxis",
  issues: "smallcircle.filled.circle",
};

function IconActionButton(props: {
  readonly icon: string;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const disabled = props.disabled === true;
  return (
    <Pressable
      onPress={props.onPress}
      disabled={disabled}
      layout={{
        width: 34,
        height: 34,
        justifyContent: "center",
        alignItems: "center",
      }}
      style={{
        background: theme.screen,
        cornerRadius: 17,
        opacity: disabled ? 0.35 : 1,
      }}
    >
      <Icon name={props.icon} size={15} color={theme.foreground} />
    </Pressable>
  );
}

export function NavigationTabsScreen() {
  const m = useMessages();
  const theme = useTheme();
  const preferences = useAtomValue(preferencesAtom);
  const order = resolveNavigationTabOrder(preferences.navigationTabOrder);
  const hidden = resolveHiddenNavigationTabs(preferences.hiddenNavigationTabs);
  const enabled = enabledNavigationTabs(
    preferences.navigationTabOrder,
    preferences.hiddenNavigationTabs,
  );
  const capacity = DEFAULT_NAVIGATION_TAB_CAPACITY;
  const isDefault =
    hidden.length === 0 && order.every((tab, index) => tab === NAVIGATION_TAB_ORDER[index]);

  return (
    <SettingsPage>
      <Note>
        {m(
          msg(
            "The bottom bar shows the first three enabled sections alongside Settings. Remaining sections appear at the top of Settings. Hidden sections appear only here. Settings always stays last. Saved on this device.",
          ),
        )}
      </Note>
      <GroupedSection title={m(msg("Tab order"))}>
        {order.map((tab, index) => {
          const isHidden = hidden.includes(tab);
          const enabledIndex = enabled.indexOf(tab);
          const status = isHidden
            ? m(msg({ context: "navigation tab visibility status" })`Hidden`)
            : enabledIndex >= 0 && enabledIndex < capacity
              ? m(msg`Tab ${{ position: enabledIndex + 1 }}`)
              : m(msg("In Settings"));
          return (
            <View
              key={tab}
              layout={{
                flexDirection: "row",
                alignItems: "center",
                gap: 10,
                minHeight: 56,
                paddingLeft: 18,
                paddingRight: 14,
                paddingTop: 10,
                paddingBottom: 10,
              }}
            >
              <Icon
                name={NAVIGATION_TAB_ICONS[tab]}
                size={20}
                color={isHidden ? theme.tertiary : theme.icon}
              />
              <View layout={{ flex: 1, gap: 2 }}>
                <Text
                  fontSize={16}
                  color={isHidden ? theme.secondary : theme.foreground}
                  numberOfLines={1}
                  iosRenderer="core-text"
                >
                  {m(NAVIGATION_TAB_SETTINGS_LABELS[tab])}
                </Text>
                <Text
                  fontSize={12}
                  color={theme.secondary}
                  numberOfLines={1}
                  iosRenderer="core-text"
                >
                  {status}
                </Text>
              </View>
              <IconActionButton
                icon={isHidden ? "eye.slash" : "eye"}
                onPress={() => {
                  void savePreferences({
                    hiddenNavigationTabs: toggleNavigationTabVisibility(
                      preferences.hiddenNavigationTabs,
                      tab,
                    ),
                  });
                }}
              />
              <IconActionButton
                icon="arrow.up"
                disabled={index === 0}
                onPress={() => {
                  void savePreferences({
                    navigationTabOrder: moveNavigationTab(order, tab, index - 1),
                  });
                }}
              />
              <IconActionButton
                icon="arrow.down"
                disabled={index === order.length - 1}
                onPress={() => {
                  void savePreferences({
                    navigationTabOrder: moveNavigationTab(order, tab, index + 1),
                  });
                }}
              />
            </View>
          );
        })}
      </GroupedSection>
      <Button
        label={m(msg("Reset tabs"))}
        tone="secondary"
        disabled={isDefault}
        onPress={() => {
          void savePreferences({ navigationTabOrder: [], hiddenNavigationTabs: [] });
        }}
      />
    </SettingsPage>
  );
}
