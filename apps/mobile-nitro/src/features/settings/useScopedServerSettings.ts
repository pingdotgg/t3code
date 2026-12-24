import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  type ProjectScopedServerSettingKey,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession, serverEnvironment, sessionHasScope } from "../../state/server.ts";
import { alert } from "../../ui/uikit.ts";
import { type SettingsTarget, useSettingsScopeFilter } from "./EnvironmentPicker.tsx";
import {
  managedSettingReason,
  planMobileScopedSettingsPatch,
  resolveMobileSettingsTargets,
  type ScopedMobileSettingsTarget,
} from "./scopedServerSettings.ts";

const targetKey = (target: ScopedMobileSettingsTarget<SettingsTarget>) =>
  `${target.environment.environmentId}:${target.projectId ?? ""}`;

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

interface PendingWrite {
  readonly write: number;
  readonly patch: ServerSettingsPatch;
  /** The settings held when the environment confirmed the write, which can be before its update. */
  readonly confirmedOver?: ServerSettings | undefined;
}

/** What a write still shows over the settings; nothing once a later update has arrived. */
const visiblePatch = (
  pending: PendingWrite | undefined,
  target: ScopedMobileSettingsTarget<SettingsTarget>,
) =>
  pending?.confirmedOver === undefined ||
  pending.confirmedOver === target.environment.serverConfig.settings
    ? pending?.patch
    : undefined;

/**
 * Server settings of everything the Settings filter selects. A write goes to every target and
 * shows at once; `write` resolves false, after saying why, when an environment didn't save it.
 */
export function useScopedServerSettings() {
  const m = useMessages();
  const { selectedTargets, projectGroups, selectedProjectKey, scopeConfigPending } =
    useSettingsScopeFilter();
  const writable = useAtomValue(
    writableEnvironmentsAtom(JSON.stringify(selectedTargets.map((target) => target.environmentId))),
  );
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
      ? m(msg("Environment-wide setting. Select All projects to change it."))
      : targets.every(({ environment }) => writable.has(environment.environmentId))
        ? undefined
        : m(msg("This connection can’t change these settings.")));

  const write = async (
    change: (settings: ServerSettings) => ServerSettingsPatch | null,
  ): Promise<boolean> => {
    if (targets.length === 0) {
      alert(m(msg("Could not save settings")), m(msg("This environment is not connected.")));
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
    const failures = await Promise.all(
      changes
        .flatMap(({ target, patch }) =>
          planMobileScopedSettingsPatch([target], projectSelected, patch).map((entry) => ({
            ...entry,
            label: target.environment.label,
          })),
        )
        .map(async ({ environmentId, patch, label }) => {
          const result = await runAtomCommand(
            appAtomRegistry,
            serverEnvironment.updateSettings,
            { environmentId, input: { patch } },
            { reportFailure: false },
          );
          if (result._tag === "Success") return [];
          const cause = squashAtomCommandFailure(result);
          const reason =
            cause instanceof Error
              ? (errorDisplayMessage(cause, m) ?? cause.message)
              : String(cause);
          return [`${label}: ${reason}`];
        }),
    );
    const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
    setUnsaved((current) => {
      const next = new Map(current);
      for (const { target } of changes) {
        const key = targetKey(target);
        const pending = next.get(key);
        if (pending?.write !== id) continue;
        const confirmedOver =
          failures.flat().length === 0
            ? presentations.get(target.environment.environmentId)?.serverConfig?.settings
            : undefined;
        if (confirmedOver === undefined) next.delete(key);
        else next.set(key, { ...pending, confirmedOver });
      }
      return next;
    });
    const failed = failures.flat();
    if (failed.length > 0) alert(m(msg("Could not save settings")), failed.join("\n\n"));
    return failed.length === 0;
  };

  return {
    targets,
    projectLabel: projectSelected ? (project?.label ?? m(msg("Unavailable project"))) : null,
    pending: scopeConfigPending,
    /** The environments this client may change. */
    writable,
    lockedReason,
    write,
  };
}
