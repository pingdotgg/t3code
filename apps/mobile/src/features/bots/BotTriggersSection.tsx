import type { BotTrigger, BotTriggerId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { SettingsSection } from "../settings/components/SettingsSection";

/** The loops a bot runs on its own, each with a way to run it now. */
export function BotTriggersSection(props: {
  readonly triggers: ReadonlyArray<BotTrigger>;
  readonly busyTriggerId: BotTriggerId | null;
  readonly canRun: boolean;
  readonly onRunNow: (triggerId: BotTriggerId) => void;
}) {
  const gt = useGT();
  const describe = (trigger: BotTrigger): string => {
    switch (trigger.kind) {
      case "interval":
        return trigger.everyMinutes === null
          ? gt("Interval")
          : gt("Every {minutes}m", { minutes: trigger.everyMinutes });
      case "fixed_time":
        return trigger.timeOfDay === null
          ? gt("Schedule")
          : gt("Daily {time}", { time: trigger.timeOfDay });
      case "webhook":
        return gt("Webhook");
      case "worker_milestone":
        return gt("Worker callback");
    }
  };
  if (props.triggers.length === 0) {
    return (
      <Text className="px-1 text-sm text-foreground-muted">{gt("No scheduled work yet.")}</Text>
    );
  }
  return (
    <SettingsSection>
      {props.triggers.map((trigger, index) => (
        <View
          key={trigger.id}
          className={`flex-row items-center gap-3 px-4 py-3 ${
            index > 0 ? "border-t border-border-subtle" : ""
          }`}
        >
          <View className="min-w-0 flex-1 gap-0.5">
            <Text className="font-t3-medium text-sm text-foreground" numberOfLines={1}>
              {trigger.name}
            </Text>
            <Text className="text-xs text-foreground-muted" numberOfLines={1}>
              {describe(trigger)} · {trigger.enabled ? gt("On") : gt("Paused")}
            </Text>
          </View>
          {props.canRun ? (
            <Button
              label={gt("Run now")}
              tone="secondary"
              size="compact"
              loading={props.busyTriggerId === trigger.id}
              disabled={props.busyTriggerId !== null}
              onPress={() => props.onRunNow(trigger.id)}
            />
          ) : null}
        </View>
      ))}
    </SettingsSection>
  );
}
