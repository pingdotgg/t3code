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
import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  type ProjectId,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { serverEnvironment } from "../../state/server";
import { environmentSession, readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import type { SettingsTarget } from "./settings-environment-filter";
import { resolveMobileSettingsTargets } from "./settings-scoped-server";
import { useSettingsWriter } from "./useSettingsWriter";

const NO_PROVIDERS: readonly ServerProvider[] = [];
const COMMAND_OPTIONS = { reportFailure: false, reportDefect: false };

/** One provider instance and its writes, one at a time. A failed write shows its error. */
export function useProviderInstanceEditor(
  environment: SettingsTarget,
  instanceId: ProviderInstanceId,
  /** Null without a selected project. */
  projectIds: readonly ProjectId[] | null,
) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId } = environment;
  const { settings } = environment.serverConfig;
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? NO_PROVIDERS;
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance, COMMAND_OPTIONS);
  const uninstallAgent = useAtomCommand(
    serverEnvironment.uninstallAcpRegistryManagedBinary,
    COMMAND_OPTIONS,
  );
  const writeSettings = useSettingsWriter();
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

  async function run(write: () => Promise<boolean>) {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    setPending(true);
    const done = await write();
    pendingRef.current = false;
    setPending(false);
    return done;
  }

  function save(next: ProviderInstanceConfig) {
    if (!row || !readEnvironmentScope(environmentId, AuthProvidersManageScope)) {
      return Promise.resolve(false);
    }
    return run(async () => {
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
      const saved = result.saved && result.instance ? { instance: result.instance } : null;
      setSaves((current) => finishProviderInstanceSave(current, saved));
      if (result.saved) return true;
      if (result.error !== null) {
        Dialog.alert(gt`Could not update provider instance`, result.error);
      }
      return false;
    });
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
          Dialog.alert(
            row.isDefault
              ? gt`Could not reset provider instance`
              : gt`Could not delete provider instance`,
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
      const cleanup = await uninstallAgent({ environmentId, input: { agentId } });
      if (cleanup._tag === "Failure") {
        const error = providerInstanceFailureText(cleanup, m);
        if (error !== null) Dialog.alert(gt`Provider deleted, but managed files remain`, error);
      }
      return true;
    });
  }

  /** Undefined drops the project's choice, so it follows the device again. */
  function setProjectEnabled(enabled: boolean | undefined) {
    if (projectIds === null || !canSetProjectEnabled) return;
    void run(async () => {
      await writeSettings(
        resolveMobileSettingsTargets(
          [environment],
          projectIds.map((id) => ({ environmentId, id })),
        ),
        [
          {
            environmentId,
            patch: {
              projectSettingsOverrides: buildProviderInstanceOverridePatch(
                settings,
                projectIds,
                instanceId,
                enabled,
              ),
            },
          },
        ],
      );
      return true;
    });
  }

  return { row, providers, pending, save, remove, canSetProjectEnabled, setProjectEnabled };
}
