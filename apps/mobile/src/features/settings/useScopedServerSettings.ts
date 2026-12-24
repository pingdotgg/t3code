import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import {
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  type ProjectScopedServerSettingKey,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { useGT, useMessages } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { useRef, useState } from "react";

import { useEnvironmentsWithScope } from "../../state/session";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import {
  managedSettingReason,
  planServerSettingsWrites,
  resolveMobileSettingsTargets,
  type ScopedMobileSettingsTarget,
} from "./settings-scoped-server";
import { useSettingsWriter } from "./useSettingsWriter";

const targetKey = (target: ScopedMobileSettingsTarget) =>
  `${target.environment.environmentId}:${target.projectId ?? ""}`;

/**
 * Server settings of everything the Settings filter selects. A write goes to every target and
 * shows at once; `write` resolves false, after saying why, when an environment didn't save it.
 */
export function useScopedServerSettings() {
  const gt = useGT();
  const m = useMessages();
  const { selectedTargets, projectGroups, selectedProjectKey, scopeConfigPending } =
    useSettingsEnvironmentFilter();
  const writable = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);
  const save = useSettingsWriter();
  const [unsaved, setUnsaved] = useState<
    ReadonlyMap<string, { readonly write: number; readonly patch: ServerSettingsPatch }>
  >(new Map());
  const writes = useRef(0);
  const projectSelected = selectedProjectKey !== null;
  const project = projectGroups.find((group) => group.key === selectedProjectKey);
  const saved = resolveMobileSettingsTargets(
    selectedTargets,
    projectSelected ? (project?.members.map((member) => member.project) ?? []) : null,
  );
  const targets = saved.map((target) => {
    const pending = unsaved.get(targetKey(target));
    return pending
      ? { ...target, settings: { ...target.settings, ...pending.patch } as ServerSettings }
      : target;
  });

  const lockedReason = (key: keyof ServerSettings): string | undefined =>
    managedSettingReason(targets, [key], m) ??
    (projectSelected &&
    !PROJECT_SCOPED_SERVER_SETTING_KEYS.includes(key as ProjectScopedServerSettingKey)
      ? gt`Environment-wide setting. Select All projects to change it.`
      : targets.every(({ environment }) => writable.has(environment.environmentId))
        ? undefined
        : gt`This connection can’t change these settings.`);

  const write = async (change: (settings: ServerSettings) => ServerSettingsPatch | null) => {
    const changes = targets.flatMap((target) => {
      const patch = change(target.settings);
      return patch ? [{ target, patch }] : [];
    });
    if (changes.length === 0) return true;
    const id = ++writes.current;
    setUnsaved((current) => {
      const next = new Map(current);
      for (const { target, patch } of changes) {
        const key = targetKey(target);
        next.set(key, { write: id, patch: { ...next.get(key)?.patch, ...patch } });
      }
      return next;
    });
    const outcome = await save(
      targets,
      changes.flatMap(({ target, patch }) =>
        planServerSettingsWrites([target], projectSelected, patch),
      ),
    );
    setUnsaved((current) => new Map([...current].filter(([, pending]) => pending.write !== id)));
    if (outcome === "interrupted") {
      Dialog.alert(gt`Could not save settings`, gt`The connection dropped before this finished.`);
    }
    return outcome === "saved";
  };

  return {
    targets,
    projectLabel: projectSelected ? (project?.label ?? gt`Unavailable project`) : null,
    pending: scopeConfigPending,
    lockedReason,
    write,
  };
}
