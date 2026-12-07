import type { BotMemoryFact, EnvironmentId } from "@t3tools/contracts";
import { BOT_MEMORY_FACT_MAX_CHARS } from "@t3tools/contracts";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { botPlatformEnvironment } from "../../state/botPlatform";
import { useAtomCommand } from "../../state/use-atom-command";
import { botCommandError } from "./use-bot-platform";

const SCOPE_LABELS = {
  shared: "Shared",
  bot: "This bot",
  project: "Project",
} as const;

const COMMAND_OPTIONS = { reportFailure: false } as const;

function TextAction(props: {
  readonly label: string;
  readonly onPress: () => void;
  readonly disabled: boolean;
  readonly destructive?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled }}
      disabled={props.disabled}
      hitSlop={8}
      onPress={props.onPress}
      className={`active:opacity-60 ${props.disabled ? "opacity-50" : ""}`}
    >
      <Text
        className={`font-t3-medium text-xs ${
          props.destructive ? "text-danger-foreground" : "text-foreground"
        }`}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

/** One remembered fact with the actions its state allows; tapping the text edits it. */
export function BotMemoryFactRow(props: {
  readonly environmentId: EnvironmentId;
  readonly fact: BotMemoryFact;
  readonly separated: boolean;
}) {
  const update = useAtomCommand(botPlatformEnvironment.memoryUpdate, COMMAND_OPTIONS);
  const pause = useAtomCommand(botPlatformEnvironment.memoryPause, COMMAND_OPTIONS);
  const restore = useAtomCommand(botPlatformEnvironment.memoryRestore, COMMAND_OPTIONS);
  const forget = useAtomCommand(botPlatformEnvironment.memoryForget, COMMAND_OPTIONS);
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { fact, environmentId } = props;
  const input = { factId: fact.id };
  const run = async (
    command: (target: {
      readonly environmentId: EnvironmentId;
      readonly input: typeof input;
    }) => Promise<Parameters<typeof botCommandError>[0]>,
  ) => {
    setBusy(true);
    setError(null);
    const result = await command({ environmentId, input });
    setBusy(false);
    setError(botCommandError(result));
  };
  const save = async () => {
    const text = draft?.trim() ?? "";
    if (text.length === 0 || text === fact.text) return setDraft(null);
    setBusy(true);
    setError(null);
    const result = await update({ environmentId, input: { factId: fact.id, text } });
    setBusy(false);
    if (result._tag === "Success") setDraft(null);
    else setError(botCommandError(result));
  };
  const meta = [
    SCOPE_LABELS[fact.scope],
    fact.kind === "journal" ? "Journal" : null,
    fact.tier === "essential" ? "Always recalled" : null,
    fact.userLocked ? "Locked" : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <View className={`gap-2 px-4 py-3 ${props.separated ? "border-t border-border-subtle" : ""}`}>
      {draft === null ? (
        <Pressable
          accessibilityRole="button"
          accessibilityHint={"Edits this memory"}
          disabled={fact.state === "forgotten" || busy}
          onPress={() => setDraft(fact.text)}
        >
          <Text
            className={`text-sm leading-5 ${
              fact.state === "active" ? "text-foreground" : "text-foreground-muted"
            }`}
          >
            {fact.text}
          </Text>
        </Pressable>
      ) : (
        <TextInput
          accessibilityLabel={"Memory text"}
          value={draft}
          onChangeText={setDraft}
          maxLength={BOT_MEMORY_FACT_MAX_CHARS}
          multiline
          autoFocus
          editable={!busy}
        />
      )}
      <View className="flex-row flex-wrap items-center gap-x-4 gap-y-1">
        <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
          {meta}
        </Text>
        {draft !== null ? (
          <>
            <TextAction label={"Cancel"} disabled={busy} onPress={() => setDraft(null)} />
            <TextAction label={"Save"} disabled={busy} onPress={() => void save()} />
          </>
        ) : fact.state === "active" ? (
          <>
            <TextAction label={"Pause"} disabled={busy} onPress={() => void run(pause)} />
            <TextAction
              label={"Forget"}
              destructive
              disabled={busy}
              onPress={() => void run(forget)}
            />
          </>
        ) : (
          <>
            <TextAction label={"Restore"} disabled={busy} onPress={() => void run(restore)} />
            {fact.state === "paused" ? (
              <TextAction
                label={"Forget"}
                destructive
                disabled={busy}
                onPress={() => void run(forget)}
              />
            ) : null}
          </>
        )}
      </View>
      {error === null ? null : (
        <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
          {error}
        </Text>
      )}
    </View>
  );
}
