import {
  type EnvironmentId,
  type PluginManifest,
  type PluginSettingField,
  readPluginSetting,
} from "@t3tools/contracts";
import { useGT } from "gt-react";

import { SettingsRow, SettingsSection } from "../components/settings/settingsLayout";
import { Input } from "../components/ui/input";
import { Switch } from "../components/ui/switch";
import { useDevicePluginPreference } from "./usePluginPreference";

export function PluginViewSettings({
  environmentId,
  manifest,
}: {
  environmentId: EnvironmentId;
  manifest: PluginManifest;
}) {
  const fields = manifest.contributes?.settingsFields;
  if (!fields?.length) return null;
  return (
    <SettingsSection title={manifest.name}>
      {fields.map((field) => (
        <PluginSettingRow
          key={field.id}
          field={field}
          preferenceKey={JSON.stringify([
            "view-setting",
            field.scope === "environment" ? environmentId : null,
            manifest.id,
            field.id,
          ])}
        />
      ))}
    </SettingsSection>
  );
}

function PluginSettingRow({
  field,
  preferenceKey,
}: {
  field: PluginSettingField;
  preferenceKey: string;
}) {
  const gt = useGT();
  const [stored, setStored] = useDevicePluginPreference(preferenceKey);
  const value = readPluginSetting(field, stored);
  return (
    <SettingsRow
      title={field.label}
      description={
        field.scope === "environment"
          ? gt("Saved on this device for this environment.")
          : gt("Saved on this device for all environments.")
      }
      control={
        typeof value === "boolean" ? (
          <Switch
            aria-label={field.label}
            checked={value}
            onCheckedChange={(checked) => setStored(String(checked))}
          />
        ) : (
          <Input
            aria-label={field.label}
            size="settings"
            maxLength={256}
            value={value}
            onValueChange={(next) => {
              if (next.length <= 256) setStored(":" + next);
            }}
          />
        )
      }
    />
  );
}
