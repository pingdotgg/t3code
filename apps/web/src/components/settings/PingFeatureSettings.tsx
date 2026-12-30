import { PING_FEATURE_SWITCHES } from "@t3tools/client-runtime/ping-features";
import { useMessages } from "gt-react";

import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting, useSettingsSubsection } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

/** One switch per Ping feature, each off until someone turns it on. */
export function PingFeaturesSection() {
  const m = useMessages();
  const subsection = useSettingsSubsection();
  const searchableSetting = useSearchableSetting();
  const { pingFeatures } = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { targets } = useSettingsScope();
  return (
    <SettingsSection {...subsection("ping-features")}>
      {PING_FEATURE_SWITCHES.map(({ feature, title, description }) => {
        const on = pingFeatures[feature];
        // Per switch: the setting holds them all, and computers may differ in only one.
        const mixed = targets.some(({ settings }) => settings.pingFeatures[feature] !== on);
        return (
          <SettingsRow
            key={feature}
            serverScoped
            {...searchableSetting(`ping-feature-${feature}`)}
            settingKeys={["pingFeatures"]}
            settingField={feature}
            mixed={mixed}
            description={m(description)}
            control={
              <Switch
                mixed={mixed}
                checked={!mixed && on}
                onCheckedChange={(checked) =>
                  updateSettings({ pingFeatures: { [feature]: Boolean(checked) } })
                }
                aria-label={m(title)}
              />
            }
          />
        );
      })}
    </SettingsSection>
  );
}
