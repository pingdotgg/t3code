import type { BotProfile, EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { confirm } from "../../components/ui/Dialog";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { botPlatformEnvironment } from "../../state/botPlatform";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "../settings/components/SettingsSection";
import { BotAvatar } from "./BotAvatar";
import { BOT_ENGINE_OPTIONS, botEngineOf } from "./bot-engines";
import { botCommandError } from "./use-bot-platform";

const COMMAND_OPTIONS = { reportFailure: false } as const;

/** Who the bot is, and the settings people change most: pin, primary, instructions, delete. */
export function BotIdentitySection(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotProfile;
  readonly onDeleted: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const setPrefs = useAtomCommand(botPlatformEnvironment.botsSetRosterPrefs, COMMAND_OPTIONS);
  const setPrimary = useAtomCommand(botPlatformEnvironment.botsSetPrimary, COMMAND_OPTIONS);
  const update = useAtomCommand(botPlatformEnvironment.botsUpdate, COMMAND_OPTIONS);
  const remove = useAtomCommand(botPlatformEnvironment.botsDelete, COMMAND_OPTIONS);
  const [instructions, setInstructions] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { bot, environmentId } = props;
  const engine = BOT_ENGINE_OPTIONS.find(
    (option) => option.value === botEngineOf(bot.modelSelection),
  );
  const report = (result: Parameters<typeof botCommandError>[0]) => {
    setBusy(false);
    setError(botCommandError(result, m));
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
  const deleteBot = () =>
    confirm({
      title: gt("Delete {name}?", { name: bot.name }),
      message: gt("It leaves your bot list. Its past chats stay in your threads."),
      confirmText: gt("Delete"),
      destructive: true,
      onConfirm: () => {
        setBusy(true);
        void remove({ environmentId, input: { botId: bot.id } }).then((result) => {
          if (report(result)) props.onDeleted();
        });
      },
    });
  return (
    <View className="gap-4">
      <View className="flex-row items-center gap-4 px-1">
        <BotAvatar avatar={bot.avatar} size={64} primary={bot.isPrimary} />
        <View className="min-w-0 flex-1 gap-1">
          <Text className="font-t3-bold text-lg text-foreground" numberOfLines={2}>
            {bot.name}
          </Text>
          <Text className="text-sm text-foreground-muted" numberOfLines={3}>
            {bot.description.trim() ||
              (engine?.translated ? m(engine.label) : (engine?.label ?? ""))}
          </Text>
        </View>
      </View>
      <SettingsSection>
        <ListToggleRow
          label={gt("Pinned", { $context: "bot is pinned to the top of the bot list" })}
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
            label={gt("Primary bot")}
            description={gt("The bot new chats and shortcuts go to.")}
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
      <SettingsSection title={gt("Instructions")}>
        <View className="gap-2 p-3">
          <TextInput
            accessibilityLabel={gt("Instructions")}
            placeholder={gt("How this bot should behave")}
            value={instructions ?? bot.instructions}
            onChangeText={setInstructions}
            editable={!busy}
            multiline
            className="min-h-24"
            textAlignVertical="top"
          />
          {instructions !== null && instructions.trim() !== bot.instructions.trim() ? (
            <Button
              label={gt("Save instructions")}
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
      <Button
        label={gt("Delete bot")}
        tone="danger"
        size="compact"
        disabled={busy}
        onPress={deleteBot}
      />
    </View>
  );
}
