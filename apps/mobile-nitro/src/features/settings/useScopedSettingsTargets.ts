import { useAtomValue } from "@effect/atom-react";
import {
  planScopedSettingsClear,
  planScopedSettingsPatch,
  resolveScopedSettingsTargets,
  settingAvailability,
  settingsFilterScope,
} from "@t3tools/client-runtime/state/scoped-server-settings";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ProjectScopedServerSettingKey,
  ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";

import { useMessages } from "../../i18n/messages.ts";
import { environmentSession, readEnvironmentScope, sessionHasScope } from "../../state/server.ts";
import { useSettingsScopeFilter } from "./EnvironmentPicker.tsx";
import { saveSettings, useWithPendingSettings } from "./settingsWriter.ts";

type PatchLimits = NonNullable<Parameters<typeof planScopedSettingsPatch>[3]>;

const writableEnvironmentsAtom = Atom.family((key: string) =>
  Atom.make(
    (get): ReadonlySet<EnvironmentId> =>
      new Set(
        (JSON.parse(key) as EnvironmentId[]).filter((environmentId) =>
          sessionHasScope(
            get(environmentSession.sessionStateAtom(environmentId)),
            AuthSettingsWriteScope,
          ),
        ),
      ),
  ).pipe(Atom.withLabel(`nitro:settings-writable:${key}`)),
);

export const canWriteSettingsNow = (environmentId: EnvironmentId) =>
  readEnvironmentScope(environmentId, AuthSettingsWriteScope);

/** What the Settings filter selects: the values with unfinished saves in them, and the saves. */
export function useScopedSettingsTargets() {
  const m = useMessages();
  const filter = useSettingsScopeFilter();
  const { selectedTargets, projectGroups, selectedProjectKey } = filter;
  const writableEnvironments = useAtomValue(
    writableEnvironmentsAtom(JSON.stringify(selectedTargets.map((target) => target.environmentId))),
  );
  const projectSelected = selectedProjectKey !== null;
  const selectedProject = projectGroups.find((group) => group.key === selectedProjectKey);
  /** The selected project's, or null for All projects. */
  const checkouts = projectSelected
    ? (selectedProject?.members.map((member) => member.project) ?? [])
    : null;
  const scope = settingsFilterScope(selectedTargets, checkouts);
  const targets = resolveScopedSettingsTargets(scope, useWithPendingSettings(selectedTargets));
  const canWrite = (environmentId: EnvironmentId) => writableEnvironments.has(environmentId);
  return {
    ...filter,
    selectedProject,
    projectSelected,
    checkouts,
    scope,
    targets,
    /** `targets` as the environments report them, without unfinished saves. */
    savedTargets: resolveScopedSettingsTargets(scope, selectedTargets),
    writableEnvironments,
    canWrite,
    availability: (change: Parameters<typeof settingAvailability>[1]) =>
      settingAvailability(targets, change, canWrite, m),
    /** Saves `patch` wherever it can change, and resolves whether all of those have it. */
    write: (patch: ServerSettingsPatch, refuses?: PatchLimits["refuses"]) =>
      saveSettings(selectedTargets, (current) =>
        planScopedSettingsPatch(
          scope,
          current,
          patch,
          { canWrite: canWriteSettingsNow, ...(refuses === undefined ? {} : { refuses }) },
          m,
        ),
      ),
    /** Drops the selected project's own values. */
    clear: (keys: readonly ProjectScopedServerSettingKey[]) =>
      saveSettings(selectedTargets, (current) =>
        planScopedSettingsClear(scope, current, keys, { canWrite: canWriteSettingsNow }, m),
      ),
  };
}

export type ScopedSettings = ReturnType<typeof useScopedSettingsTargets>;
