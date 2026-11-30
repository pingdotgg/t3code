import { msg, T, useGT, useMessages, Var } from "gt-react-native";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { DEFAULT_FOLLOW_UP_BEHAVIOR, type FollowUpBehavior } from "../../lib/followUpBehavior";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { ListChoiceRow as SettingsChoiceRow } from "../../components/ui/ListChoiceRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsScreen } from "./components/SettingsScreen";

const FOLLOW_UP_OPTIONS: ReadonlyArray<{
  readonly behavior: FollowUpBehavior;
  readonly label: string;
  readonly description: string;
}> = [
  {
    behavior: "queue",
    label: msg("Queue", { $context: "verb, follow-up behavior" }),
    description: msg("Your message waits and runs after the current turn finishes."),
  },
  {
    behavior: "steer",
    label: msg("Steer", { $context: "verb, follow-up behavior" }),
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
  const commitQuickPrompt = () => {
    if (draftQuickPrompt === null) return;
    const next = draftQuickPrompt.trim();
    setDraftQuickPrompt(null);
    if (next !== savedQuickPrompt) void savePreferences({ quickPrompt: next });
  };

  const content = (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      showsVerticalScrollIndicator={false}
      className="flex-1"
      contentContainerClassName="gap-3 px-5 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
    >
      <SettingsSection title={gt("While the agent is running")}>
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
          keyboard, hold <Var>{Platform.OS === "android" ? "Ctrl" : "Command"}</Var> while sending.
        </T>
      </Text>
      <SettingsSection title={gt("Quick prompt")}>
        <View className="p-4">
          <AppTextInput
            accessibilityLabel={gt("Quick prompt")}
            className="min-h-11 rounded-xl border-continuous bg-card px-3 text-base text-foreground"
            value={draftQuickPrompt ?? savedQuickPrompt}
            placeholder={gt("e.g. where are we at?")}
            onChangeText={setDraftQuickPrompt}
            onBlur={commitQuickPrompt}
            onSubmitEditing={commitQuickPrompt}
            returnKeyType="done"
            editable={preferencesReady}
          />
        </View>
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">
        <T>
          Shown in the empty composer after a turn, even while the agent is working. Tap the insert
          button beside send to fill it in. Clear the field to turn it off.
        </T>
      </Text>
    </ScrollView>
  );

  return <SettingsScreen title={gt("Chat")}>{content}</SettingsScreen>;
}
