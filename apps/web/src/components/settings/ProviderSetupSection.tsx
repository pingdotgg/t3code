import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  isProviderInstallActive,
  providerRuntimeState,
  vendorInstallerNote,
} from "@t3tools/client-runtime/provider-install";
import { isProviderSignInActive } from "@t3tools/client-runtime/provider-sign-in";
import { isProviderCheckPending } from "@t3tools/client-runtime/state/provider-instance-display";
import { providerVersionState } from "@t3tools/client-runtime/provider-update";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { ANTIGRAVITY_AUTH_METHODS, type AntigravityAuthMethod } from "@t3tools/contracts/settings";
import { T, useGT, useMessages } from "gt-react";
import { Fragment, type ReactNode, useRef, useState } from "react";

import { useFinishedToast } from "../../hooks/useFinishedToast";
import { ensureLocalApi } from "../../localApi";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";
import {
  type SignInKeyChoice,
  ProviderAuthenticationSection,
  SignInStatus,
} from "./ProviderAuthenticationSection";
import { textDirection } from "~/textDirection";
import { useFormattingLocale } from "~/i18n/I18nProvider";

interface ProviderSetupSectionProps {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly provider: ServerProvider | undefined;
  readonly binaryPath?: string | undefined;
  readonly enabled: boolean;
  readonly readOnly: boolean;
  // The name the user sees, such as "Antigravity" or "Claude Code".
  readonly displayName: string;
  // Antigravity can also download a runtime T3 Code manages, next to a CLI on PATH.
  readonly managedRuntime?: boolean;
  // The saved Antigravity sign-in method, when this section is for Antigravity.
  readonly authMethod?: AntigravityAuthMethod | undefined;
  // Saves a new Antigravity sign-in method, for the Gemini Enterprise fix-it prompt.
  readonly onAuthMethodChange?: ((authMethod: AntigravityAuthMethod) => void) | undefined;
}

export function readAntigravityAuthMethod(config: unknown): AntigravityAuthMethod {
  const value =
    config !== null && typeof config === "object" && "authMethod" in config
      ? config.authMethod
      : undefined;
  return (
    ANTIGRAVITY_AUTH_METHODS.find((method) => method.value === value)?.value ?? "oauth-personal"
  );
}

// The last runtime confirmed to advertise `oauth-business`; 1.5.30 no longer does.
const LAST_ANTIGRAVITY_ENTERPRISE_SIGN_IN = [1, 5, 27] as const;

/**
 * Whether a Gemini Enterprise (`oauth-business`) config needs moving to Google sign-in. An unknown
 * runtime version counts as new, because the managed runtime updates itself.
 */
export function antigravityEnterpriseSignInMoved(
  authMethod: AntigravityAuthMethod | undefined,
  runtimeVersion: string | null | undefined,
): boolean {
  if (authMethod !== "oauth-business") return false;
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(runtimeVersion ?? "");
  if (match === null) return true;
  const parsed = [Number(match[1]), Number(match[2]), Number(match[3])];
  for (let index = 0; index < 3; index++) {
    const difference = parsed[index]! - LAST_ANTIGRAVITY_ENTERPRISE_SIGN_IN[index]!;
    if (difference !== 0) return difference > 0;
  }
  return false;
}

/**
 * Install and sign-in for a provider that reports it can install itself, as Antigravity does. Rows
 * for a `SettingsSection`.
 */
export function ProviderSetupSection(
  props: ProviderSetupSectionProps & {
    readonly signInKey?: SignInKeyChoice | undefined;
    /** Shown in place of the account while a key is used instead. */
    readonly keyRow?: ReactNode;
  },
) {
  const gt = useGT();
  const name = props.displayName;
  const canSetUp = !props.readOnly && props.provider?.setup !== undefined;
  const installPhase = useEnvironmentQuery(
    canSetUp
      ? serverEnvironment.providerInstallState({
          environmentId: props.environmentId,
          input: { instanceId: props.instanceId },
        })
      : null,
    useMessages(),
  ).data?.phase;
  if (props.readOnly) {
    return (
      <SettingsRow title={gt`Setup unavailable`} description={gt`Provider setup is read-only.`} />
    );
  }
  if (props.provider?.setup === undefined) {
    return (
      <SettingsRow
        title={gt`Update required`}
        description={gt`Update this environment to manage ${{ name }}.`}
      />
    );
  }
  return (
    <Fragment key={`${props.environmentId}:${props.instanceId}`}>
      {props.onAuthMethodChange !== undefined &&
      antigravityEnterpriseSignInMoved(props.authMethod, props.provider.version) ? (
        <SettingsRow
          title={gt`Gemini Enterprise sign-in moved`}
          description={gt`Antigravity 1.5.30 removed the separate Gemini Enterprise sign-in, so sessions can't start. Switch to Google account, sign in with your Workspace account, and choose your Gemini Enterprise plan.`}
          control={
            <Button
              size="sm"
              variant="outline"
              onClick={() => props.onAuthMethodChange?.("oauth-personal")}
            >
              {gt`Switch to Google account`}
            </Button>
          }
        />
      ) : null}
      <ProviderInstallationRow {...props} provider={props.provider} />
      {props.keyRow ?? (
        <ProviderAuthenticationSection
          environmentId={props.environmentId}
          environmentLabel={props.environmentLabel}
          instanceId={props.instanceId}
          provider={props.provider}
          readOnly={false}
          justInstalled={installPhase === "succeeded"}
          signInKey={props.signInKey}
        />
      )}
    </Fragment>
  );
}

/** The program a provider runs, and what T3 Code can do about it. */
function useProviderRuntime({
  environmentId,
  instanceId,
  provider,
  enabled,
  readOnly,
  binaryPath,
  displayName: name,
  managedRuntime = false,
}: Omit<ProviderSetupSectionProps, "environmentLabel">) {
  const m = useMessages();
  const megabytes = new Intl.NumberFormat(useFormattingLocale(), {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const target = { environmentId, input: { instanceId } };
  const canSetUp = !readOnly && provider?.setup !== undefined;
  const auth = useEnvironmentQuery(
    canSetUp ? serverEnvironment.providerAuthState(target) : null,
    m,
  ).data;
  const query = useEnvironmentQuery(
    canSetUp ? serverEnvironment.providerInstallState(target) : null,
    m,
  );
  if (!canSetUp) return null;
  const installation = query.data;
  const customBinary = Boolean(binaryPath?.trim());
  const runtime = providerRuntimeState(
    provider,
    installation,
    { name, enabled, customBinary, managedRuntime },
    megabytes,
    m,
  );
  // A provider that is off isn't checked, so only what T3 Code downloaded itself is known. The
  // page's header offers version updates.
  const offer =
    runtime.install !== null &&
    installation !== null &&
    (enabled || runtime.installed) &&
    !(
      runtime.install.isUpdate &&
      providerVersionState(provider, { enabled, dispatching: false }, m).run !== null
    )
      ? runtime.install
      : null;
  return {
    query,
    installation,
    customBinary,
    runtime,
    offer,
    /** Replacing a program that works is no next step, so it waits in the provider's menu. */
    offerIsOptional: offer !== null && runtime.installed && !offer.isUpdate && !runtime.failed,
    locked: query.error !== null || isProviderSignInActive(auth),
  };
}

export interface ProviderMenuAction {
  readonly label: string;
  readonly destructive?: boolean;
  readonly disabled: boolean;
  readonly run: () => void;
}

/** What can be done to a program that already works, for the provider's own menu. */
export function useProviderProgramActions(
  props: ProviderSetupSectionProps,
): ReadonlyArray<ProviderMenuAction> {
  const m = useMessages();
  const gt = useGT();
  const { environmentId, environmentLabel, instanceId, displayName: name } = props;
  const target = { environmentId, input: { instanceId } };
  const options = { reportFailure: false, reportDefect: false };
  const startInstall = useAtomCommand(serverEnvironment.startProviderInstall, options);
  const removeInstall = useAtomCommand(serverEnvironment.removeProviderInstallation, options);
  const [pending, setPending] = useState(false);
  const program = useProviderRuntime(props);
  if (program === null) return [];

  async function run<A, E>(request: () => Promise<AtomCommandResult<A, E>>, failed: string) {
    setPending(true);
    const settled = await settlePromise(request);
    setPending(false);
    if (settled._tag === "Success" && settled.value._tag === "Success") return true;
    if (settled._tag === "Success" && isAtomCommandInterrupted(settled.value)) return false;
    const failure =
      settled._tag === "Success" && settled.value._tag === "Failure"
        ? squashAtomCommandFailure(settled.value)
        : undefined;
    toastManager.add({
      type: "error",
      title: failed,
      description: thrownErrorMessage(failure, m) ?? gt`Provider setup failed. Try again.`,
    });
    return false;
  }

  const disabled = pending || program.locked;
  return [
    ...(program.offer !== null && program.offerIsOptional
      ? [
          {
            label: program.offer.label,
            disabled,
            // The page shows the install once it runs.
            run: () => void run(() => startInstall(target), gt`Could not install ${{ name }}`),
          },
        ]
      : []),
    ...(program.runtime.canRemove
      ? [
          {
            label: gt`Remove downloaded runtime`,
            destructive: true,
            disabled,
            run: () =>
              void (async () => {
                const confirmed = await ensureLocalApi().dialogs.confirm(
                  gt`Remove the downloaded Antigravity runtime from ${{ environment: environmentLabel }}? Google sign-in and thread history are kept.`,
                  { variant: "destructive" },
                );
                if (
                  confirmed &&
                  (await run(
                    () => removeInstall(target),
                    gt`Could not remove the downloaded runtime`,
                  ))
                ) {
                  toastManager.add({
                    type: "success",
                    title: gt`Removed the downloaded runtime`,
                  });
                }
              })(),
          },
        ]
      : []),
  ];
}

type InstallAction = "install" | "cancel";

/** The provider's program, only while it is missing, on its way, outdated or broken. */
function ProviderInstallationRow(
  props: ProviderSetupSectionProps & { readonly provider: ServerProvider },
) {
  const { environmentId, instanceId, provider, enabled, displayName: name } = props;
  const m = useMessages();
  const gt = useGT();
  const target = { environmentId, input: { instanceId } };
  const commandOptions = { reportFailure: false, reportDefect: false };
  const startInstall = useAtomCommand(serverEnvironment.startProviderInstall, commandOptions);
  const cancelInstall = useAtomCommand(serverEnvironment.cancelProviderInstall, commandOptions);
  const [pending, setPending] = useState<InstallAction | null>(null);
  const pendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const program = useProviderRuntime(props);
  const installation = program?.installation;
  useFinishedToast(
    {
      running: isProviderInstallActive(installation),
      succeeded: installation?.phase === "succeeded",
    },
    gt`Installed ${{ name }}`,
  );
  if (program === null) return null;
  const { query: installQuery, runtime } = program;
  const offer = program.offerIsOptional ? null : program.offer;
  const failure = runtime.failed ? runtime.message : null;
  const problem = error ?? installQuery.error ?? failure;
  if (
    // The account row says when a check is still running.
    (runtime.installed || !enabled || isProviderCheckPending(provider)) &&
    runtime.running === null &&
    offer === null &&
    problem === null
  ) {
    return null;
  }

  const installerNote = offer === null ? null : vendorInstallerNote(provider, program.installation);
  const note =
    runtime.running !== null || !enabled || runtime.installed
      ? null
      : program.customBinary
        ? gt`Check the command below.`
        : provider.setup?.canInstall !== true
          ? gt`T3 Code can't install it here. Install it yourself or set its command below.`
          : installerNote === null
            ? null
            : m(installerNote);
  const message =
    failure === null && runtime.message !== runtime.status && runtime.message !== note
      ? runtime.message
      : null;
  const hasControl =
    installQuery.error !== null || Boolean(runtime.running?.operationId) || offer !== null;
  const disabled = pending !== null || program.locked;

  async function runCommand<A, E>(
    action: InstallAction,
    request: () => Promise<AtomCommandResult<A, E>>,
  ): Promise<boolean> {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    setPending(action);
    setError(null);
    const settled = await settlePromise(request);
    pendingRef.current = false;
    setPending(null);
    if (settled._tag === "Failure") {
      setError(gt`Provider setup failed. Try again.`);
      return false;
    }
    const result = settled.value;
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setError(
          failure instanceof Error
            ? (thrownErrorMessage(failure, m) ?? failure.message)
            : gt`Provider setup failed.`,
        );
      }
      return false;
    }
    return true;
  }

  const install = () => void runCommand("install", () => startInstall(target));

  return (
    <SettingsRow
      title={gt`Installation`}
      description={
        <SignInStatus busy={runtime.running !== null}>
          <span className="tabular-nums">{runtime.status}</span>
        </SignInStatus>
      }
      status={
        runtime.running?.percent != null || note || message || problem ? (
          <div className="space-y-1">
            {runtime.running?.percent != null ? (
              <DownloadProgress
                label={gt`${{ name }} download`}
                percent={runtime.running.percent}
              />
            ) : null}
            {note ? <p dir={textDirection(note)}>{note}</p> : null}
            {message ? <p className="[overflow-wrap:anywhere]">{message}</p> : null}
            {problem ? (
              <p role="alert" className="text-destructive [overflow-wrap:anywhere]">
                {problem}
              </p>
            ) : null}
          </div>
        ) : undefined
      }
      control={
        hasControl ? (
          <>
            {installQuery.error ? (
              <Button
                size="sm"
                variant="outline"
                disabled={installQuery.isPending}
                onClick={installQuery.refresh}
              >
                {installQuery.isPending ? <Spinner aria-hidden /> : null}
                <T>Retry</T>
              </Button>
            ) : runtime.running?.operationId ? (
              <Button
                size="sm"
                variant="ghost"
                aria-label={gt`Cancel installation`}
                disabled={pending !== null}
                onClick={() => {
                  const operationId = runtime.running?.operationId;
                  if (!operationId) return;
                  void runCommand("cancel", () =>
                    cancelInstall({ environmentId, input: { instanceId, operationId } }),
                  );
                }}
              >
                {pending === "cancel" ? <Spinner aria-hidden /> : null}
                <T>Cancel</T>
              </Button>
            ) : offer ? (
              <Button
                size="sm"
                variant={runtime.installed ? "outline" : "default"}
                disabled={disabled}
                onClick={install}
              >
                {pending === "install" ? <Spinner aria-hidden /> : null}
                {offer.label}
              </Button>
            ) : null}
          </>
        ) : undefined
      }
    />
  );
}

export function DownloadProgress({
  label,
  percent,
}: {
  readonly label: string;
  readonly percent: number;
}) {
  return (
    <progress
      aria-label={label}
      // Forced-colors mode repaints the track and fill as Canvas, and
      // appearance:auto cannot bring the native widget back: the
      // preflight border reset marks every <progress> as author-styled,
      // so Chromium keeps its fallback paint. Use system colors instead.
      className="block h-1 w-full max-w-80 appearance-none overflow-hidden rounded-full bg-muted forced-colors:border [&::-moz-progress-bar]:rounded-full [&::-moz-progress-bar]:bg-primary forced-colors:[&::-moz-progress-bar]:bg-[Highlight] [&::-webkit-progress-bar]:rounded-full [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:bg-primary forced-colors:[&::-webkit-progress-value]:bg-[Highlight]"
      value={percent}
      max={100}
    />
  );
}
