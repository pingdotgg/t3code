import { canChooseDefaultEnvironment } from "./ConnectionsSettings.logic";
import {
  useClientSettings,
  updateClientSettings,
  useClientSettingsHydrated,
} from "~/hooks/useSettings";
import { useGT } from "gt-react";
import type { EnvironmentPresentation } from "~/state/environments";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function DefaultEnvironmentSetting({
  environments,
}: {
  environments: ReadonlyArray<Pick<EnvironmentPresentation, "environmentId" | "label">>;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const defaultEnvironmentId = useClientSettings((settings) => settings.defaultEnvironmentId);
  const settingsHydrated = useClientSettingsHydrated();
  if (!canChooseDefaultEnvironment(environments.length, defaultEnvironmentId)) return null;
  const environmentOptions = [
    { value: "", label: gt`Automatic` },
    ...environments.map(({ environmentId, label }) => ({
      value: environmentId,
      label,
    })),
  ];
  return (
    <SettingsSection title={gt`New threads`}>
      <SettingsRow
        {...searchableSetting("default-environment")}
        devicePreference
        description={gt`Prefer this machine for new threads when available.`}
        control={
          <Select
            items={environmentOptions}
            value={
              environmentOptions.find((option) => option.value === defaultEnvironmentId)?.value ??
              ""
            }
            disabled={!settingsHydrated}
            onValueChange={(value) => {
              if (value === null) return;
              updateClientSettings({
                defaultEnvironmentId:
                  environments.find((entry) => entry.environmentId === value)?.environmentId ??
                  null,
              });
            }}
          >
            <SelectTrigger aria-label={gt`Default environment`} size="xs" className="max-w-48">
              <SelectValue />
            </SelectTrigger>
            <SelectPopup align="end">
              {environmentOptions.map(({ value, label }) => (
                <SelectItem key={value} value={value}>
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
