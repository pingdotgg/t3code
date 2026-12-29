import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { hasManagedProgram, providerProgram } from "@t3tools/client-runtime/provider-install";
import { providerVersionRow } from "@t3tools/client-runtime/provider-page-text";
import { providerVersionState } from "@t3tools/client-runtime/provider-update";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ServerProvider } from "@t3tools/contracts/server";
import { useGT, useMessages } from "gt-react-native";
import { type ReactNode, useRef, useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { Progress } from "../../components/ui/Progress";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProblemRow, useReasonAlert } from "./components/ProblemRow";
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
  return { pending, error, run };
}

const PROVIDER_VERSION_ICONS = {
  update: "arrow.up.circle",
  copy: "doc.on.doc",
  explain: "info.circle",
} as const;

/** One row that updates a provider whose version is behind or unsupported. */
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
  const showReason = useReasonAlert();
  const updateProvider = useAtomCommand(serverEnvironment.updateProvider, COMMAND_OPTIONS);
  const { pending, error, run } = useCommandRunner(
    gt`The provider update command could not be started.`,
  );
  const [copied, setCopied] = useState<string | null>(null);
  const row = providerVersionRow(
    provider,
    { enabled, locked, dispatching: pending, error, environment: environment.label },
    m,
  );
  if (row === null) return null;
  const { does, failure } = row;
  const update = (targetVersion: string | undefined) =>
    void run(() =>
      updateProvider({
        environmentId: environment.environmentId,
        input: {
          provider: provider.driver,
          instanceId: provider.instanceId,
          ...(targetVersion === undefined ? {} : { targetVersion }),
        },
      }),
    );
  const press = () => {
    if (does.kind === "explain") {
      showReason(row.label, does.text);
    } else if (does.kind === "copy") {
      void tryCopyTextWithHaptic(does.command, { target: "update command" }).then((done) => {
        if (done) setCopied(does.command);
      });
    } else if (failure === null) {
      update(does.targetVersion);
    } else {
      showReason(gt`Update failed`, failure, () => update(does.targetVersion));
    }
  };
  return (
    <SettingsSection footer={row.footer ?? undefined}>
      <ListActionRow
        icon={PROVIDER_VERSION_ICONS[does.kind]}
        label={does.kind === "copy" && copied === does.command ? gt`Copied` : row.label}
        loading={row.isUpdating}
        problem={failure === null || does.kind !== "update" ? undefined : gt`Update failed`}
        onPress={press}
      />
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
  const signingIn =
    auth.data?.phase === "starting" ||
    auth.data?.phase === "waiting" ||
    auth.data?.phase === "verifying";
  // Without its state, nothing here can be trusted to still apply.
  const disabled = pending || signingIn || auth.error !== null || installation.error !== null;
  const operationId = program?.running?.operationId;
  const problem = error ?? installation.error ?? program?.problem ?? null;
  const confirmRemoval = (name: string) =>
    void Dialog.confirm({
      title: gt`Remove the downloaded ${{ provider: name }} runtime from ${{ environment: environment.label }}?`,
      message: gt`Your sign-in and thread history are kept.`,
      confirmText: gt`Remove`,
      destructive: true,
      onConfirm: () => void run(() => remove(target!)),
    });
  const hasRows =
    children ||
    problem !== null ||
    program?.status ||
    program?.running ||
    program?.action ||
    program?.canRemove;
  if (!hasRows) return null;
  return (
    <SettingsSection
      title={gt`Runtime`}
      separated
      footer={[...(program?.notes ?? []), footer].filter(Boolean).join("\n") || undefined}
    >
      {!program?.status ? null : (
        <ListRowLayout key="status" label={program.name} description={program.status} />
      )}
      {problem === null ? null : (
        <ProblemRow key="problem" title={gt`Something went wrong`} reason={problem} />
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
          onPress={() => confirmRemoval(program.name)}
        />
      ) : null}
      {children}
    </SettingsSection>
  );
}
