import { resolvePastedPath } from "@t3tools/shared/path";
import { useGT } from "gt-react";

import { DraftInput } from "../ui/draft-input";
import { ScopedSwitch } from "../settings/ScopedSwitch";
import { SettingsRow } from "../settings/settingsLayout";
import { useSearchableSetting } from "../settings/settingsSearch";
import { useSettingsScope } from "../settings/SettingsScopeContext";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "../settings/useScopedSettings";
import { useLabServantSnapshot } from "./labservantState";

/** Labs rows for LabServant: the switch, then its two folders while it is on. */
export function LabServantSettingsRows() {
  return (
    <>
      <LabServantRow />
      <LabServantSourceRow />
      <LabServantEnvironmentsRow />
    </>
  );
}

function LabServantRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("labservant-beta")}
      settingKeys={["labservant"]}
      description={gt(
        "Create and run isolated LabServant environments on this server: a LabServant page, a panel in environment threads and the t3 labservant command. While off, LabServant reads nothing and runs nothing.",
      )}
      control={
        <ScopedSwitch
          settingKeys={["labservant"]}
          checked={settings.labservant.enabled}
          onCheckedChange={(checked) =>
            updateSettings({ labservant: { enabled: Boolean(checked) } })
          }
          aria-label={gt("LabServant")}
        />
      }
    />
  );
}

function LabServantSourceRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["labservant"]);
  const gt = useGT();
  if (!settings.labservant.enabled) return null;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("labservant-source")}
      settingKeys={["labservant"]}
      description={gt(
        "The LabServant checkout new environments are cloned from. It needs a .env that points at a database on this machine.",
      )}
      control={
        <DraftInput
          size="sm"
          className="w-full sm:w-72"
          value={mixed ? "" : settings.labservant.sourcePath}
          onCommit={(next) => updateSettings({ labservant: { sourcePath: next } })}
          normalizeDraft={resolvePastedPath}
          placeholder={mixed ? gt("Mixed") : "/path/to/labservant"}
          spellCheck={false}
          aria-label={gt("Source checkout")}
        />
      }
    />
  );
}

function LabServantEnvironmentsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["labservant"]);
  const { target } = useSettingsScope();
  const live = useLabServantSnapshot(target?.environmentId ?? null);
  const gt = useGT();
  if (!settings.labservant.enabled) return null;
  const snapshot = live.data;
  const problem =
    snapshot !== null && snapshot.enabled && !snapshot.configured.ok
      ? snapshot.configured.problem
      : undefined;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("labservant-environments")}
      settingKeys={["labservant"]}
      description={gt(
        "The folder that holds every environment checkout, one folder per environment.",
      )}
      status={problem === undefined ? undefined : <span role="status">{problem}</span>}
      control={
        <DraftInput
          size="sm"
          className="w-full sm:w-72"
          value={mixed ? "" : settings.labservant.environmentsRoot}
          onCommit={(next) => updateSettings({ labservant: { environmentsRoot: next } })}
          normalizeDraft={resolvePastedPath}
          placeholder={mixed ? gt("Mixed") : "/path/to/environments"}
          spellCheck={false}
          aria-label={gt("Environments folder")}
        />
      }
    />
  );
}
