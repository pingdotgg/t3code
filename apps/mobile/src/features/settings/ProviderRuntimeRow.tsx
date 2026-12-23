import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isProviderCheckPending,
  isProviderInstallActive,
  providerInstallAction,
} from "@t3tools/client-runtime/state/provider-instance-display";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { ServerProvider } from "@t3tools/contracts/server";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import { ControlPill } from "../../components/ui/ControlPill";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { SettingsTarget } from "./settings-environment-filter";

/** One status line and one action for a provider's CLI, as on web's Runtime row. */
export function ProviderRuntimeRow(props: {
  readonly environment: SettingsTarget;
  readonly provider: ServerProvider;
}) {
  const { environment, provider } = props;
  const gt = useGT();
  const m = useMessages();
  const target = {
    environmentId: environment.environmentId,
    input: { instanceId: provider.instanceId },
  };
  const installation = useEnvironmentQuery(serverEnvironment.providerInstallState(target)).data;
  const options = { reportFailure: false, reportDefect: false };
  const startInstall = useAtomCommand(serverEnvironment.startProviderInstall, options);
  const cancelInstall = useAtomCommand(serverEnvironment.cancelProviderInstall, options);
  const removeInstall = useAtomCommand(serverEnvironment.removeProviderInstallation, options);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const action = providerInstallAction(provider, installation);
  const active = isProviderInstallActive(installation);
  const name = provider.displayName ?? provider.driver;

  async function run<A, E>(request: () => Promise<AtomCommandResult<A, E>>) {
    setPending(true);
    setError(null);
    const result = await request();
    setPending(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : gt`Provider setup failed.`,
      );
    }
  }

  const status =
    installation?.phase === "downloading" && installation.totalBytes
      ? gt`Downloading ${{ downloaded: (installation.downloadedBytes / 1_000_000).toFixed(1) }} MB of ${{ total: (installation.totalBytes / 1_000_000).toFixed(1) }} MB`
      : active
        ? gt`Installing…`
        : installation?.phase === "failed" && installation.message
          ? installation.message
          : installation?.installedVersion
            ? action === "update" && installation.version
              ? gt`v${{ installed: installation.installedVersion }} · v${{ version: installation.version }} available`
              : `v${installation.installedVersion}`
            : provider.installed
              ? gt`Installed`
              : isProviderCheckPending(provider)
                ? gt`Checking…`
                : gt`Not installed`;

  return (
    <>
      <ListRowLayout
        label={gt`Runtime`}
        description={error ?? status}
        accessory={
          action === "cancel" && installation?.operationId ? (
            <ControlPill
              variant="pill"
              label={gt`Cancel`}
              disabled={pending}
              onPress={() => {
                const operationId = installation.operationId;
                if (operationId) {
                  void run(() =>
                    cancelInstall({ ...target, input: { ...target.input, operationId } }),
                  );
                }
              }}
            />
          ) : action !== null && action !== "cancel" ? (
            <ControlPill
              variant={action === "update" ? "primary" : "pill"}
              label={
                action === "update"
                  ? gt`Update`
                  : action === "reinstall"
                    ? gt`Reinstall`
                    : action === "retry"
                      ? gt`Retry`
                      : gt`Install`
              }
              disabled={pending}
              onPress={() => void run(() => startInstall(target))}
            />
          ) : undefined
        }
      />
      {installation?.canRemove && !active ? (
        <ListActionRow
          icon="trash"
          tone="danger"
          label={gt`Remove downloaded runtime`}
          disabled={pending}
          onPress={() =>
            Dialog.alert(
              gt`Remove runtime?`,
              gt`Remove the downloaded ${{ name }} runtime from ${{ environment: environment.label }}? Sign-in and thread history are kept.`,
              [
                { text: gt`Cancel`, style: "cancel" },
                {
                  text: gt`Remove`,
                  style: "destructive",
                  onPress: () => void run(() => removeInstall(target)),
                },
              ],
            )
          }
        />
      ) : null}
    </>
  );
}
