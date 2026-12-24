import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { msg, T, useGT, useMessages } from "gt-react";

import {
  useClientSettings,
  useClientSettingsHydrated,
  updateClientSettings,
} from "~/hooks/useSettings";
import type { MessageResolver } from "~/i18n/messages";
import { setMachineAutoWeight } from "~/lib/autoPlacementMigration";
import type { EnvironmentPresentation } from "~/state/environments";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { EnvironmentRow, EnvironmentTransportLabel } from "./EnvironmentRow";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { useSearchableSetting } from "./settingsSearch";

// Manual only (weight 0) is the per-machine Auto switch, not a preference.
const preferences = [
  { value: 100, label: msg("Prefer") },
  { value: 50, label: msg({ context: "load balancing preference" })`Normal` },
  { value: 25, label: msg("Less often") },
] as const;

const summaryLabels = {
  100: ({ environment }: { environment: string }) => msg`${{ environment }} prefer`,
  25: ({ environment }: { environment: string }) => msg`${{ environment }} less often`,
  0: ({ environment }: { environment: string }) => msg`${{ environment }} manual only`,
} as const;

const summaryManualOnly = msg("Manual only");

type LoadPreference = (typeof preferences)[number]["value"] | 0;

function loadPreferenceForWeight(weight: number | undefined): LoadPreference {
  if (weight === undefined || weight === 50) return 50;
  if (weight === 0) return 0;
  return weight < 50 ? 25 : 100;
}

function summarizeLoadPreferences(
  environments: ReadonlyArray<Pick<EnvironmentPresentation, "environmentId" | "label">>,
  weights: Readonly<Record<string, number>>,
  resolve: MessageResolver,
): string | null {
  const parts = environments.flatMap((environment) => {
    const preference = loadPreferenceForWeight(weights[environment.environmentId]);
    return preference === 50
      ? []
      : [resolve(summaryLabels[preference]({ environment: environment.label }))];
  });
  return parts.length === 0 ? null : parts.join(" · ");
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
  // Taking a machine out of Auto moves the threads Auto put there once that is saved; pinned
  // threads stay.
  const setWeight = (environmentId: EnvironmentPresentation["environmentId"], weight: number) => {
    void setMachineAutoWeight(environmentId, weight);
  };

  if (environments.length < 2) return null;

  const { id, title } = searchableSetting("load-balancing");
  return (
    <FoldedSettingsSection
      id={id}
      title={title}
      summary={
        settings.loadBalancingEnabled
          ? summarizeLoadPreferences(environments, settings.loadBalancingWeights, m)
          : gt({ context: "load balancing is turned off" })`Off`
      }
      control={
        <Switch
          aria-label={gt`Automatically balance load`}
          checked={settings.loadBalancingEnabled}
          disabled={!settingsHydrated}
          onCheckedChange={(loadBalancingEnabled) => updateClientSettings({ loadBalancingEnabled })}
        />
      }
    >
      <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
        <T>
          New threads are spread across machines by size, free CPU and memory, and the threads each
          one already runs, weighted by each machine's preference. A machine that lacks the project
          gets a clone with its .env files first. When a machine stays overloaded, Auto moves a
          working thread it placed there to a machine with room. Subagents with their own worktree
          start on the least busy linked machine. Turning a machine's switch off makes it manual
          only and moves the threads Auto started there to another machine; threads you started
          there yourself stay.
        </T>
      </p>
      {environments.map((environment) => (
        <EnvironmentRow
          key={environment.environmentId}
          kind={resolveEnvironmentMachineKind(environment.serverConfig)}
          label={environment.label}
          subtitle={<EnvironmentTransportLabel environment={environment} />}
        >
          <div className="flex items-center gap-2">
            {loadPreferenceForWeight(settings.loadBalancingWeights[environment.environmentId]) ===
            0 ? (
              <span className="w-32 text-right text-xs text-muted-foreground">
                {m(summaryManualOnly)}
              </span>
            ) : (
              <Select
                items={items}
                value={loadPreferenceForWeight(
                  settings.loadBalancingWeights[environment.environmentId],
                )}
                disabled={!settingsHydrated || !settings.loadBalancingEnabled}
                onValueChange={(value) => {
                  if (value === null) return;
                  setWeight(environment.environmentId, value);
                }}
              >
                <SelectTrigger
                  size="xs"
                  className="w-32"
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
            )}
            <Switch
              aria-label={gt`Use ${{ environment: environment.label }} for Auto machine selection`}
              checked={
                loadPreferenceForWeight(
                  settings.loadBalancingWeights[environment.environmentId],
                ) !== 0
              }
              disabled={!settingsHydrated || !settings.loadBalancingEnabled}
              onCheckedChange={(available) =>
                setWeight(environment.environmentId, available ? 50 : 0)
              }
            />
          </div>
        </EnvironmentRow>
      ))}
    </FoldedSettingsSection>
  );
}
