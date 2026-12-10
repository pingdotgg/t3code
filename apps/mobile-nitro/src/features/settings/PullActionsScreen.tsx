import { useAtomValue } from "@effect/atom-react";
import { snoozePresetId } from "@t3tools/client-runtime/state/thread-settled";
import {
  chooseThreadPullAction,
  describeThreadPullSnooze,
  THREAD_PULL_ACTION_IDS,
  THREAD_PULL_DIRECTION_NAMES,
  THREAD_PULL_DIRECTIONS,
  threadPullSlotName,
  threadPullSnoozeChoices,
  usesThreadPullSnooze,
  type ThreadPullActionId,
  type ThreadPullDirection,
} from "@t3tools/client-runtime/thread-pull-settings";
import { msg } from "gt-i18n";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import {
  preferencesAtom,
  preferencesLoadedAtom,
  readPreferences,
  savePreferences,
} from "../../state/preferences.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { MenuRow, SettingsPage, ToggleRow } from "./controls.tsx";

const DIRECTION_ICONS = {
  left: "arrow.up.left",
  up: "arrow.up",
  right: "arrow.up.right",
} as const satisfies Record<ThreadPullDirection, string>;

export function PullActionsScreen() {
  const m = useMessages();
  const settings = useAtomValue(preferencesAtom, (preferences) => preferences.threadPull);
  const preferencesLoaded = useAtomValue(preferencesLoadedAtom);
  const configs = useAtomValue(environmentServerConfigsAtom);
  const [now] = useState(() => new Date());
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
  const choose = (direction: ThreadPullDirection, action: ThreadPullActionId) =>
    void savePreferences({
      threadPull: chooseThreadPullAction(readPreferences().threadPull, direction, action),
    });
  return (
    <SettingsPage>
      <GroupedSection>
        <ToggleRow
          title={m(msg({ context: "settings toggle for pull actions" })`Pull actions`)}
          value={settings.enabled}
          disabled={!preferencesLoaded}
          onChange={(enabled) =>
            void savePreferences({
              threadPull: { ...readPreferences().threadPull, enabled },
            })
          }
        />
      </GroupedSection>
      {settings.enabled ? (
        <GroupedSection
          title={m(
            msg({ context: "settings section for the pull bar's three directions" })`Directions`,
          )}
          footer={m(msg("Pull past the end of a thread, then lean toward an action and let go."))}
        >
          {THREAD_PULL_DIRECTIONS.map((direction) => (
            <MenuRow
              key={direction}
              icon={DIRECTION_ICONS[direction]}
              label={m(THREAD_PULL_DIRECTION_NAMES[direction])}
              value={threadPullSlotName(settings[direction], m)}
              items={THREAD_PULL_ACTION_IDS.map((action) => ({
                id: action,
                title: threadPullSlotName(action, m),
                group: "",
                on: settings[direction] === action,
              }))}
              onSelect={(id) => {
                const action = THREAD_PULL_ACTION_IDS.find((choice) => choice === id);
                if (action !== undefined) choose(direction, action);
              }}
            />
          ))}
        </GroupedSection>
      ) : null}
      {settings.enabled && usesThreadPullSnooze(settings) ? (
        <GroupedSection>
          <MenuRow
            icon="clock"
            label={m(msg("Snooze until"))}
            value={chosenSnooze?.summary ?? ""}
            items={snoozeChoices.map((choice) => ({
              id: choice.id,
              title: choice.label,
              ...(choice.time === undefined ? {} : { subtitle: choice.time }),
              group: "",
              on: choice.id === chosenSnoozeId,
            }))}
            onSelect={(id) => {
              const choice = snoozeChoices.find((item) => item.id === id);
              if (choice === undefined) return;
              void savePreferences({
                threadPull: { ...readPreferences().threadPull, snooze: choice.setting },
              });
            }}
          />
        </GroupedSection>
      ) : null}
    </SettingsPage>
  );
}
