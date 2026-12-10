import { useAtomValue } from "@effect/atom-react";
import {
  chooseThreadPullAction,
  DEFAULT_THREAD_PULL_SETTINGS,
  describeThreadPullSnooze,
  THREAD_PULL_ACTION_IDS,
  THREAD_PULL_DIRECTION_NAMES,
  THREAD_PULL_DIRECTIONS,
  threadPullSlotName,
  threadPullSnoozeChoices,
  usesThreadPullSnooze,
  type ThreadPullDirection,
  type ThreadPullSettings,
} from "@t3tools/client-runtime/thread-pull-settings";
import { snoozePresetId } from "@t3tools/client-runtime/state/thread-settled";
import { AsyncResult } from "effect/reactivity";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { environmentServerConfigsAtom } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

const DIRECTION_ICONS = {
  left: "arrow.up.left",
  up: "arrow.up",
  right: "arrow.up.right",
} as const satisfies Record<ThreadPullDirection, string>;

export function SettingsPullActionsRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const configs = useAtomValue(environmentServerConfigsAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const [now] = useState(() => new Date());
  const ready = AsyncResult.isSuccess(preferencesResult) && !preferencesResult.waiting;
  const settings = AsyncResult.isSuccess(preferencesResult)
    ? (preferencesResult.value.threadPull ?? DEFAULT_THREAD_PULL_SETTINGS)
    : DEFAULT_THREAD_PULL_SETTINGS;
  const update = (change: (current: ThreadPullSettings) => ThreadPullSettings) => {
    void savePreferences({
      transform: (current) => ({
        threadPull: change(current.threadPull ?? DEFAULT_THREAD_PULL_SETTINGS),
      }),
    });
  };
  const presets =
    configs.size > 0
      ? [...configs.values()].flatMap((config) => config.settings.snoozePresets)
      : undefined;
  const snoozeChoices = threadPullSnoozeChoices(presets, settings.snooze).map((setting) => ({
    setting,
    ...describeThreadPullSnooze(setting, now, m),
  }));
  const chosenSnoozeId = snoozePresetId(settings.snooze);
  const chosenSnooze = snoozeChoices.find((choice) => choice.id === chosenSnoozeId);

  return (
    <SettingsScreen title={gt({ context: "settings page title" })`Pull actions`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection>
          <SettingsSwitchRow
            label={gt({ context: "settings toggle for pull actions" })`Pull actions`}
            value={settings.enabled}
            disabled={!ready}
            onValueChange={(enabled) => {
              update((current) => ({ ...current, enabled }));
            }}
          />
        </SettingsSection>
        {settings.enabled ? (
          <SettingsSection
            title={gt({
              context: "settings section for the pull bar's three directions",
            })`Directions`}
            footer={gt`Pull past the end of a thread, then lean toward an action and let go.`}
          >
            {THREAD_PULL_DIRECTIONS.map((direction) => (
              <Menu
                key={direction}
                title={m(THREAD_PULL_DIRECTION_NAMES[direction])}
                actions={THREAD_PULL_ACTION_IDS.map((action) => ({
                  id: action,
                  title: threadPullSlotName(action, m),
                  state: settings[direction] === action ? ("on" as const) : ("off" as const),
                }))}
                onPressAction={({ nativeEvent }) => {
                  const action = THREAD_PULL_ACTION_IDS.find(
                    (choice) => choice === nativeEvent.event,
                  );
                  if (action === undefined) return;
                  update((current) => chooseThreadPullAction(current, direction, action));
                }}
              >
                <SettingsRow
                  disabled={!ready}
                  icon={DIRECTION_ICONS[direction]}
                  label={m(THREAD_PULL_DIRECTION_NAMES[direction])}
                  valuePosition="trailing"
                  value={threadPullSlotName(settings[direction], m)}
                />
              </Menu>
            ))}
          </SettingsSection>
        ) : null}
        {settings.enabled && usesThreadPullSnooze(settings) ? (
          <SettingsSection>
            <Menu
              title={gt`Snooze until`}
              actions={snoozeChoices.map((choice) => ({
                id: choice.id,
                title: choice.label,
                subtitle: choice.time,
                state: choice.id === chosenSnoozeId ? ("on" as const) : ("off" as const),
              }))}
              onPressAction={({ nativeEvent }) => {
                const choice = snoozeChoices.find((item) => item.id === nativeEvent.event);
                if (choice === undefined) return;
                update((current) => ({ ...current, snooze: choice.setting }));
              }}
            >
              <SettingsRow
                disabled={!ready}
                icon="clock"
                label={gt`Snooze until`}
                valuePosition="trailing"
                value={chosenSnooze?.summary}
              />
            </Menu>
          </SettingsSection>
        ) : null}
      </ScrollView>
    </SettingsScreen>
  );
}
