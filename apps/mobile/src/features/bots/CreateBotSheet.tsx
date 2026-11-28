import type { BotProfile, EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { Sheet } from "../../components/ui/Sheet";
import { botPlatformEnvironment } from "../../state/botPlatform";
import { useAtomCommand } from "../../state/use-atom-command";
import { BotAvatar } from "./BotAvatar";
import { BotColorPicker, BotFacePicker } from "./BotAvatarPickers";
import { DEFAULT_BOT_AVATAR } from "./bot-avatar.logic";
import { BOT_ENGINE_OPTIONS, botEngineSelection, type BotEngine } from "./bot-engines";
import { botCommandError } from "./use-bot-platform";

function FieldLabel(props: { readonly children: string }) {
  return (
    <Text className="px-1 font-t3-medium text-xs text-foreground-muted">{props.children}</Text>
  );
}

/** Names, describes and draws a new bot, then creates it on the chosen environment. */
export function CreateBotSheet(props: {
  readonly targets: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly onClose: () => void;
  readonly onCreated: (environmentId: EnvironmentId, bot: BotProfile) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const create = useAtomCommand(botPlatformEnvironment.botsCreate, {
    label: "create bot",
    reportFailure: false,
  });
  const [environmentId, setEnvironmentId] = useState(props.targets[0]?.environmentId ?? null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [instructions, setInstructions] = useState("");
  const [avatar, setAvatar] = useState(DEFAULT_BOT_AVATAR);
  const [engine, setEngine] = useState<BotEngine>("default");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trimmedName = name.trim();
  const submit = async () => {
    if (environmentId === null || trimmedName.length === 0) return;
    setBusy(true);
    setError(null);
    const result = await create({
      environmentId,
      input: {
        name: trimmedName,
        description: description.trim(),
        instructions: instructions.trim(),
        avatar,
        modelSelection: botEngineSelection(engine),
      },
    });
    setBusy(false);
    if (result._tag === "Success") props.onCreated(environmentId, result.value.bot);
    else setError(botCommandError(result, m));
  };
  return (
    <Sheet title={gt("New bot")} onClose={props.onClose} dismissDisabled={busy}>
      <ScrollView
        className="flex-1 bg-sheet-solid"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-5 p-5"
        contentContainerStyle={{ paddingBottom: insets.bottom + 20 }}
        keyboardShouldPersistTaps="handled"
      >
        <View className="items-center">
          <BotAvatar
            avatar={avatar}
            size={88}
            accessibilityLabel={gt("Preview of {name}", { name: trimmedName || gt("New bot") })}
          />
        </View>
        {props.targets.length > 1 ? (
          <View className="gap-2">
            <FieldLabel>{gt("Environment")}</FieldLabel>
            <View className="flex-row flex-wrap gap-2">
              {props.targets.map((target) => (
                <Chip
                  key={target.environmentId}
                  label={target.label}
                  selected={target.environmentId === environmentId}
                  onPress={() => setEnvironmentId(target.environmentId)}
                />
              ))}
            </View>
          </View>
        ) : null}
        <View className="gap-2">
          <FieldLabel>{gt("Name")}</FieldLabel>
          <TextInput
            accessibilityLabel={gt("Bot name")}
            placeholder={gt("Bot name")}
            value={name}
            onChangeText={setName}
            editable={!busy}
            returnKeyType="next"
          />
        </View>
        <View className="gap-2">
          <FieldLabel>{gt("Description")}</FieldLabel>
          <TextInput
            accessibilityLabel={gt("Description")}
            placeholder={gt("What this bot helps with")}
            value={description}
            onChangeText={setDescription}
            editable={!busy}
          />
        </View>
        <View className="gap-2">
          <FieldLabel>{gt("Instructions")}</FieldLabel>
          <TextInput
            accessibilityLabel={gt("Instructions")}
            placeholder={gt("How this bot should behave")}
            value={instructions}
            onChangeText={setInstructions}
            editable={!busy}
            multiline
            className="min-h-24"
            textAlignVertical="top"
          />
        </View>
        <View className="gap-2">
          <FieldLabel>{gt("Face", { $context: "bot avatar shape picker" })}</FieldLabel>
          <BotFacePicker avatar={avatar} onChange={setAvatar} />
        </View>
        <View className="gap-2">
          <FieldLabel>{gt("Color")}</FieldLabel>
          <BotColorPicker avatar={avatar} onChange={setAvatar} />
        </View>
        <View className="gap-2">
          <FieldLabel>{gt("Engine", { $context: "the agent a bot runs on" })}</FieldLabel>
          <SegmentedControl
            options={BOT_ENGINE_OPTIONS.map((option) => ({
              value: option.value,
              label: option.translated ? m(option.label) : option.label,
            }))}
            selected={engine}
            onSelect={setEngine}
          />
        </View>
        {error === null ? null : (
          <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
            {error}
          </Text>
        )}
        <View className="flex-row gap-3">
          <View className="flex-1">
            <Button
              label={gt("Cancel")}
              tone="secondary"
              disabled={busy}
              onPress={props.onClose}
              fullWidth
            />
          </View>
          <View className="flex-1">
            <Button
              label={gt("Create", { $context: "verb, creates a bot" })}
              tone="primary"
              loading={busy}
              disabled={busy || environmentId === null || trimmedName.length === 0}
              onPress={() => void submit()}
              fullWidth
            />
          </View>
        </View>
      </ScrollView>
    </Sheet>
  );
}
