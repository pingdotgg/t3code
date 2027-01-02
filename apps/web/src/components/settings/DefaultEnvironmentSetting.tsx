import { defaultEnvironmentOptions } from "@t3tools/client-runtime/state/presentation";
import {
  useClientSettings,
  updateClientSettings,
  useClientSettingsHydrated,
} from "~/hooks/useSettings";
import { useGT, useMessages } from "gt-react";
import type { EnvironmentPresentation } from "~/state/environments";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function DefaultEnvironmentSetting({
  environments,
}: {
  environments: ReadonlyArray<EnvironmentPresentation>;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const defaultEnvironmentId = useClientSettings((settings) => settings.defaultEnvironmentId);
  const settingsHydrated = useClientSettingsHydrated();
  const options = defaultEnvironmentOptions(environments, defaultEnvironmentId, useMessages());
  if (options.length === 0) return null;
  return (
    <SettingsSection title={gt`New threads`}>
      <SettingsRow
        {...searchableSetting("default-environment")}
        devicePreference
        description={gt`Prefer this machine for new threads when available.`}
        control={
          <Select
            items={options.map(({ environmentId, label }) => ({
              value: environmentId ?? "",
              label,
            }))}
            value={defaultEnvironmentId ?? ""}
            disabled={!settingsHydrated}
            onValueChange={(value) => {
              const option = options.find((entry) => (entry.environmentId ?? "") === value);
              if (option && !option.disabled)
                updateClientSettings({ defaultEnvironmentId: option.environmentId });
            }}
          >
            <SelectTrigger aria-label={gt`Default environment`} size="xs" className="max-w-48">
              <SelectValue dir="auto" />
            </SelectTrigger>
            <SelectPopup align="end">
              {options.map(({ environmentId, label, disabled }) => (
                <SelectItem
                  key={environmentId ?? ""}
                  value={environmentId ?? ""}
                  disabled={disabled}
                >
                  {label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
    </SettingsSection>
  );
}
