import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";

import {
  updateClientSettings,
  useClientSettings,
  useClientSettingsHydrated,
} from "~/hooks/useSettings";
import type { EnvironmentPresentation } from "~/state/environments";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const AUTOMATIC = "automatic";

export function NewThreadEnvironmentSetting({
  environments,
}: {
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
}) {
  const searchableSetting = useSearchableSetting();
  const selected = useClientSettings((settings) => settings.newThreadEnvironmentId);
  const settingsHydrated = useClientSettingsHydrated();
  const gt = useGT();

  if (environments.length < 2) return null;

  const { id, title } = searchableSetting("new-thread-environment");

  const items = [
    { value: AUTOMATIC, label: gt({ context: "default machine for new threads" })`Automatic` },
    ...environments.map((environment) => ({
      value: environment.environmentId as string,
      label: environment.label,
    })),
  ];
  const known = selected !== null && items.some((item) => item.value === selected);
  if (selected !== null && !known) {
    items.push({ value: selected, label: gt`Unavailable environment` });
  }

  return (
    <SettingsSection id={id} title={title} hideTitle>
      <SettingsRow
        title={title}
        devicePreference
        description={gt`New threads in projects that exist on several machines start here. Automatic prefers this computer. If the chosen machine is offline or lacks the project, the automatic choice applies.`}
        control={
          <Select
            items={items}
            value={selected ?? AUTOMATIC}
            disabled={!settingsHydrated}
            onValueChange={(value) => {
              if (value === null) return;
              updateClientSettings({
                newThreadEnvironmentId: value === AUTOMATIC ? null : (value as EnvironmentId),
              });
            }}
          >
            <SelectTrigger size="sm" className="w-48" aria-label={gt`Environment for new threads`}>
              <SelectValue />
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {items.map(({ value, label }) => (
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
