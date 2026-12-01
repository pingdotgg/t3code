import { problemAnalytics } from "@t3tools/client-runtime/problem-analytics";
import { useGT, useLocale } from "gt-react-native";
import { useSyncExternalStore } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SettingsSection } from "../settings/components/SettingsSection";
import { SettingsSwitchRow } from "../settings/components/SettingsSwitchRow";

const noConsent = () => () => {};

/**
 * The opt-in for problem reports to Gils Analytics (t3code#239), in the shared consent copy; off
 * deletes this install's data there.
 */
export function ProblemReportsSetting() {
  const gt = useGT();
  const locale = useLocale();
  const analytics = problemAnalytics();
  const status = useSyncExternalStore(
    analytics === null ? noConsent : (listener) => analytics.consent.subscribe(listener),
    () => analytics?.consent.state.status ?? null,
  );
  if (analytics === null || status === null) return null;
  const copy = analytics.consent.copy(locale);
  return (
    <View className="gap-3">
      <SettingsSection title={gt("Problem reports")}>
        <SettingsSwitchRow
          icon="chart.bar.xaxis"
          label={copy.settingLabel}
          subtitle={copy.settingHint}
          value={status === "granted"}
          onValueChange={(on) => void (on ? analytics.consent.grant() : analytics.consent.revoke())}
        />
      </SettingsSection>
      <Text className="px-2 text-sm leading-normal text-foreground-muted">
        {`${copy.lead}\n\n${copy.collectHeading}: ${copy.collect.join(", ")}.\n${copy.neverHeading}: ${copy.never.join(", ")}.`}
      </Text>
    </View>
  );
}
