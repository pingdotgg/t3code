import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isProviderInstallActive,
  providerInstallAction,
} from "@t3tools/client-runtime/state/provider-instance-display";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { ServerProvider } from "@t3tools/contracts";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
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
              : gt`Not installed`;

  return (
    <View className="flex-row items-center gap-2 border-t border-border-subtle/60 px-4 py-2.5">
      <View className="min-w-0 flex-1 gap-0.5">
        <Text textRole="footnote" className="text-foreground">
          <T>Runtime</T>
        </Text>
        <Text accessibilityLiveRegion="polite" textRole="caption" className="text-foreground-muted">
          {status}
        </Text>
        {error ? (
          <Text textRole="caption" className="text-danger-foreground">
            {error}
          </Text>
        ) : null}
      </View>
      {installation?.canRemove && !active ? (
        <ControlPill
          icon="trash"
          variant="danger"
          accessibilityLabel={gt`Remove downloaded runtime`}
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
      {action === "cancel" && installation?.operationId ? (
        <ControlPill
          variant="pill"
          label={gt`Cancel`}
          disabled={pending}
          onPress={() => {
            const operationId = installation.operationId;
            if (operationId) {
              void run(() => cancelInstall({ ...target, input: { ...target.input, operationId } }));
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
      ) : null}
    </View>
  );
}
