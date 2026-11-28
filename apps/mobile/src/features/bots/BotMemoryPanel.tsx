import { filterBotMemoryFacts } from "@t3tools/client-runtime/state/bot-platform";
import {
  BOT_MEMORY_FACT_MAX_CHARS,
  type BotId,
  type BotMemoryScope,
  type BotMemoryState,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { botPlatformEnvironment } from "../../state/botPlatform";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "../settings/components/SettingsSection";
import { BotMemoryFactRow } from "./BotMemoryFactRow";
import { botCommandError } from "./use-bot-platform";

const MEMORY_LIST_LIMIT = 200;

/**
 * A bot's memory, or every bot's in Settings: active, paused and forgotten facts with counts,
 * plus a field to add one. `scope` narrows the list; new facts take the bot's scope, or shared.
 */
export function BotMemoryPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId | null;
  readonly scope?: BotMemoryScope;
  readonly search?: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const [status, setStatus] = useState<BotMemoryState>("active");
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const create = useAtomCommand(botPlatformEnvironment.memoryCreate, { reportFailure: false });
  const list = useEnvironmentQuery(
    botPlatformEnvironment.memoryList({
      environmentId: props.environmentId,
      input: {
        ...(props.botId === null ? {} : { botId: props.botId }),
        limit: MEMORY_LIST_LIMIT,
      },
    }),
  );
  const view = filterBotMemoryFacts(list.data?.facts ?? [], {
    status,
    ...(props.scope === undefined ? {} : { scope: props.scope }),
    ...(props.search === undefined ? {} : { search: props.search }),
  });
  const add = async () => {
    const text = draft.trim();
    if (text.length === 0) return;
    setBusy(true);
    setError(null);
    const result = await create({
      environmentId: props.environmentId,
      input:
        props.botId === null
          ? { kind: "profile", scope: "shared", tier: "searchable", text }
          : { botId: props.botId, kind: "profile", scope: "bot", tier: "searchable", text },
    });
    setBusy(false);
    if (result._tag === "Success") {
      setDraft("");
      setStatus("active");
    } else setError(botCommandError(result, m));
  };
  return (
    <View className="gap-3">
      <SegmentedControl
        size="compact"
        role="tab"
        options={[
          {
            value: "active",
            label: gt("Active · {count}", { count: view.counts.active }),
          },
          {
            value: "paused",
            label: gt("Paused · {count}", { count: view.counts.paused }),
          },
          {
            value: "forgotten",
            label: gt("Forgotten · {count}", { count: view.counts.forgotten }),
          },
        ]}
        selected={status}
        onSelect={setStatus}
      />
      {list.error !== null && list.data === null ? (
        <Text className="px-1 text-sm text-danger-foreground">{list.error}</Text>
      ) : view.facts.length === 0 ? (
        <Text className="px-1 py-2 text-sm text-foreground-muted">
          {status === "active"
            ? gt("Nothing remembered yet.")
            : status === "paused"
              ? gt("No paused memories.")
              : gt("No forgotten memories.")}
        </Text>
      ) : (
        <SettingsSection>
          {view.facts.map((fact, index) => (
            <BotMemoryFactRow
              key={fact.id}
              environmentId={props.environmentId}
              fact={fact}
              separated={index > 0}
            />
          ))}
        </SettingsSection>
      )}
      <View className="gap-2">
        <TextInput
          accessibilityLabel={gt("New memory")}
          placeholder={
            props.botId === null
              ? gt("Something every bot should know")
              : gt("Something to remember")
          }
          value={draft}
          onChangeText={setDraft}
          maxLength={BOT_MEMORY_FACT_MAX_CHARS}
          editable={!busy}
          returnKeyType="done"
          onSubmitEditing={() => void add()}
        />
        <Button
          label={gt("Add memory")}
          icon="plus"
          tone="secondary"
          size="compact"
          loading={busy}
          disabled={busy || draft.trim().length === 0}
          onPress={() => void add()}
        />
        {error === null ? null : (
          <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
            {error}
          </Text>
        )}
      </View>
    </View>
  );
}
