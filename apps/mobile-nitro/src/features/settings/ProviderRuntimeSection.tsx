import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isProviderCheckPending,
  isProviderInstallActive,
  providerInstallAction,
} from "@t3tools/client-runtime/state/provider-instance-display";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { confirmAlert } from "../../ui/uikit.ts";
import { ActionRow, TextBlock } from "./controls.tsx";

/** apps/mobile's ProviderRuntimeRow: one status line and one action for a provider's CLI. */
export function ProviderRuntimeSection(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly provider: ServerProvider;
}) {
  const { environmentId, provider } = props;
  const m = useMessages();
  const target = { environmentId, input: { instanceId: provider.instanceId } };
  const installation = AsyncResult.getOrElse(
    useAtomValue(serverEnvironment.providerInstallState(target)),
    () => null,
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const action = providerInstallAction(provider, installation);
  const active = isProviderInstallActive(installation);
  const name = provider.displayName ?? provider.driver;

  const run = async (command: () => Promise<AtomCommandResult<unknown, unknown>>) => {
    setPending(true);
    setError(null);
    const result = await command();
    setPending(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : m(msg("Provider setup failed.")),
      );
    }
  };

  const removeRuntime = async () => {
    const confirmed = await confirmAlert({
      title: m(msg("Remove runtime?")),
      message: m(
        msg`Remove the downloaded ${{ name }} runtime from ${{ environment: props.environmentLabel }}? Sign-in and thread history are kept.`,
      ),
      confirmTitle: m(msg("Remove")),
      destructive: true,
    });
    if (confirmed) {
      void run(() =>
        runAtomCommand(appAtomRegistry, serverEnvironment.removeProviderInstallation, target),
      );
    }
  };

  const status =
    installation?.phase === "downloading" && installation.totalBytes
      ? m(
          msg`Downloading ${{ downloaded: (installation.downloadedBytes / 1_000_000).toFixed(1) }} MB of ${{ total: (installation.totalBytes / 1_000_000).toFixed(1) }} MB`,
        )
      : active
        ? m(msg("Installing…"))
        : installation?.phase === "failed" && installation.message
          ? installation.message
          : installation?.installedVersion
            ? action === "update" && installation.version
              ? m(
                  msg`v${{ installed: installation.installedVersion }} · v${{ version: installation.version }} available`,
                )
              : `v${installation.installedVersion}`
            : provider.installed
              ? m(msg("Installed"))
              : isProviderCheckPending(provider)
                ? m(msg("Checking…"))
                : m(msg("Not installed"));

  const operationId = installation?.operationId;
  return (
    <View>
      <TextBlock title={m(msg("Runtime"))} lines={[status]} />
      {action === "cancel" && operationId ? (
        <ActionRow
          icon="xmark.circle"
          title={m(msg("Cancel"))}
          busy={pending}
          disabled={pending}
          onPress={() =>
            void run(() =>
              runAtomCommand(appAtomRegistry, serverEnvironment.cancelProviderInstall, {
                ...target,
                input: { ...target.input, operationId },
              }),
            )
          }
        />
      ) : action !== null && action !== "cancel" ? (
        <ActionRow
          icon="arrow.down.circle"
          title={
            action === "update"
              ? m(msg("Update"))
              : action === "reinstall"
                ? m(msg("Reinstall"))
                : action === "retry"
                  ? m(msg("Retry"))
                  : m(msg("Install"))
          }
          busy={pending}
          disabled={pending}
          onPress={() =>
            void run(() =>
              runAtomCommand(appAtomRegistry, serverEnvironment.startProviderInstall, target),
            )
          }
        />
      ) : null}
      {installation?.canRemove && !active ? (
        <ActionRow
          icon="trash"
          destructive
          title={m(msg("Remove downloaded runtime"))}
          disabled={pending}
          onPress={() => void removeRuntime()}
        />
      ) : null}
      {error ? <TextBlock lines={[error]} tone="danger" /> : null}
    </View>
  );
}
