import { useAtomValue } from "@effect/atom-react";
import { useGT, useLocale } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { usageArchiveControls } from "../../state/UsageArchiveCoordinator";
import { Button } from "../../components/ui/Button";
import { SettingsSection } from "./components/SettingsSection";

export function UsageSynchronizationSettings() {
  const gt = useGT();
  const locale = useLocale();
  const environments = useAtomValue(usageArchiveControls.environments);
  const candidates = useAtomValue(usageArchiveControls.candidates);
  const receipts = useAtomValue(usageArchiveControls.receipts);
  const statuses = useAtomValue(usageArchiveControls.status);
  const labels = {
    pending: gt("Synchronizing…"),
    failed: gt("Usage synchronization failed."),
    partial: gt("Some copies could not be synchronized. Try again."),
    success: gt("Usage synchronization confirmed."),
  };

  return (
    <SettingsSection
      title={gt("Usage synchronization")}
      footer={gt(
        "Connected environments save usage after a turn ends. Saved copies are available when the source is offline.",
      )}
    >
      {environments.map(({ id, label, connected }) => {
        const status = statuses.get(id);
        const pending = status === "pending";
        return (
          <View key={id} className="gap-1 p-3">
            <View className="flex-row flex-wrap items-baseline justify-between gap-2">
              <Text className="font-t3-medium">{label}</Text>
              <Text className="text-xs text-foreground-muted">
                {connected ? gt("Online") : gt("Offline")}
              </Text>
            </View>
            {receipts
              .filter((row) => row.environmentId === id && row.destinationId !== id)
              .map((row) => (
                <Text key={row.destinationId} className="text-xs text-foreground-muted">
                  {gt("Saved on {environment} · {date}", {
                    environment: row.destination,
                    date: new Date(row.readAt).toLocaleString(locale),
                  })}
                </Text>
              ))}
            {status && !pending && <Text accessibilityLiveRegion="polite">{labels[status]}</Text>}
            {candidates.length > 1 && candidates.includes(id) && (
              <Button
                size="compact"
                label={pending ? labels.pending : gt("Synchronize now")}
                loading={pending}
                onPress={() => usageArchiveControls.request(id)}
              />
            )}
          </View>
        );
      })}
    </SettingsSection>
  );
}
