import { msg, useGT, useMessages, type Msg } from "gt-react-native";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { Platform } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import {
  DEFAULT_COMPOSER_ENTER_BEHAVIOR,
  type ComposerEnterBehavior,
} from "../../lib/composerEnterBehavior";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSelectRow } from "./components/SettingsSelectRow";

const SEND_MODIFIER = Platform.OS === "android" ? "Ctrl" : "Command";

const ENTER_BEHAVIOR_OPTIONS: ReadonlyArray<{
  readonly behavior: ComposerEnterBehavior;
  readonly label: string;
  readonly description: string | Msg;
}> = [
  {
    behavior: "send",
    label: msg("Send message"),
    description: msg`${{ shiftReturn: "Shift-Return" }} adds a line.`,
  },
  {
    behavior: "send-single-line",
    label: msg("Send if one line"),
    description: msg`After a line break, ${{ sendKeys: `${SEND_MODIFIER}-Return` }} sends.`,
  },
  {
    behavior: "newline",
    label: msg("Insert new line"),
    description: msg`${{ sendKeys: `${SEND_MODIFIER}-Return` }} sends.`,
  },
];

export function SettingsKeyboardRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferencesReady = AsyncResult.isSuccess(preferencesResult) && !preferencesResult.waiting;
  const selectedBehavior = AsyncResult.isSuccess(preferencesResult)
    ? (preferencesResult.value.composerEnterBehavior ?? DEFAULT_COMPOSER_ENTER_BEHAVIOR)
    : null;
  const selectedOption = ENTER_BEHAVIOR_OPTIONS.find(
    ({ behavior }) => behavior === selectedBehavior,
  );

  return (
    <SettingsScreen title={gt`Keyboard`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-3 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection
          footer={gt`Applies to the composer when a hardware keyboard is connected.`}
        >
          <SettingsSelectRow
            label={gt`Return key`}
            value={selectedOption === undefined ? "" : m(selectedOption.label)}
            actions={
              preferencesReady
                ? ENTER_BEHAVIOR_OPTIONS.map((option) => ({
                    id: option.behavior,
                    title: m(option.label),
                    subtitle: m(option.description),
                    state: option === selectedOption ? "on" : "off",
                  }))
                : []
            }
            onSelect={(id) => {
              const option = ENTER_BEHAVIOR_OPTIONS.find(({ behavior }) => behavior === id);
              if (option) void savePreferences({ composerEnterBehavior: option.behavior });
            }}
          />
        </SettingsSection>
        <SettingsSection>
          <SettingsRow
            icon="keyboard"
            label={gt`Keyboard shortcuts`}
            target="SettingsKeyboardShortcuts"
          />
        </SettingsSection>
      </ScrollView>
    </SettingsScreen>
  );
}
