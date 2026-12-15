import { msg, T, useGT, useMessages, Var, type Msg } from "gt-react-native";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { DEFAULT_FOLLOW_UP_BEHAVIOR, type FollowUpBehavior } from "../../lib/followUpBehavior";
import {
  mobilePreferencesAtom,
  resizeImageAttachmentsFromPreferences,
  saveMobilePreferences,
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

export function SettingsFollowUpRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferencesReady = AsyncResult.isSuccess(preferencesResult) && !preferencesResult.waiting;
  const selectedBehavior = AsyncResult.isSuccess(preferencesResult)
    ? (preferencesResult.value.followUpBehavior ?? DEFAULT_FOLLOW_UP_BEHAVIOR)
    : null;
  const savedQuickPrompt = AsyncResult.isSuccess(preferencesResult)
    ? (preferencesResult.value.quickPrompt ?? "")
    : "";
  const [draftQuickPrompt, setDraftQuickPrompt] = useState<string | null>(null);
  const pendingQuickPromptRef = useRef<string | null>(null);
  const handleQuickPromptChange = (text: string) => {
    pendingQuickPromptRef.current = text;
    setDraftQuickPrompt(text);
  };
  const commitQuickPrompt = () => {
    const pending = pendingQuickPromptRef.current;
    if (pending === null) return;
    pendingQuickPromptRef.current = null;
    setDraftQuickPrompt(null);
    const next = pending.trim();
    if (next !== savedQuickPrompt) void savePreferences({ quickPrompt: next });
  };
  const flushQuickPromptOnUnmount = useEffectEvent(() => {
    const pending = pendingQuickPromptRef.current;
    if (pending === null) return;
    pendingQuickPromptRef.current = null;
    const next = pending.trim();
    if (next !== savedQuickPrompt) void savePreferences({ quickPrompt: next });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- flushes an edited quick prompt to preferences when leaving the screen without blurring first
  useEffect(() => () => flushQuickPromptOnUnmount(), []);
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
      <View className="gap-3">
        <SettingsSection title={gt`Quick prompt`}>
          <View className="p-4">
            <AppTextInput
              accessibilityLabel={gt`Quick prompt`}
              className="min-h-11 rounded-xl border-continuous bg-card px-3 text-base text-foreground"
              value={draftQuickPrompt ?? savedQuickPrompt}
              placeholder={gt`e.g. where are we at?`}
              onChangeText={handleQuickPromptChange}
              onBlur={commitQuickPrompt}
              onSubmitEditing={commitQuickPrompt}
              returnKeyType="done"
              editable={preferencesReady}
            />
          </View>
        </SettingsSection>
        <Text className="px-2 text-sm text-foreground-muted">
          <T>
            Shown in the empty composer after a turn, even while the agent is working. Tap the
            insert button beside send to fill it in. Clear the field to turn it off.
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
