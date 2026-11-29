import { availableScratchWorkspaceRoot } from "@t3tools/client-runtime/operations/projects";
import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";

import {
  useClientSettings,
  useClientSettingsHydrated,
  updateClientSettings,
} from "~/hooks/useSettings";
import type { EnvironmentPresentation } from "~/state/environments";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const AUTOMATIC = "automatic";
type Choice = EnvironmentId | typeof AUTOMATIC;

export function NoProjectMachineSettings({
  environments,
}: {
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
}) {
  const searchableSetting = useSearchableSetting();
  const preferred = useClientSettings((settings) => settings.noProjectEnvironmentId);
  const settingsHydrated = useClientSettingsHydrated();
  const gt = useGT();

  const offering = environments.filter(
    (environment) =>
      availableScratchWorkspaceRoot(environment.connection.phase, environment.serverConfig) !==
      null,
  );
  // A saved choice keeps the row visible so it can still be reset after its machine goes away.
  if (offering.length < 2 && preferred === null) return null;
  const sharesLabel = (label: string) =>
    offering.filter((environment) => environment.label === label).length > 1;

  const items: ReadonlyArray<{ value: Choice; label: string }> = [
    {
      value: AUTOMATIC,
      label: gt("Automatic", { $context: "machine for chats without a project" }),
    },
    ...offering.map((environment) => ({
      value: environment.environmentId,
      // Relay machines have no address, so a short id tells them apart.
      label: sharesLabel(environment.label)
        ? `${environment.label} (${environment.displayUrl ?? environment.environmentId.slice(0, 8)})`
        : environment.label,
    })),
    ...(preferred !== null && !offering.some((entry) => entry.environmentId === preferred)
      ? [{ value: preferred, label: gt("Unavailable machine") }]
      : []),
  ];

  const { id, title } = searchableSetting("no-project-machine");
  return (
    <SettingsSection title={gt("Chats without a project")}>
      <SettingsRow
        id={id}
        title={title}
        devicePreference
        description={
          <T>
            New chats without a project start on this machine while it is available. Automatic
            prefers this device's own machine. This applies only to this device.
          </T>
        }
        resetAction={
          preferred !== null ? (
            <SettingResetButton
              ariaLabel={gt("Reset machine for chats without a project to default")}
              onClick={() => void updateClientSettings({ noProjectEnvironmentId: null })}
            />
          ) : null
        }
        control={
          <Select<Choice>
            items={items}
            value={preferred ?? AUTOMATIC}
            disabled={!settingsHydrated}
            onValueChange={(value) => {
              if (value === null) return;
              void updateClientSettings({
                noProjectEnvironmentId: value === AUTOMATIC ? null : value,
              });
            }}
          >
            <SelectTrigger size="sm" className="w-auto min-w-0" aria-label={title}>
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
