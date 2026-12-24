import { useAtomValue } from "@effect/atom-react";
import {
  finishProviderInstanceSave,
  observeProviderInstance,
  savedProviderInstanceRow,
  startProviderInstanceSave,
  trackProviderInstance,
} from "@t3tools/client-runtime/provider-instance-saves";
import {
  buildProviderInstanceOverridePatch,
  canWriteProviderOverride,
  deriveProviderInstanceRows,
  planProviderInstanceUpdate,
  providerInstanceFailureText,
  removedInstanceManagedAgent,
  settleProviderInstanceSave,
} from "@t3tools/client-runtime/provider-instance-settings";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { sessionDeniesScope } from "@t3tools/client-runtime/state/session";
import { AuthProvidersManageScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession, readEnvironmentScope, serverEnvironment } from "../../state/server.ts";
import { alert } from "../../ui/uikit.ts";
import type { SettingsTarget } from "./EnvironmentPicker.tsx";

const NO_PROVIDERS: readonly ServerProvider[] = [];
const COMMAND_OPTIONS = { reportFailure: false, reportDefect: false };

interface SaveOutcome {
  readonly saved: boolean;
  readonly error: string | null;
}

/** One provider instance and its writes, one at a time. A failed write shows its error. */
export function useProviderInstanceEditor(
  environment: SettingsTarget,
  instanceId: ProviderInstanceId,
  /** Null without a selected project. */
  projectIds: readonly ProjectId[] | null,
) {
  const m = useMessages();
  const { environmentId } = environment;
  const { settings } = environment.serverConfig;
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? NO_PROVIDERS;
  const mutate = (input: Parameters<typeof serverEnvironment.mutateProviderInstance.run>[1]) =>
    runAtomCommand(
      appAtomRegistry,
      serverEnvironment.mutateProviderInstance,
      input,
      COMMAND_OPTIONS,
    );
  const session = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  const canSetProjectEnabled =
    projectIds !== null &&
    projectIds.length > 0 &&
    canWriteProviderOverride(
      session._tag === "Failure" ? null : AsyncResult.getOrElse(session, () => null),
      settings,
      projectIds,
      instanceId,
    );
  const pendingRef = useRef(false);
  const [pending, setPending] = useState(false);
  const streamedRow = deriveProviderInstanceRows(settings, providers, instanceId).find(
    (candidate) => candidate.instanceId === instanceId,
  );
  const [storedSaves, setSaves] = useState(() =>
    trackProviderInstance(streamedRow?.explicitInstance),
  );
  const saves = observeProviderInstance(storedSaves, streamedRow?.explicitInstance);
  if (saves !== storedSaves) setSaves(saves);
  const row = savedProviderInstanceRow(saves, streamedRow);

  async function run<Result>(write: () => Promise<Result>, busy: Result) {
    if (pendingRef.current) return busy;
    pendingRef.current = true;
    setPending(true);
    const done = await write();
    pendingRef.current = false;
    setPending(false);
    return done;
  }

  /** Resolves the error to show, or null once saved or when the save was interrupted. */
  async function save(next: ProviderInstanceConfig): Promise<SaveOutcome> {
    if (!row) return { saved: false, error: null };
    if (!readEnvironmentScope(environmentId, AuthProvidersManageScope)) {
      const session = appAtomRegistry.get(environmentSession.sessionStateAtom(environmentId));
      const reason = sessionDeniesScope(session, AuthProvidersManageScope)
        ? msg`This session can view ${{ environment: environment.label }}'s providers but can't change their settings.`
        : msg("The environment is not connected. Reconnect it and try again.");
      return { saved: false, error: m(reason) };
    }
    return run<SaveOutcome>(
      async () => {
        const { patch, providerInstanceMutation } = planProviderInstanceUpdate({
          settings,
          providers,
          instanceId,
          previous: row.explicitInstance ?? { driver: row.driver },
          next,
          canWriteSettings: readEnvironmentScope(environmentId, AuthSettingsWriteScope),
        });
        setSaves(startProviderInstanceSave);
        const result = settleProviderInstanceSave(
          await mutate({ environmentId, input: { patch, providerInstanceMutation } }),
          providerInstanceMutation,
          m,
        );
        const reply = result.saved && result.instance ? { instance: result.instance } : null;
        setSaves((current) => finishProviderInstanceSave(current, reply));
        return { saved: result.saved, error: result.saved ? null : result.error };
      },
      { saved: false, error: m(msg("Another change is still being saved. Try again.")) },
    );
  }

  /** For a control without a place of its own for an error. */
  async function saveNow(next: ProviderInstanceConfig) {
    const { saved, error } = await save(next);
    if (error !== null) alert(m(msg("Could not update provider instance")), error);
    return saved;
  }

  function remove() {
    if (!row || !readEnvironmentScope(environmentId, AuthProvidersManageScope)) {
      return Promise.resolve(false);
    }
    return run(async () => {
      setSaves(startProviderInstanceSave);
      const result = await mutate({
        environmentId,
        input: { patch: {}, providerInstanceMutation: { operation: "remove", instanceId } },
      });
      setSaves((current) =>
        finishProviderInstanceSave(
          current,
          result._tag === "Success" ? { instance: undefined } : null,
        ),
      );
      if (result._tag === "Failure") {
        const error = providerInstanceFailureText(result, m);
        if (error !== null) {
          alert(
            row.isDefault
              ? m(msg("Could not reset provider instance"))
              : m(msg("Could not delete provider instance")),
            error,
          );
        }
        return false;
      }
      const agentId =
        row.isDefault || row.explicitInstance === undefined
          ? null
          : removedInstanceManagedAgent(row.explicitInstance);
      if (agentId === null) return true;
      const cleanup = await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.uninstallAcpRegistryManagedBinary,
        { environmentId, input: { agentId } },
        COMMAND_OPTIONS,
      );
      if (cleanup._tag === "Failure") {
        const error = providerInstanceFailureText(cleanup, m);
        if (error !== null) alert(m(msg("Provider deleted, but managed files remain")), error);
      }
      return true;
    }, false);
  }

  /** Undefined drops the project's choice, so it follows the device again. */
  function setProjectEnabled(enabled: boolean | undefined) {
    if (projectIds === null || !canSetProjectEnabled) return;
    void run(async () => {
      const result = await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.updateSettings,
        {
          environmentId,
          input: {
            patch: {
              projectSettingsOverrides: buildProviderInstanceOverridePatch(
                settings,
                projectIds,
                instanceId,
                enabled,
              ),
            },
          },
        },
        COMMAND_OPTIONS,
      );
      if (result._tag === "Success") return true;
      const error = providerInstanceFailureText(result, m);
      if (error !== null) alert(m(msg("Could not save settings")), error);
      return false;
    }, false);
  }

  return {
    row,
    providers,
    pending,
    save,
    saveNow,
    remove,
    canSetProjectEnabled,
    setProjectEnabled,
  };
}
