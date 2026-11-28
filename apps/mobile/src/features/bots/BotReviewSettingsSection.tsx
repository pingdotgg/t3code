import type { BotId, EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { NumberField } from "../../components/ui/NumberField";
import { botPlatformEnvironment } from "../../state/botPlatform";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "../settings/components/SettingsSection";
import { botCommandError } from "./use-bot-platform";

/** When a bot looks back over a chat to keep what's worth remembering. */
export function BotReviewSettingsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
}) {
  const gt = useGT();
  const m = useMessages();
  const [error, setError] = useState<string | null>(null);
  const save = useAtomCommand(botPlatformEnvironment.memorySetReviewSettings, {
    reportFailure: false,
  });
  const settings = useEnvironmentQuery(
    botPlatformEnvironment.memoryGetReviewSettings({
      environmentId: props.environmentId,
      input: { botId: props.botId },
    }),
  ).data;
  const write = async (patch: {
    readonly enabled?: boolean;
    readonly turnThreshold?: number;
    readonly quietTurns?: number;
  }) => {
    setError(null);
    const result = await save({
      environmentId: props.environmentId,
      input: { botId: props.botId, ...patch },
    });
    setError(botCommandError(result, m));
  };
  return (
    <View className="gap-2">
      <SettingsSection
        title={gt("After-chat review")}
        footer={gt(
          "After a chat goes quiet, the bot reviews it and saves what's worth remembering.",
        )}
      >
        <ListToggleRow
          label={gt("Review chats")}
          value={settings?.enabled ?? false}
          disabled={settings === null}
          onValueChange={(enabled) => void write({ enabled })}
        />
        {settings?.enabled ? (
          <>
            <View className="border-t border-border-subtle">
              <NumberField
                label={gt("Review every")}
                min={1}
                max={50}
                value={settings.turnThreshold}
                formatValue={(count) =>
                  gt("{count, plural, =1 {{count} turn} other {{count} turns}}", { count })
                }
                onValueChange={(turnThreshold) => void write({ turnThreshold })}
              />
            </View>
            <View className="border-t border-border-subtle">
              <NumberField
                label={gt("Wait for quiet turns")}
                min={0}
                max={20}
                value={settings.quietTurns}
                onValueChange={(quietTurns) => void write({ quietTurns })}
              />
            </View>
          </>
        ) : null}
      </SettingsSection>
      {error === null ? null : (
        <Text accessibilityRole="alert" className="px-1 text-sm text-danger-foreground">
          {error}
        </Text>
      )}
    </View>
  );
}
