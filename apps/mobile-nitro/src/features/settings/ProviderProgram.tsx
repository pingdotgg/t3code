import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { hasManagedProgram, providerProgram } from "@t3tools/client-runtime/provider-install";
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
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { confirm } from "../../ui/uikit.ts";
import { ActionRow, TextBlock } from "./controls.tsx";
import type { SettingsTarget } from "./EnvironmentPicker.tsx";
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
  const m = useMessages();
  const { pending, error, run } = useCommandRunner(
    m(msg("The provider update command could not be started.")),
  );
  const [copied, setCopied] = useState<string | null>(null);
  const version = providerVersionState(provider, { enabled, dispatching: pending }, m);
  const { advisory, available, installed, isUpdating } = version;
  const problem = isUpdating ? undefined : (error ?? version.problem ?? undefined);
  if (advisory === null && !isUpdating && error === null) return null;
  const command = advisory?.updateCommand ?? null;
  const byHand = command !== null && version.run === null && provider.enabled;
  const showsUpdate = isUpdating || (version.run !== null && !locked);
  const footer = [
    version.note,
    byHand ? m(msg("Update this provider on the environment's machine.")) : undefined,
  ]
    .filter(Boolean)
    .join("\n");
  return (
    <GroupedSection
      title={advisory?.title ?? (isUpdating ? m(msg("Updating")) : m(msg("Update failed")))}
      separated
      problem={showsUpdate ? undefined : problem}
      {...(footer === "" ? {} : { footer })}
    >
      {installed === null ? null : (
        <GroupedRow key="installed" title={m(msg("Installed version"))} detail={installed} />
      )}
      {available === null ? null : (
        <GroupedRow
          key="available"
          title={
            available.kind === "latest" ? m(msg("Latest version")) : m(msg("Recommended version"))
          }
          detail={available.version}
        />
      )}
      {showsUpdate ? (
        <ActionRow
          key="update"
          icon="arrow.up.circle"
          title={version.run?.label ?? m(msg("Updating"))}
          busyTitle={m(msg("Updating"))}
          busy={isUpdating}
          detail={version.step ?? undefined}
          problem={problem}
          onPress={() => {
            const targetVersion = version.run?.targetVersion;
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
          }}
        />
      ) : null}
      {command === null ? null : <TextBlock key="command" lines={[command]} />}
      {command === null ? null : (
        <ActionRow
          key="copy"
          icon="doc.on.doc"
          title={copied === command ? m(msg("Copied")) : m(msg("Copy update command"))}
          onPress={() => {
            copyText(command);
            setCopied(command);
          }}
        />
      )}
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
  if (program === null && !children) return null;
  const phase = AsyncResult.getOrElse(authResult, () => null)?.phase;
  const unread = authResult._tag === "Failure" || installResult._tag === "Failure";
  // Without its state, nothing here can be trusted to still apply.
  const disabled =
    pending || phase === "starting" || phase === "waiting" || phase === "verifying" || unread;
  const operationId = program?.running?.operationId;
  const notes = [...(program?.notes ?? []), footer].filter(Boolean).join("\n");
  const removeRuntime = async () => {
    const confirmed = await confirm({
      title: m(
        msg`Remove the downloaded ${{ provider: program!.name }} runtime from ${{ environment: environment.label }}?`,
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
  return (
    <GroupedSection
      title={m(msg("Runtime"))}
      separated
      problem={
        error ??
        (installResult._tag === "Failure"
          ? m(msg("Could not read the installation state."))
          : program?.problem) ??
        undefined
      }
      {...(notes === "" ? {} : { footer: notes })}
    >
      {program === null ? null : (
        <TextBlock key="status" title={program.name} lines={[program.status]} />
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
          onPress={() => void removeRuntime()}
        />
      ) : null}
      {children}
    </GroupedSection>
  );
}
