import type { BotProfile, EnvironmentId } from "@t3tools/contracts";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { botPlatformEnvironment } from "../../state/botPlatform";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "../settings/components/SettingsSection";
import { BotAvatar } from "./BotAvatar";
import { botModelLabel, botModelOptions } from "./bot-engines.logic";
import { botCommandError } from "./use-bot-platform";

const COMMAND_OPTIONS = { reportFailure: false } as const;

/** Who the bot is, and the settings people change most: pin, primary, instructions. */
export function BotIdentitySection(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotProfile;
}) {
  const setPrefs = useAtomCommand(botPlatformEnvironment.botsSetRosterPrefs, COMMAND_OPTIONS);
  const setPrimary = useAtomCommand(botPlatformEnvironment.botsSetPrimary, COMMAND_OPTIONS);
  const update = useAtomCommand(botPlatformEnvironment.botsUpdate, COMMAND_OPTIONS);
  const [instructions, setInstructions] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { bot, environmentId } = props;
  const modelLabel =
    botModelLabel(
      bot.modelSelection,
      botModelOptions(useEnvironmentServerConfig(environmentId)?.providers),
    ) ?? "Default (Claude Haiku)";
  const report = (result: Parameters<typeof botCommandError>[0]) => {
    setBusy(false);
    setError(botCommandError(result));
    return result._tag === "Success";
  };
  const saveInstructions = async () => {
    if (instructions === null) return;
    setBusy(true);
    const result = await update({
      environmentId,
      input: { botId: bot.id, instructions: instructions.trim() },
    });
    if (report(result)) setInstructions(null);
  };
  return (
    <View className="gap-4">
      <View className="flex-row items-center gap-4 px-1">
        <BotAvatar avatar={bot.avatar} size={64} primary={bot.isPrimary} />
        <View className="min-w-0 flex-1 gap-1">
          <Text className="font-t3-bold text-lg text-foreground" numberOfLines={2}>
            {bot.name}
          </Text>
          {bot.description.trim().length > 0 ? (
            <Text className="text-sm text-foreground-muted" numberOfLines={3}>
              {bot.description.trim()}
            </Text>
          ) : null}
          <Text
            className="text-xs text-foreground-muted"
            numberOfLines={1}
            accessibilityLabel={`Model: ${modelLabel}`}
          >
            {modelLabel}
          </Text>
        </View>
      </View>
      <SettingsSection>
        <ListToggleRow
          label={"Pinned"}
          value={bot.pinnedAt !== null}
          disabled={busy}
          onValueChange={(pinned) => {
            setBusy(true);
            void setPrefs({ environmentId, input: { prefs: [{ botId: bot.id, pinned }] } }).then(
              report,
            );
          }}
        />
        <View className="border-t border-border-subtle">
          <ListToggleRow
            label={"Primary bot"}
            description={"The bot new chats and shortcuts go to."}
            value={bot.isPrimary}
            // The platform always has one primary: choosing another bot moves it.
            disabled={busy || bot.isPrimary}
            onValueChange={(primary) => {
              if (!primary) return;
              setBusy(true);
              void setPrimary({ environmentId, input: { botId: bot.id } }).then(report);
            }}
          />
        </View>
      </SettingsSection>
      <SettingsSection title={"Instructions"}>
        <View className="gap-2 p-3">
          <TextInput
            accessibilityLabel={"Instructions"}
            placeholder={"How this bot should behave"}
            value={instructions ?? bot.instructions}
            onChangeText={setInstructions}
            editable={!busy}
            multiline
            className="min-h-24"
            textAlignVertical="top"
          />
          {instructions !== null && instructions.trim() !== bot.instructions.trim() ? (
            <Button
              label={"Save instructions"}
              tone="primary"
              size="compact"
              loading={busy}
              disabled={busy}
              onPress={() => void saveInstructions()}
            />
          ) : null}
        </View>
      </SettingsSection>
      {error === null ? null : (
        <Text accessibilityRole="alert" className="px-1 text-sm text-danger-foreground">
          {error}
        </Text>
      )}
    </View>
  );
}
