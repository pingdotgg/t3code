import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { hasManagedProgram, providerProgram } from "@t3tools/client-runtime/provider-install";
import { getProviderVersionLabel } from "@t3tools/client-runtime/provider-status";
import { providerVersionState } from "@t3tools/client-runtime/provider-update";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ServerProvider } from "@t3tools/contracts/server";
import { useGT, useMessages } from "gt-react-native";
import { type ReactNode, useRef, useState } from "react";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { Progress } from "../../components/ui/Progress";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import type { SettingsTarget } from "./settings-environment-filter";

type Environment = Pick<SettingsTarget, "environmentId" | "label">;

const COMMAND_OPTIONS = { reportFailure: false, reportDefect: false };

/** Runs one command at a time, and keeps why the last one failed. */
function useCommandRunner(fallback: string) {
  const m = useMessages();
  const running = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (command: () => Promise<AtomCommandResult<unknown, unknown>>) => {
    if (running.current) return;
    running.current = true;
    setPending(true);
    setError(null);
    const result = await command();
    running.current = false;
    setPending(false);
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    setError(
      failure instanceof Error ? (errorDisplayMessage(failure, m) ?? failure.message) : fallback,
    );
  };
  return { pending, error, setError, run };
}

/** Says when a provider's version is behind or unsupported, and updates it. */
export function ProviderVersionSection({
  environment,
  provider,
  enabled,
  locked,
}: {
  readonly environment: Environment;
  readonly provider: ServerProvider;
  readonly enabled: boolean;
  readonly locked: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const update = useAtomCommand(serverEnvironment.updateProvider, COMMAND_OPTIONS);
  const { pending, error, setError, run } = useCommandRunner(
    gt`The provider update command could not be started.`,
  );
  const [copied, setCopied] = useState<string | null>(null);
  const version = providerVersionState(provider, { enabled, dispatching: pending }, m);
  const { advisory, available, isUpdating } = version;
  if (advisory === null && !isUpdating && error === null) return null;
  const command = advisory?.updateCommand ?? null;
  const installed = getProviderVersionLabel(provider.version);
  const byHand = command !== null && version.run === null && provider.enabled;
  const footer = [
    advisory?.detail,
    byHand ? gt`Update this provider on the environment's machine.` : undefined,
  ]
    .filter(Boolean)
    .join("\n");
  const showsUpdate = isUpdating || (version.run !== null && !locked);
  return (
    <SettingsSection
      title={advisory?.title ?? gt`Updating`}
      separated
      problem={error ?? version.problem ?? undefined}
      footer={footer === "" ? undefined : footer}
    >
      {installed === null ? null : (
        <ListRowLayout label={gt`Installed version`} detail={installed} />
      )}
      {available === null ? null : (
        <ListRowLayout
          label={available.kind === "latest" ? gt`Latest version` : gt`Recommended version`}
          detail={available.version}
        />
      )}
      {showsUpdate ? (
        <ListActionRow
          icon="arrow.up.circle"
          label={isUpdating ? gt`Updating` : version.run!.label}
          {...(version.progress === null ? {} : { description: version.progress })}
          loading={isUpdating}
          onPress={() => {
            const targetVersion = version.run?.targetVersion;
            void run(() =>
              update({
                environmentId: environment.environmentId,
                input: {
                  provider: provider.driver,
                  instanceId: provider.instanceId,
                  ...(targetVersion === undefined ? {} : { targetVersion }),
                },
              }),
            );
          }}
        />
      ) : null}
      {command === null ? null : (
        <Text key="command" selectable className="px-4 py-3 font-mono text-sm text-foreground">
          {command}
        </Text>
      )}
      {command === null ? null : (
        <ListActionRow
          key="copy"
          icon="doc.on.doc"
          label={copied === command ? gt`Copied` : gt`Copy update command`}
          onPress={() => {
            void tryCopyTextWithHaptic(command, { target: "update command" }).then((done) => {
              if (done) setCopied(command);
              else setError(gt`Could not copy the update command.`);
            });
          }}
        />
      )}
    </SettingsSection>
  );
}

/** The program T3 Code downloads for a provider: its state, replacing it and removing it. */
export function ProviderProgramSection({
  environment,
  provider,
  config,
  enabled,
  locked,
  footer,
  children,
}: {
  readonly environment: Environment;
  readonly provider: ServerProvider | undefined;
  readonly config: unknown;
  readonly enabled: boolean;
  readonly locked: boolean;
  readonly footer?: string;
  /** Rows of the page's own, which show without a program too. */
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const megabytes = new Intl.NumberFormat(useFormattingLocale(), {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const { environmentId } = environment;
  const target =
    provider !== undefined && !locked && hasManagedProgram(provider, config)
      ? { environmentId, input: { instanceId: provider.instanceId } }
      : null;
  const auth = useEnvironmentQuery(target && serverEnvironment.providerAuthState(target));
  const installation = useEnvironmentQuery(
    target && serverEnvironment.providerInstallState(target),
  );
  const install = useAtomCommand(serverEnvironment.startProviderInstall, COMMAND_OPTIONS);
  const cancel = useAtomCommand(serverEnvironment.cancelProviderInstall, COMMAND_OPTIONS);
  const remove = useAtomCommand(serverEnvironment.removeProviderInstallation, COMMAND_OPTIONS);
  const { pending, error, run } = useCommandRunner(gt`Provider setup failed. Try again.`);
  const program =
    target === null || provider === undefined
      ? null
      : providerProgram(
          provider,
          config,
          installation.data,
          {
            enabled,
            updateOffered:
              providerVersionState(provider, { enabled, dispatching: false }, m).run !== null,
          },
          megabytes,
          m,
        );
  if (program === null && !children) return null;
  const signingIn =
    auth.data?.phase === "starting" ||
    auth.data?.phase === "waiting" ||
    auth.data?.phase === "verifying";
  // Without its state, nothing here can be trusted to still apply.
  const disabled = pending || signingIn || auth.error !== null || installation.error !== null;
  const operationId = program?.running?.operationId;
  const confirmRemoval = () =>
    void Dialog.confirm({
      title: gt`Remove the downloaded ${{ provider: program!.name }} runtime from ${{ environment: environment.label }}?`,
      message: gt`Your sign-in and thread history are kept.`,
      confirmText: gt`Remove`,
      destructive: true,
      onConfirm: () => void run(() => remove(target!)),
    });
  return (
    <SettingsSection
      title={gt`Runtime`}
      separated
      problem={error ?? installation.error ?? program?.problem ?? undefined}
      footer={[...(program?.notes ?? []), footer].filter(Boolean).join("\n") || undefined}
    >
      {program === null ? null : (
        <ListRowLayout key="status" label={program.name} description={program.status} />
      )}
      {program?.running ? (
        <Progress
          key="progress"
          className="px-4 py-3"
          percent={program.running.percent ?? undefined}
          label={gt`Installing ${{ provider: program.name }}`}
        />
      ) : null}
      {operationId ? (
        <ListActionRow
          key="cancel"
          icon="xmark.circle"
          label={gt`Cancel installation`}
          disabled={pending}
          onPress={() =>
            void run(() => cancel({ environmentId, input: { ...target!.input, operationId } }))
          }
        />
      ) : null}
      {program?.action ? (
        <ListActionRow
          key="install"
          icon="arrow.down.circle"
          label={program.action}
          disabled={disabled}
          onPress={() => void run(() => install(target!))}
        />
      ) : null}
      {program?.canRemove ? (
        <ListActionRow
          key="remove"
          icon="trash"
          tone="danger"
          label={gt`Remove downloaded runtime`}
          disabled={disabled}
          onPress={confirmRemoval}
        />
      ) : null}
      {children}
    </SettingsSection>
  );
}
