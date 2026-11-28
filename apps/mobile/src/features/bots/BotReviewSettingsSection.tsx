import type { BotId, EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { NumberField } from "../../components/ui/NumberField";
import { botPlatformEnvironment } from "../../state/botPlatform";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "../settings/components/SettingsSection";
import { botCommandError } from "./use-bot-platform";

// NumberField's label is for accessibility only, so each row names its value beside it.
function ReviewNumberRow(props: { readonly label: string; readonly children: ReactNode }) {
  return (
    <View className="flex-row items-center gap-4 border-t border-border-subtle px-4 py-4 android:min-h-14 android:py-3">
      <Text className="flex-1 text-foreground text-lg android:text-base">{props.label}</Text>
      {props.children}
    </View>
  );
}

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
            <ReviewNumberRow label={gt("Review every")}>
              <NumberField
                label={gt("Review every")}
                min={1}
                max={50}
                value={settings.turnThreshold}
                disabled={false}
                formatValue={(count) =>
                  gt("{count, plural, =1 {{count} turn} other {{count} turns}}", { count })
                }
                onValueChange={(turnThreshold) => void write({ turnThreshold })}
              />
            </ReviewNumberRow>
            <ReviewNumberRow label={gt("Wait for quiet turns")}>
              <NumberField
                label={gt("Wait for quiet turns")}
                min={0}
                max={20}
                value={settings.quietTurns}
                disabled={false}
                onValueChange={(quietTurns) => void write({ quietTurns })}
              />
            </ReviewNumberRow>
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
