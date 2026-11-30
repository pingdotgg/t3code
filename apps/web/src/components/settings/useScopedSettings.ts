import { useAtomValue } from "@effect/atom-react";
import {
  requiredScopesForServerSettingsPatch,
  EnvironmentAuthorizationError,
} from "@t3tools/contracts";
import { readEnvironmentScope } from "../../state/session";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { useMessages, msg } from "gt-react";
import {
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  type ProjectScopedServerSettingKey,
  type ServerSettings,
  type UnifiedSettings,
} from "@t3tools/contracts";

import { persistClientSettingsPatch, useMergedSettings } from "../../hooks/useSettings";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readEnvironment } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { toastManager } from "../ui/toast";
import { useOptionalSettingsScope, useSettingsScope } from "./SettingsScopeContext";
import {
  createScopedSettingsWriter,
  pendingScopedWritesAtom,
  planProjectOverridesClear,
  planScopedSettingsClear,
  planScopedSettingsPatch,
  scopedSettingsAreMixed,
  scopedSettingsSource,
  settlePendingScopedWrites,
  type ProjectOverrideEntry,
  type ScopedSettingsPatch,
  type SettingField,
} from "./scopedSettings";

const readSettings = (environmentId: EnvironmentId) =>
  readEnvironment(environmentId)?.serverConfig?.settings ?? null;
const writeScopedSettings = createScopedSettingsWriter(readSettings);

const writableEnvironmentsAtom = Atom.family((key: string) =>
  Atom.make(
    (get) =>
      new Set(
        (JSON.parse(key) as EnvironmentId[]).filter((id) =>
          get(serverEnvironment.canUpdateSettingsAtom(id)),
        ),
      ),
  ),
);

export function useSettingsWritableEnvironments(
  environments: readonly { readonly environmentId: EnvironmentId }[],
) {
  return useAtomValue(
    writableEnvironmentsAtom(JSON.stringify(environments.map((entry) => entry.environmentId))),
  );
}

export function useScopedSettings<T = UnifiedSettings>(
  selector?: (settings: UnifiedSettings) => T,
): T {
  const { target } = useSettingsScope();
  return useMergedSettings(target?.settings ?? DEFAULT_SERVER_SETTINGS, selector);
}

export function useScopedSettingsMixed(keys: readonly (keyof ServerSettings)[]): boolean {
  const { targets } = useSettingsScope();
  return scopedSettingsAreMixed(targets, keys);
}

export function useScopedSettingSource(keys: readonly (keyof ServerSettings)[]) {
  const { targets } = useSettingsScope();
  return scopedSettingsSource(targets, keys);
}

function useRunScopedPlan() {
  const m = useMessages();
  const persistServer = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  return (
    environments: Parameters<typeof writeScopedSettings>[0],
    planner: Parameters<typeof writeScopedSettings>[1],
    onFailed?: () => void,
  ) => {
    const plan = planner(environments);
    if (plan.unavailableReason) {
      toastManager.add({
        type: "warning",
        title: m(msg("Setting not saved")),
        description: plan.unavailableReason,
      });
      onFailed?.();
      return;
    }
    const save = {};
    const settle = (environmentId: EnvironmentId, saved?: ServerSettings) =>
      appAtomRegistry.update(pendingScopedWritesAtom, (writes) =>
        settlePendingScopedWrites(
          writes,
          { save, environmentId },
          (id) => readSettings(id) ?? undefined,
          saved,
        ),
      );
    appAtomRegistry.update(pendingScopedWritesAtom, (writes) => [
      ...writes,
      ...plan.serverWrites.map((write) => ({ ...write, save, plan: planner })),
    ]);
    void writeScopedSettings(
      environments,
      planner,
      async (request) => {
        appAtomRegistry.update(pendingScopedWritesAtom, (writes) =>
          writes.map((write) =>
            write.save === save && write.environmentId === request.environmentId
              ? { ...write, patch: request.input.patch, plan: undefined }
              : write,
          ),
        );
        const canQueue =
          readEnvironment(request.environmentId)?.connection.phase !== "connected" &&
          appAtomRegistry.get(serverEnvironment.canUpdateSettingsAtom(request.environmentId));
        const missing =
          !canQueue &&
          requiredScopesForServerSettingsPatch(request.input.patch).find(
            (scope) => !readEnvironmentScope(request.environmentId, scope),
          );
        const result = missing
          ? AsyncResult.failure(
              Cause.fail(
                new EnvironmentAuthorizationError({
                  requiredScope: missing,
                  message: m(msg("This connection lacks permission to change these settings.")),
                }),
              ),
            )
          : await persistServer(request).catch((error: unknown) => {
              settle(request.environmentId);
              throw error;
            });
        settle(request.environmentId, result._tag === "Success" ? result.value : undefined);
        return result;
      },
      persistClientSettingsPatch,
    ).then(({ failedEnvironments, savedEnvironments, savedEnvironmentCount }) => {
      if (failedEnvironments.length === 0) return;
      onFailed?.();
      toastManager.add({
        type: "error",
        title:
          savedEnvironmentCount > 0
            ? m(msg("Setting saved on some environments"))
            : m(msg("Setting not saved")),
        description: [
          ...failedEnvironments.map(({ label, message }) =>
            m(msg`Could not save on ${{ label }}: ${{ message }}`),
          ),
          ...(savedEnvironmentCount > 0
            ? [
                m(
                  msg`Saved on ${{ environments: savedEnvironments.map(({ label }) => label).join(", ") }}.`,
                ),
              ]
            : []),
        ].join("\n"),
      });
    });
  };
}

export function useUpdateScopedSettings() {
  const m = useMessages();
  const { scope, environments, deviceOnly } = useSettingsScope();
  const run = useRunScopedPlan();
  /** `onFailed` runs when any target rejects or drops the patch, so a draft can fall back. */
  return (patch: ScopedSettingsPatch, options?: { readonly onFailed?: () => void }) =>
    run(
      environments,
      (current) => planScopedSettingsPatch(scope, current, patch, { deviceOnly }, m),
      options?.onFailed,
    );
}

export function useClearScopedSettings() {
  const m = useMessages();
  const context = useOptionalSettingsScope();
  const run = useRunScopedPlan();
  return (keys: readonly ProjectScopedServerSettingKey[], field?: SettingField) => {
    if (context === null) return;
    run(context.environments, (current) =>
      planScopedSettingsClear(context.scope, current, keys, field, m),
    );
  };
}

export function useClearProjectOverrides() {
  const m = useMessages();
  const context = useOptionalSettingsScope();
  const run = useRunScopedPlan();
  return (
    entries: readonly ProjectOverrideEntry[],
    keys: readonly ProjectScopedServerSettingKey[],
    field?: SettingField,
  ) => {
    if (context === null) return;
    run(context.environments, (current) =>
      planProjectOverridesClear(current, entries, keys, field, m),
    );
  };
}

export function useScopedSettingsWriteAllowed() {
  const { configuredEnvironments } = useSettingsScope();
  const writable = useSettingsWritableEnvironments(configuredEnvironments);
  return (
    configuredEnvironments.length > 0 &&
    configuredEnvironments.every((target) => writable.has(target.environmentId))
  );
}
