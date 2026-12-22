import { useAtomValue } from "@effect/atom-react";
import {
  buildProviderInstanceOverridePatch,
  deriveProviderInstanceRows,
  planProviderInstanceUpdate,
  providerInstanceFailureText,
  removedInstanceManagedAgent,
  settleProviderInstanceSave,
} from "@t3tools/client-runtime/provider-instance-settings";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  type ProjectId,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScope, serverEnvironment } from "../../state/server.ts";
import { alert } from "../../ui/uikit.ts";
import type { SettingsTarget } from "./EnvironmentPicker.tsx";

const NO_PROVIDERS: readonly ServerProvider[] = [];
const COMMAND_OPTIONS = { reportFailure: false, reportDefect: false };

/** One provider instance and its writes, one at a time. A failed write shows its error. */
export function useProviderInstanceEditor(
  environment: SettingsTarget,
  instanceId: ProviderInstanceId,
  projectIds: readonly ProjectId[],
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
  const pendingRef = useRef(false);
  const [pending, setPending] = useState(false);
  // The server's reply stands in until the config stream moves past the instance it replaced, so
  // an edit made in between starts from the saved values.
  const [reply, setReply] = useState<{
    readonly replaced: ProviderInstanceConfig | undefined;
    readonly instance: ProviderInstanceConfig;
  } | null>(null);
  const streamed = deriveProviderInstanceRows(settings, providers, instanceId).find(
    (candidate) => candidate.instanceId === instanceId,
  );
  const row =
    streamed && reply?.replaced === streamed.explicitInstance && reply !== null
      ? { ...streamed, explicitInstance: reply.instance }
      : streamed;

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
      const result = settleProviderInstanceSave(
        await mutate({ environmentId, input: { patch, providerInstanceMutation } }),
        providerInstanceMutation,
        m,
      );
      if (result.saved) {
        if (result.instance) {
          setReply({ replaced: streamed?.explicitInstance, instance: result.instance });
        }
        return true;
      }
      if (result.error !== null) {
        alert(m(msg("Could not update provider instance")), result.error);
      }
      return false;
    });
  }

  function remove() {
    if (!row || !readEnvironmentScope(environmentId, AuthProvidersManageScope)) {
      return Promise.resolve(false);
    }
    return run(async () => {
      const result = await mutate({
        environmentId,
        input: { patch: {}, providerInstanceMutation: { operation: "remove", instanceId } },
      });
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
      setReply(null);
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
    });
  }

  /** Undefined drops the project's choice, so it follows the device again. */
  function setProjectEnabled(enabled: boolean | undefined) {
    if (!readEnvironmentScope(environmentId, AuthSettingsWriteScope)) return;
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
    });
  }

  return { row, providers, pending, save, remove, setProjectEnabled };
}
