import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import {
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  type ProjectScopedServerSettingKey,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentsWithScope } from "../../state/session";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import {
  managedSettingReason,
  planMobileScopedSettingsPatch,
  resolveMobileSettingsTargets,
  type ScopedMobileSettingsTarget,
} from "./settings-scoped-server";
import { useSettingsWriter } from "./useSettingsWriter";

const targetKey = (target: ScopedMobileSettingsTarget) =>
  `${target.environment.environmentId}:${target.projectId ?? ""}`;

interface PendingWrite {
  readonly write: number;
  readonly patch: ServerSettingsPatch;
  /** The settings held when the environment confirmed the write, which can be before its update. */
  readonly confirmedOver?: ServerSettings | undefined;
}

/** What a write still shows over the settings; nothing once a later update has arrived. */
const visiblePatch = (pending: PendingWrite | undefined, target: ScopedMobileSettingsTarget) =>
  pending?.confirmedOver === undefined ||
  pending.confirmedOver === target.environment.serverConfig.settings
    ? pending?.patch
    : undefined;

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
  const [unsaved, setUnsaved] = useState<ReadonlyMap<string, PendingWrite>>(new Map());
  const writes = useRef(0);
  const projectSelected = selectedProjectKey !== null;
  const project = projectGroups.find((group) => group.key === selectedProjectKey);
  const saved = resolveMobileSettingsTargets(
    selectedTargets,
    projectSelected ? (project?.members.map((member) => member.project) ?? []) : null,
  );
  const targets = saved.map((target) => {
    const patch = visiblePatch(unsaved.get(targetKey(target)), target);
    return patch
      ? { ...target, settings: { ...target.settings, ...patch } as ServerSettings }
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
    if (targets.length === 0) {
      Dialog.alert(gt`Could not save settings`, gt`This environment is not connected.`);
      return false;
    }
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
        next.set(key, { write: id, patch: { ...visiblePatch(next.get(key), target), ...patch } });
      }
      return next;
    });
    const done = await save(
      targets,
      changes.flatMap(({ target, patch }) =>
        planMobileScopedSettingsPatch([target], projectSelected, patch),
      ),
    );
    const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
    setUnsaved((current) => {
      const next = new Map(current);
      for (const { target } of changes) {
        const key = targetKey(target);
        const pending = next.get(key);
        if (pending?.write !== id) continue;
        const confirmedOver = done
          ? presentations.get(target.environment.environmentId)?.serverConfig?.settings
          : undefined;
        if (confirmedOver === undefined) next.delete(key);
        else next.set(key, { ...pending, confirmedOver });
      }
      return next;
    });
    return done;
  };

  return {
    targets,
    projectLabel: projectSelected ? (project?.label ?? gt`Unavailable project`) : null,
    pending: scopeConfigPending,
    /** The environments this client may change. */
    writable,
    lockedReason,
    write,
  };
}
