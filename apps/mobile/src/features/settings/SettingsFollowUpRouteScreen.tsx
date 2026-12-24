import { msg, useGT, useMessages, type Msg } from "gt-react-native";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useAtomValue } from "@effect/atom-react";
import type { ScreenReaderAnnouncements } from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { Platform } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { DEFAULT_FOLLOW_UP_BEHAVIOR, type FollowUpBehavior } from "../../lib/followUpBehavior";
import {
  mobilePreferencesAtom,
  resizeImageAttachmentsFromPreferences,
  saveMobilePreferences,
  showSkillsInSlashMenuAtom,
  screenReaderAnnouncementsAtom,
} from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { SettingsScreen } from "./components/SettingsScreen";

const FOLLOW_UP_OPTIONS: ReadonlyArray<{
  readonly behavior: FollowUpBehavior;
  readonly label: string | Msg;
  readonly description: string;
}> = [
  {
    behavior: "queue",
    label: msg({ context: "verb, follow-up behavior" })`Queue`,
    description: msg("Runs after the current turn."),
  },
  {
    behavior: "steer",
    label: msg({ context: "verb, follow-up behavior" })`Steer`,
    description: msg("Reaches the agent right away."),
  },
];

const SCREEN_READER_OPTIONS: ReadonlyArray<{
  readonly level: ScreenReaderAnnouncements;
  readonly label: string;
}> = [
  { level: "status", label: msg("Status only") },
  { level: "messages", label: msg("Status and messages") },
  { level: "everything", label: msg("Everything") },
];

export function SettingsFollowUpRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const showSkillsInSlashMenu = useAtomValue(showSkillsInSlashMenuAtom);
  const screenReaderAnnouncements = useAtomValue(screenReaderAnnouncementsAtom);
  const preferencesReady = AsyncResult.isSuccess(preferencesResult) && !preferencesResult.waiting;
  const selectedBehavior = AsyncResult.isSuccess(preferencesResult)
    ? (preferencesResult.value.followUpBehavior ?? DEFAULT_FOLLOW_UP_BEHAVIOR)
    : null;
  const selectedOption = FOLLOW_UP_OPTIONS.find(({ behavior }) => behavior === selectedBehavior);
  const streamingHapticsEnabled = AsyncResult.isSuccess(preferencesResult)
    ? preferencesResult.value.streamingHapticsEnabled === true
    : false;
  const openThreadsAtLastUserMessage = AsyncResult.isSuccess(preferencesResult)
    ? preferencesResult.value.openThreadsAtLastUserMessage === true
    : false;
  const resizeImageAttachments = AsyncResult.isSuccess(preferencesResult)
    ? resizeImageAttachmentsFromPreferences(preferencesResult.value)
    : true;

  const content = (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      showsVerticalScrollIndicator={false}
      className="flex-1"
      contentContainerClassName="gap-6 px-5 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
    >
      <SettingsSection
        title={gt`While the agent is running`}
        footer={gt`Long-press send to use the other option once, or hold ${{ modifier: Platform.OS === "android" ? "Ctrl" : "Command" }} on a keyboard.`}
      >
        <SettingsSelectRow
          label={gt`Your messages`}
          value={selectedOption === undefined ? "" : m(selectedOption.label)}
          actions={
            preferencesReady
              ? FOLLOW_UP_OPTIONS.map((option) => ({
                  id: option.behavior,
                  title: m(option.label),
                  subtitle: m(option.description),
                  state: option === selectedOption ? "on" : "off",
                }))
              : []
          }
          onSelect={(id) => {
            const option = FOLLOW_UP_OPTIONS.find(({ behavior }) => behavior === id);
            if (option) void savePreferences({ followUpBehavior: option.behavior });
          }}
        />
      </SettingsSection>
      <SettingsSection title={gt`Opening threads`}>
        <SettingsSwitchRow
          label={gt`Open at your last message`}
          subtitle={gt`Instead of the end of the thread.`}
          value={openThreadsAtLastUserMessage}
          disabled={!preferencesReady}
          onValueChange={(value) => {
            void savePreferences({ openThreadsAtLastUserMessage: value });
          }}
        />
      </SettingsSection>
      <SettingsSection
        title={gt`Slash menu`}
        footer={gt`Skills always appear when you type ${{ trigger: "$" }}.`}
      >
        <SettingsSwitchRow
          label={gt`Show skills`}
          value={showSkillsInSlashMenu}
          disabled={!preferencesReady}
          onValueChange={(value) => {
            void savePreferences({ showSkillsInSlashMenu: value });
          }}
        />
      </SettingsSection>
      <SettingsSection title={gt`Attachments`}>
        <SettingsSwitchRow
          label={gt`Resize images to 2000px`}
          subtitle={gt`Some providers reject large ones.`}
          value={resizeImageAttachments}
          disabled={!preferencesReady}
          onValueChange={(value) => {
            void savePreferences({ resizeImageAttachments: value });
          }}
        />
      </SettingsSection>
      <SettingsSection
        title={gt`Screen reader`}
        footer={gt`Status says when a turn starts, needs you, or ends. Everything also reads each step.`}
      >
        <SettingsSelectRow
          label={gt`Announce`}
          value={m(
            SCREEN_READER_OPTIONS.find(({ level }) => level === screenReaderAnnouncements)?.label ??
              "",
          )}
          actions={
            preferencesReady
              ? SCREEN_READER_OPTIONS.map(({ level, label }) => ({
                  id: level,
                  title: m(label),
                  state: level === screenReaderAnnouncements ? "on" : "off",
                }))
              : []
          }
          onSelect={(id) => {
            const option = SCREEN_READER_OPTIONS.find(({ level }) => level === id);
            if (option) void savePreferences({ screenReaderAnnouncements: option.level });
          }}
        />
      </SettingsSection>
      <SettingsSection title={gt({ context: "settings section for haptic feedback" })`Feedback`}>
        <SettingsSwitchRow
          label={gt`Streaming haptics`}
          subtitle={gt`Vibrate while replies stream in.`}
          value={streamingHapticsEnabled}
          disabled={!preferencesReady}
          onValueChange={(value) => {
            void savePreferences({ streamingHapticsEnabled: value });
          }}
        />
      </SettingsSection>
    </ScrollView>
  );

  return <SettingsScreen title={gt`Chat`}>{content}</SettingsScreen>;
}
