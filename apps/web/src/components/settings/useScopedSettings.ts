import { managedRuntimeModeDenial } from "@t3tools/client-runtime/contract-labels";
import { AuthSettingsWriteScope, EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  requiredScopesForServerSettingsPatch,
  DEFAULT_SERVER_SETTINGS,
  type ProjectScopedServerSettingKey,
  type ServerSettings,
  type UnifiedSettings,
} from "@t3tools/contracts/settings";
import { useEnvironmentsWithScope } from "../../state/session";
import { readEnvironmentScope } from "../../state/session";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useMessages, msg } from "gt-react";

import { persistClientSettingsPatch, useMergedSettings } from "../../hooks/useSettings";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readEnvironment } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { toastManager } from "../ui/toast";
import { useOptionalSettingsScope, useSettingsScope } from "./SettingsScopeContext";
import {
  createScopedSettingsWriter,
  narrowSettingsScope,
  pendingScopedWritesAtom,
  planProjectOverridesClear,
  planScopedSettingsClear,
  planScopedSettingsPatch,
  scopedSettingsAreMixed,
  scopedSettingsSource,
  settlePendingScopedWrites,
  type ProjectOverrideEntry,
  type ScopedSettingsPatch,
  type ScopedSettingsTarget,
  type SettingField,
} from "./scopedSettings";
import { targetsLackingModel } from "./useScopedModelAvailability";

const readSettings = (environmentId: EnvironmentId) =>
  readEnvironment(environmentId)?.serverConfig?.settings ?? null;
const writeScopedSettings = createScopedSettingsWriter(readSettings);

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
        const missing = requiredScopesForServerSettingsPatch(request.input.patch).find(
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
  const { scope, environments, deviceOnly, targets, target } = useSettingsScope();
  const run = useRunScopedPlan();
  /**
   * `onFailed` runs when any target rejects or drops the patch, so a draft can fall back. `source`
   * is the target the values come from, when that is not the one shown.
   */
  return (
    patch: ScopedSettingsPatch,
    options?: { readonly onFailed?: () => void; readonly source?: ScopedSettingsTarget },
  ) => {
    const source = options?.source ?? target;
    const lacking = source && targets.length > 1 ? targetsLackingModel(targets, source, patch) : [];
    if (lacking.length > 0) {
      toastManager.add({
        type: "warning",
        title: m(
          msg`Model unavailable on ${{ environments: [...new Set(lacking.map(({ label }) => label))].join(", ") }}. Kept the existing selection there.`,
        ),
      });
    }
    const mode = patch.defaultRuntimeMode;
    const forbidden =
      mode === undefined
        ? []
        : targets.flatMap((candidate) => {
            const policy = environments.find(
              ({ environmentId }) => environmentId === candidate.environmentId,
            )?.serverConfig?.managedPolicy;
            const reason = managedRuntimeModeDenial(policy, mode, m);
            return reason === undefined ? [] : [{ target: candidate, reason }];
          });
    if (forbidden.length > 0) {
      toastManager.add({
        type: "warning",
        title: m(
          msg`Kept the existing permissions on ${{ environments: [...new Set(forbidden.map(({ target }) => target.label))].join(", ") }}.`,
        ),
        description: [...new Set(forbidden.map(({ reason }) => reason))].join("\n"),
      });
    }
    const skipped = [...lacking, ...forbidden.map(({ target }) => target)];
    if (skipped.length > 0 && targets.every((candidate) => skipped.includes(candidate))) {
      options?.onFailed?.();
      return;
    }
    const receivingScope =
      skipped.length === 0
        ? scope
        : narrowSettingsScope(
            scope,
            targets.filter((candidate) => !skipped.includes(candidate)),
          );
    run(
      environments,
      (current) => planScopedSettingsPatch(receivingScope, current, patch, { deviceOnly }, m),
      options?.onFailed,
    );
  };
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
  const { connectedEnvironments } = useSettingsScope();
  const writable = useEnvironmentsWithScope(connectedEnvironments, AuthSettingsWriteScope);
  return (
    connectedEnvironments.length > 0 &&
    connectedEnvironments.every((target) => writable.has(target.environmentId))
  );
}
