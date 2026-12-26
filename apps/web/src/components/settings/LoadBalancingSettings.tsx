import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { msg, useGT, useMessages } from "gt-react";

import {
  useClientSettings,
  useClientSettingsHydrated,
  updateClientSettings,
} from "~/hooks/useSettings";
import type { EnvironmentPresentation } from "~/state/environments";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const preferences = [
  { value: 100, label: msg("Prefer") },
  { value: 50, label: msg({ context: "load balancing preference" })`Normal` },
  { value: 25, label: msg("Less often") },
  { value: 0, label: msg("Manual only") },
] as const;

type LoadPreference = (typeof preferences)[number]["value"];

function loadPreferenceForWeight(weight: number | undefined): LoadPreference {
  if (weight === undefined || weight === 50) return 50;
  if (weight === 0) return 0;
  return weight < 50 ? 25 : 100;
}

export function LoadBalancingSettings({
  environments,
}: {
  environments: ReadonlyArray<EnvironmentPresentation>;
}) {
  const searchableSetting = useSearchableSetting();
  const settings = useClientSettings((current) => ({
    loadBalancingEnabled: current.loadBalancingEnabled,
    loadBalancingWeights: current.loadBalancingWeights,
  }));
  const settingsHydrated = useClientSettingsHydrated();
  const gt = useGT();
  const m = useMessages();
  const items = preferences.map((entry) => ({ ...entry, label: m(entry.label) }));

  if (environments.length < 2) return null;

  const { id, title } = searchableSetting("load-balancing");
  return (
    <SettingsSection id={id} title={title}>
      <SettingsRow
        title={gt`Balance new threads across machines`}
        description={gt`In shared projects, a new thread starts on the machine with the most free CPU and memory.`}
        control={
          <Switch
            aria-label={gt`Balance new threads across machines`}
            checked={settings.loadBalancingEnabled}
            disabled={!settingsHydrated}
            onCheckedChange={(loadBalancingEnabled) =>
              updateClientSettings({ loadBalancingEnabled })
            }
          />
        }
      />
      {settings.loadBalancingEnabled
        ? environments.map((environment) => (
            <SettingsRow
              key={environment.environmentId}
              title={
                <span className="flex min-w-0 items-center gap-2">
                  <EnvironmentMachineIcon
                    aria-hidden
                    kind={resolveEnvironmentMachineKind(environment.serverConfig)}
                    className="size-4 shrink-0 text-muted-foreground"
                  />
                  <span dir="auto">{environment.label}</span>
                </span>
              }
              control={
                <Select
                  items={items}
                  value={loadPreferenceForWeight(
                    settings.loadBalancingWeights[environment.environmentId],
                  )}
                  disabled={!settingsHydrated}
                  onValueChange={(value) => {
                    if (value === null) return;
                    updateClientSettings({
                      loadBalancingWeights: {
                        ...settings.loadBalancingWeights,
                        [environment.environmentId]: value,
                      },
                    });
                  }}
                >
                  <SelectTrigger
                    size="sm"
                    aria-label={gt`${{ environment: environment.label }} load preference`}
                  >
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
          ))
        : null}
    </SettingsSection>
  );
}
