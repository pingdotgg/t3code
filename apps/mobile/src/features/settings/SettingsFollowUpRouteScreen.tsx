import { msg, T, useGT, useMessages, Var, type Msg } from "gt-react-native";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useAtomValue } from "@effect/atom-react";
import type { ScreenReaderAnnouncements } from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { DEFAULT_FOLLOW_UP_BEHAVIOR, type FollowUpBehavior } from "../../lib/followUpBehavior";
import {
  mobilePreferencesAtom,
  resizeImageAttachmentsFromPreferences,
  saveMobilePreferences,
  showSkillsInSlashMenuAtom,
  screenReaderAnnouncementsAtom,
} from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { ListChoiceRow as SettingsChoiceRow } from "../../components/ui/ListChoiceRow";
import { SettingsSection } from "./components/SettingsSection";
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
    description: msg("Your message waits and runs after the current turn finishes."),
  },
  {
    behavior: "steer",
    label: msg({ context: "verb, follow-up behavior" })`Steer`,
    description: msg("Your message reaches the agent right away, changing what it is working on."),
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
      <View className="gap-3">
        <SettingsSection title={gt`While the agent is running`}>
          {FOLLOW_UP_OPTIONS.map((option, index) => (
            <SettingsChoiceRow
              key={option.behavior}
              label={m(option.label)}
              description={m(option.description)}
              selected={selectedBehavior === option.behavior}
              separated={index > 0}
              disabled={!preferencesReady}
              onPress={() => {
                void savePreferences({ followUpBehavior: option.behavior });
              }}
            />
          ))}
        </SettingsSection>
        <Text className="px-2 text-sm text-foreground-muted">
          <T>
            Long-press the send button to use the other option for a single message. With a hardware
            keyboard, hold <Var>{Platform.OS === "android" ? "Ctrl" : "Command"}</Var> while
            sending.
          </T>
        </Text>
      </View>
      <SettingsSection title={gt`Opening threads`}>
        <SettingsSwitchRow
          label={gt`Open threads at your last message`}
          subtitle={gt`Show your last message at the top with the reply below it, instead of jumping to the end.`}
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
          label={gt`Resize image attachments`}
          subtitle={gt`Scale attached images to at most 2000px on the longest edge. Turn off to keep original dimensions up to 10 MB; some providers reject oversized images in long threads.`}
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
        {SCREEN_READER_OPTIONS.map((option, index) => (
          <SettingsChoiceRow
            key={option.level}
            label={m(option.label)}
            selected={screenReaderAnnouncements === option.level}
            separated={index > 0}
            disabled={!preferencesReady}
            onPress={() => {
              void savePreferences({ screenReaderAnnouncements: option.level });
            }}
          />
        ))}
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
