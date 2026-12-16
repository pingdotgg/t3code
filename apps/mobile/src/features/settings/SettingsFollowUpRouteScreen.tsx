import { msg, useGT, useMessages, type Msg } from "gt-react-native";
import {
  AuthSettingsWriteScope,
  isManagedSettingPath,
  resolvePromptSuggestionPreference,
  type PromptSuggestionPreference,
} from "@t3tools/contracts";
import { useState } from "react";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { DEFAULT_FOLLOW_UP_BEHAVIOR, type FollowUpBehavior } from "../../lib/followUpBehavior";
import {
  mobilePreferencesAtom,
  resizeImageAttachmentsFromPreferences,
  saveMobilePreferences,
} from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { ListChoiceRow as SettingsChoiceRow } from "../../components/ui/ListChoiceRow";
import { SettingsSection } from "./components/SettingsSection";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { useEnvironments, type EnvironmentPresentation } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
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
  const t = useUiTranslation();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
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
      <PromptSuggestionSettingsSections />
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
          {t(
            "Long-press the send button to use the other option for a single message. With a hardware keyboard, hold {key} while sending.",
            { key: Platform.OS === "android" ? "Ctrl" : "Command" },
          )}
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

  return <SettingsScreen title={t("Chat")}>{content}</SettingsScreen>;
}

function PromptSuggestionSettingsSections() {
  const gt = useGT();
  const { environments } = useEnvironments();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const save = useAtomCommand(saveMobilePreferences);
  const ready = AsyncResult.isSuccess(preferences) && !preferences.waiting;
  const showPredictedMessages = ready && preferences.value.showPredictedMessages === true;
  const connected = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" && environment.serverConfig !== null,
  );
  const supported = connected.filter(
    ({ serverConfig }) => serverConfig?.promptSuggestionSettings === true,
  );

  const writable = useEnvironmentsWithScope(supported, AuthSettingsWriteScope);
  const needsDevicePreference =
    supported.length === 0 ||
    supported.length !== connected.length ||
    supported.some(
      ({ environmentId, serverConfig }) =>
        !writable.has(environmentId) &&
        serverConfig?.settings.promptSuggestionPreference === undefined,
    );

  return (
    <>
      {supported.map((environment) => (
        <PromptSuggestionEnvironmentSection
          key={environment.environmentId}
          environment={environment}
          showEnvironment={connected.length > 1}
          showPredictedMessages={showPredictedMessages}
          preferencesReady={ready}
        />
      ))}
      {needsDevicePreference && (
        <SettingsSection title={gt`Composer`}>
          <ListToggleRow
            label={gt`Show predicted messages`}
            description={gt`Uses your text generation model and counts toward its usage when an environment follows this device's preferences.`}
            disabled={!ready}
            value={showPredictedMessages}
            onValueChange={(value) => save({ showPredictedMessages: value })}
          />
        </SettingsSection>
      )}
    </>
  );
}

function PromptSuggestionEnvironmentSection({
  environment,
  showEnvironment,
  showPredictedMessages,
  preferencesReady,
}: {
  readonly environment: EnvironmentPresentation;
  readonly showEnvironment: boolean;
  readonly showPredictedMessages: boolean;
  readonly preferencesReady: boolean;
}) {
  const gt = useGT();
  const { environmentId, label, serverConfig } = environment;
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const update = useAtomCommand(serverEnvironment.updateSettings);
  const [saving, setSaving] = useState(false);
  if (!serverConfig) return null;
  const { settings, managedPolicy } = serverConfig;
  const managed = isManagedSettingPath(managedPolicy, "promptSuggestionPreference");
  const disabled =
    managed || !canWrite || saving || (!settings.promptSuggestionPreference && !preferencesReady);
  const preference = resolvePromptSuggestionPreference(settings, showPredictedMessages);
  const supportsFallback = serverConfig.promptSuggestionFallback === true;
  const nativeManaged =
    (supportsFallback || preference.source === "native") &&
    isManagedSettingPath(managedPolicy, "promptSuggestionsEnabled");

  const save = (change: Partial<PromptSuggestionPreference>) => {
    if (disabled) return;
    setSaving(true);
    void update({
      environmentId,
      input: {
        patch: {
          promptSuggestionPreference: { ...change, legacyModelEnabled: showPredictedMessages },
        },
      },
    }).finally(() => setSaving(false));
  };

  return (
    <SettingsSection title={showEnvironment ? gt`Composer · ${{ label }}` : gt`Composer`}>
      <ListToggleRow
        label={gt`Suggest next prompt`}
        description={
          managed
            ? gt`Managed by ${{ organization: managedPolicy?.organization ?? "" }}.`
            : nativeManaged
              ? gt`Native suggestions are managed by ${{ organization: managedPolicy?.organization ?? "" }}.`
              : supportsFallback
                ? gt`Show a suggestion in the empty composer after a turn. Try the other source if the preferred one cannot give a suggestion.`
                : gt`Show a suggestion in the empty composer after a turn.`
        }
        disabled={disabled || (!supportsFallback && nativeManaged)}
        value={preference.enabled}
        onValueChange={(enabled) => save({ enabled })}
      />
      <SettingsChoiceRow
        label={supportsFallback ? gt`Native suggestions first` : gt`Native suggestions`}
        description={
          supportsFallback
            ? gt`Native suggestions may use plan quota even when the text generation model is preferred. Native suggestions require Codex 0.165 or later when using Codex.`
            : gt`Native suggestions use an extra cached request on your plan. Requires Codex 0.165 or later.`
        }
        selected={preference.source === "native"}
        disabled={disabled}
        separated
        onPress={() => save({ source: "native" })}
      />
      <SettingsChoiceRow
        label={supportsFallback ? gt`Text generation model first` : gt`Text generation model`}
        description={gt`Model suggestions use your text generation model and count toward its usage.`}
        selected={preference.source === "text-generation"}
        disabled={disabled}
        separated
        onPress={() => save({ source: "text-generation" })}
      />
      <Text className="px-4 pb-3 text-sm text-foreground-muted">
        {gt`Restart running Claude sessions after changing suggestion settings. Until restarted, those sessions may still request native suggestions.`}
      </Text>
    </SettingsSection>
  );
}
