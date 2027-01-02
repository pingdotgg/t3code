import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { hasManagedProgram, providerProgram } from "@t3tools/client-runtime/provider-install";
import { providerVersionRow } from "@t3tools/client-runtime/provider-page-text";
import { providerVersionState } from "@t3tools/client-runtime/provider-update";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ProviderAuthState, ProviderInstallState } from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { type ReactNode, useRef, useState } from "react";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { copyText } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { confirm } from "../../ui/uikit.ts";
import { ActionRow, StatusRow } from "./controls.tsx";
import type { SettingsTarget } from "./EnvironmentPicker.tsx";
import { ProblemRow, showReason } from "./ProblemRow.tsx";
import { InstallProgress } from "./ProvidersScreen.tsx";

type Environment = Pick<SettingsTarget, "environmentId" | "label">;

const NO_AUTH_ATOM = Atom.make(AsyncResult.initial<ProviderAuthState>(false)).pipe(
  Atom.withLabel("nitro:provider-program:no-auth"),
);
const NO_INSTALLATION_ATOM = Atom.make(AsyncResult.initial<ProviderInstallState>(false)).pipe(
  Atom.withLabel("nitro:provider-program:no-installation"),
);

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
  const m = useMessages();
  const { pending, error, run } = useCommandRunner(
    m(msg("The provider update command could not be started.")),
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
      runAtomCommand(appAtomRegistry, serverEnvironment.updateProvider, {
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
      void showReason(row.label, does.text);
    } else if (does.kind === "copy") {
      void copyText(does.command).catch(() => undefined);
      setCopied(does.command);
    } else if (failure === null) {
      update(does.targetVersion);
    } else {
      void showReason(m(msg("Update failed")), failure, () => update(does.targetVersion));
    }
  };
  return (
    <GroupedSection {...(row.footer === null ? {} : { footer: row.footer })}>
      <ActionRow
        icon={PROVIDER_VERSION_ICONS[does.kind]}
        title={does.kind === "copy" && copied === does.command ? m(msg("Copied")) : row.label}
        busyTitle={row.label}
        busy={row.isUpdating}
        spinner
        problem={failure === null || does.kind !== "update" ? undefined : m(msg("Update failed"))}
        onPress={press}
      />
    </GroupedSection>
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
  const authResult = useAtomValue(
    target === null ? NO_AUTH_ATOM : serverEnvironment.providerAuthState(target),
  );
  const installResult = useAtomValue(
    target === null ? NO_INSTALLATION_ATOM : serverEnvironment.providerInstallState(target),
  );
  const { pending, error, run } = useCommandRunner(m(msg("Provider setup failed. Try again.")));
  const program =
    target === null || provider === undefined
      ? null
      : providerProgram(
          provider,
          config,
          AsyncResult.getOrElse(installResult, () => null),
          {
            enabled,
            updateOffered:
              providerVersionState(provider, { enabled, dispatching: false }, m).run !== null,
          },
          megabytes,
          m,
        );
  const phase = AsyncResult.getOrElse(authResult, () => null)?.phase;
  const unread = authResult._tag === "Failure" || installResult._tag === "Failure";
  // Without its state, nothing here can be trusted to still apply.
  const disabled =
    pending || phase === "starting" || phase === "waiting" || phase === "verifying" || unread;
  const operationId = program?.running?.operationId;
  const problem =
    error ??
    (installResult._tag === "Failure" ? m(msg("Could not read the installation state.")) : null) ??
    program?.problem ??
    null;
  const notes = [...(program?.notes ?? []), footer].filter(Boolean).join("\n");
  const removeRuntime = async (name: string) => {
    const confirmed = await confirm({
      title: m(
        msg`Remove the downloaded ${{ provider: name }} runtime from ${{ environment: environment.label }}?`,
      ),
      message: m(msg("Your sign-in and thread history are kept.")),
      confirmText: m(msg("Remove")),
      destructive: true,
    });
    if (!confirmed) return;
    await run(() =>
      runAtomCommand(appAtomRegistry, serverEnvironment.removeProviderInstallation, target!),
    );
  };
  const hasRows =
    children ||
    problem !== null ||
    program?.status ||
    program?.running ||
    program?.action ||
    program?.canRemove;
  if (!hasRows) return null;
  return (
    <GroupedSection
      title={m(msg("Runtime"))}
      separated
      {...(notes === "" ? {} : { footer: notes })}
    >
      {!program?.status ? null : (
        <StatusRow key="status" title={program.name} line={program.status} />
      )}
      {problem === null ? null : (
        <ProblemRow key="problem" title={m(msg("Something went wrong"))} reason={problem} />
      )}
      {program?.running && program.running.percent !== null ? (
        <InstallProgress key="progress" percent={program.running.percent} />
      ) : null}
      {operationId ? (
        <ActionRow
          key="cancel"
          icon="xmark.circle"
          title={m(msg("Cancel installation"))}
          disabled={pending}
          onPress={() =>
            void run(() =>
              runAtomCommand(appAtomRegistry, serverEnvironment.cancelProviderInstall, {
                environmentId,
                input: { ...target!.input, operationId },
              }),
            )
          }
        />
      ) : null}
      {program?.action ? (
        <ActionRow
          key="install"
          icon="arrow.down.circle"
          title={program.action}
          disabled={disabled}
          onPress={() =>
            void run(() =>
              runAtomCommand(appAtomRegistry, serverEnvironment.startProviderInstall, target!),
            )
          }
        />
      ) : null}
      {program?.canRemove ? (
        <ActionRow
          key="remove"
          icon="trash"
          title={m(msg("Remove downloaded runtime"))}
          destructive
          disabled={disabled}
          onPress={() => void removeRuntime(program.name)}
        />
      ) : null}
      {children}
    </GroupedSection>
  );
}
