import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { m } from "~/i18n/messages";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  ANTIGRAVITY_AUTH_METHODS,
  type AntigravityAuthMethod,
  type EnvironmentId,
  type ProviderInstallState,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon, Trash2Icon } from "lucide-react";
import { useRef, useState } from "react";

import { ensureLocalApi } from "../../localApi";
import { useEnvironmentQuery } from "../../state/query";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertAction, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Meter } from "../ui/meter";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Text } from "../ui/text";
import { WizardFooter, WizardPanel } from "../ui/wizard";
import { ProviderAuthenticationSection } from "./ProviderAuthenticationSection";
import { getProviderVersionLabel } from "./providerStatus";
import { SettingsRow } from "./settingsLayout";

interface ProviderSetupSectionProps {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly provider: ServerProvider | undefined;
  readonly binaryPath?: string | undefined;
  readonly authMethod?: AntigravityAuthMethod | undefined;
  readonly enabled: boolean;
  readonly readOnly: boolean;
  readonly onEnable: () => void;
  // The name the user sees, such as "Antigravity" or "Claude Code".
  readonly displayName: string;
  // Antigravity can also download a runtime T3 Code manages, next to a CLI on PATH.
  readonly managedRuntime?: boolean;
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

function formatMegabytes(bytes: number): string {
  return (bytes / 1_000_000).toFixed(1);
}

function AntigravityInstallProgressPanel({
  installation,
  name,
}: {
  readonly installation: ProviderInstallState;
  readonly name: string;
}) {
  const gt = useGT();
  const isDownloading = installation.phase === "downloading";
  const hasKnownTotal =
    isDownloading && installation.totalBytes !== null && installation.totalBytes > 0;
  const percent = hasKnownTotal
    ? Math.min(100, Math.round((installation.downloadedBytes / installation.totalBytes!) * 100))
    : null;
  const phaseTitle = isDownloading
    ? gt`Downloading ${{ name }}`
    : installation.phase === "extracting"
      ? gt`Extracting ${{ name }}`
      : gt`Verifying runtime`;
  const sizeMetric = isDownloading
    ? hasKnownTotal
      ? gt`${{ downloaded: formatMegabytes(installation.downloadedBytes) }} / ${{ total: formatMegabytes(installation.totalBytes!) }} MB`
      : gt`${{ downloaded: formatMegabytes(installation.downloadedBytes) }} MB`
    : installation.phase === "extracting"
      ? gt`Step 2 of 3`
      : gt`Step 3 of 3`;
  const meterValue = isDownloading ? (hasKnownTotal ? installation.downloadedBytes : 0) : 100;
  const meterMax = isDownloading ? (hasKnownTotal ? installation.totalBytes! : 100) : 100;

  return (
    <div className="space-y-2 rounded-control border border-divider surface-card-fill p-3">
      <div className="flex items-baseline justify-between gap-3">
        <span role="status" className="flex min-w-0 items-center gap-2 text-label text-foreground">
          <Spinner size="xs" tone="muted" />
          <span className="truncate">{phaseTitle}</span>
        </span>
        <div className="flex shrink-0 items-baseline gap-2 font-mono text-meta tabular-nums">
          <span className="text-muted-foreground">{sizeMetric}</span>
          {percent !== null ? <span className="text-foreground">{`${percent}%`}</span> : null}
        </div>
      </div>
      <Meter
        role="progressbar"
        size="sm"
        aria-label={gt`${{ name }} download`}
        value={meterValue}
        max={meterMax}
      />
    </div>
  );
}

/** Install and sign-in for a provider that reports it can install itself, as Antigravity does. */
export function ProviderSetupSection(props: ProviderSetupSectionProps) {
  const gt = useGT();
  const name = props.displayName;
  return (
    <section
      aria-label={gt`${{ name }} setup`}
      className="@container/setup divide-y divide-divider [&_[data-slot=settings-row]]:rounded-none"
    >
      {props.readOnly ? (
        <SettingsRow title={gt`Setup unavailable`} description={gt`Provider setup is read-only.`} />
      ) : props.provider?.setup === undefined ? (
        <SettingsRow
          title={gt`Update required`}
          description={gt`Update this environment to manage ${{ name }}.`}
        />
      ) : (
        <ProviderSetupActions
          key={`${props.environmentId}:${props.instanceId}`}
          environmentId={props.environmentId}
          environmentLabel={props.environmentLabel}
          instanceId={props.instanceId}
          provider={props.provider}
          binaryPath={props.binaryPath}
          authMethod={props.authMethod ?? "oauth-personal"}
          enabled={props.enabled}
          onEnable={props.onEnable}
          presentation="settings"
          name={name}
          managedRuntime={props.managedRuntime ?? false}
        />
      )}
    </section>
  );
}

export function ProviderWizardAntigravitySetupStep({
  environmentId,
  environmentLabel,
  instanceId,
  binaryPath,
  authMethod = "oauth-personal",
  onFinish,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly binaryPath?: string | undefined;
  readonly authMethod?: AntigravityAuthMethod | undefined;
  readonly onFinish: () => void;
}) {
  const gt = useGT();
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const provider = providers.find((candidate) => candidate.instanceId === instanceId);

  if (!provider || provider.setup === undefined) {
    return (
      <>
        <WizardPanel>
          <div className="rounded-card surface-card p-4">
            <div role="status" className="flex items-center gap-3">
              <Spinner size="sm" tone="muted" />
              <div className="min-w-0 space-y-0.5">
                <Text variant="label" tone="strong" render={<p />}>
                  {gt`Checking the Antigravity runtime.`}
                </Text>
                <p className="text-meta text-muted-foreground">
                  <T>Preparing installation and sign-in options…</T>
                </p>
              </div>
            </div>
          </div>
        </WizardPanel>
        <WizardFooter>
          <Button size="sm" variant="secondary" onClick={onFinish}>
            <T>Skip for now</T>
          </Button>
        </WizardFooter>
      </>
    );
  }

  return (
    <ProviderSetupActions
      key={`${environmentId}:${instanceId}`}
      environmentId={environmentId}
      environmentLabel={environmentLabel}
      instanceId={instanceId}
      provider={provider}
      binaryPath={binaryPath}
      authMethod={authMethod}
      enabled={provider.enabled}
      presentation="wizard"
      onFinish={onFinish}
      name={provider.displayName ?? gt`Antigravity`}
      managedRuntime
    />
  );
}

function ProviderSetupActions({
  environmentId,
  environmentLabel,
  instanceId,
  provider,
  enabled,
  binaryPath,
  onEnable,
  presentation,
  onFinish,
  name,
  managedRuntime,
}: Pick<
  ProviderSetupSectionProps,
  "environmentId" | "environmentLabel" | "instanceId" | "enabled" | "binaryPath"
> & {
  readonly provider: ServerProvider;
  readonly authMethod: AntigravityAuthMethod;
  readonly onEnable?: (() => void) | undefined;
  readonly presentation: "settings" | "wizard";
  readonly onFinish?: (() => void) | undefined;
  readonly name: string;
  readonly managedRuntime: boolean;
}) {
  const gt = useGT();
  const target = { environmentId, input: { instanceId } };
  const authQuery = useEnvironmentQuery(serverEnvironment.providerAuthState(target), useMessages());
  const installQuery = useEnvironmentQuery(
    serverEnvironment.providerInstallState(target),
    useMessages(),
  );
  const auth = authQuery.data;
  const installation = installQuery.data;
  const commandOptions = { reportFailure: false, reportDefect: false };
  const startInstall = useAtomCommand(serverEnvironment.startProviderInstall, commandOptions);
  const cancelInstall = useAtomCommand(serverEnvironment.cancelProviderInstall, commandOptions);
  const removeInstall = useAtomCommand(
    serverEnvironment.removeProviderInstallation,
    commandOptions,
  );
  const [pendingLabel, setPendingLabel] = useState<string | null>(null);
  const pendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);

  const authActive =
    auth?.phase === "starting" || auth?.phase === "waiting" || auth?.phase === "verifying";
  const installActive =
    installation?.phase === "downloading" ||
    installation?.phase === "extracting" ||
    installation?.phase === "verifying";
  const usesCustomBinary = Boolean(binaryPath?.trim());
  const installed =
    provider.installed || (!usesCustomBinary && installation?.installedVersion != null);
  const signedIn =
    provider.auth.status === "authenticated" ||
    (provider.auth.status === "unknown" && auth?.phase === "succeeded");
  const queryError = authQuery.error ?? installQuery.error;
  const actionsDisabled = pendingLabel !== null || queryError !== null;
  const installedVersionLabel = getProviderVersionLabel(installation?.installedVersion);

  const runtimeDescription = installActive
    ? gt`Installing on ${{ environment: environmentLabel }}…`
    : installed
      ? usesCustomBinary
        ? gt`Uses the custom binary path below. Installation keeps that path.`
        : installedVersionLabel
          ? gt`Installed on ${{ environment: environmentLabel }} (${{ version: installedVersionLabel }}).`
          : gt`Installed on ${{ environment: environmentLabel }}.`
      : usesCustomBinary
        ? enabled
          ? gt`The configured ${{ name }} binary is unavailable.`
          : gt`The configured ${{ name }} binary has not been checked.`
        : !provider.setup?.canInstall
          ? gt`Automatic installation unavailable. Set a binary path or use another environment.`
          : installation === null
            ? gt`Checking ${{ name }}.`
            : installation.totalBytes
              ? gt`Not installed (${{ size: Math.ceil(installation.totalBytes / 1_000_000) }} MB download).`
              : gt`Not installed on ${{ environment: environmentLabel }}.`;

  const installButtonLabel = installation?.installedVersion
    ? installation.version && installation.version !== installation.installedVersion
      ? gt`Update ${{ name }}`
      : gt`Reinstall ${{ name }}`
    : installation?.phase === "failed" || installation?.phase === "cancelled"
      ? gt`Retry installation`
      : installed
        ? gt`Install managed runtime`
        : gt`Install ${{ name }}`;

  const hasUpdateAvailable =
    Boolean(installation?.installedVersion) &&
    Boolean(installation?.version) &&
    installation?.version !== installation?.installedVersion;

  async function runCommand<A, E>(
    label: string,
    request: () => Promise<AtomCommandResult<A, E>>,
  ): Promise<boolean> {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    setPendingLabel(label);
    setError(null);
    const settled = await settlePromise(request);
    pendingRef.current = false;
    setPendingLabel(null);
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

  async function removeRuntime() {
    const confirmed = await ensureLocalApi().dialogs.confirm(
      gt`Remove the downloaded Antigravity runtime from ${{ environment: environmentLabel }}? Google sign-in and thread history are kept.`,
    );
    if (confirmed) {
      await runCommand(gt`Removing runtime`, () => removeInstall(target));
    }
  }

  function handleStartInstall() {
    void runCommand(gt`Starting installation`, () => startInstall(target));
  }

  function handleCancelInstall() {
    const operationId = installation?.operationId;
    if (!operationId) return;
    void runCommand(gt`Cancelling installation`, () =>
      cancelInstall({ environmentId, input: { instanceId, operationId } }),
    );
  }

  const effectiveProvider: ServerProvider = installed ? { ...provider, installed: true } : provider;

  if (presentation === "wizard") {
    const ready = installed && signedIn;
    return (
      <>
        <WizardPanel>
          <div className="space-y-3">
            <p className="sr-only" role="status">
              {pendingLabel ? `${pendingLabel}.` : null}
            </p>
            <div className="space-y-3 rounded-card surface-card p-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex min-w-0 flex-1 items-start gap-3">
                  {installed && !installActive ? (
                    <span
                      aria-hidden
                      className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-success-tint text-success-foreground"
                    >
                      <CheckIcon className="size-3.5" />
                    </span>
                  ) : null}
                  <div className="min-w-0 space-y-0.5">
                    <Text variant="label" tone="strong" render={<p />}>
                      {gt`Runtime`}
                    </Text>
                    {/* A status region, so a finished install is announced. */}
                    <p role="status" className="text-meta text-muted-foreground">
                      {runtimeDescription}
                    </p>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {installActive && installation?.operationId ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={actionsDisabled}
                      onClick={handleCancelInstall}
                    >
                      <T>Cancel installation</T>
                    </Button>
                  ) : !installActive &&
                    provider.setup?.canInstall &&
                    (!installed || hasUpdateAvailable) ? (
                    <Button
                      size="sm"
                      variant={installed ? "secondary" : "default"}
                      disabled={actionsDisabled || authActive}
                      onClick={handleStartInstall}
                    >
                      {installButtonLabel}
                    </Button>
                  ) : null}
                </div>
              </div>
              {installActive && installation ? (
                <AntigravityInstallProgressPanel installation={installation} name={name} />
              ) : null}
              {!installActive && installation?.message ? (
                <Alert
                  variant={installation.phase === "failed" ? "error" : "default"}
                  // Only a failure interrupts; a cancelled install or a note is read politely.
                  role={installation.phase === "failed" ? "alert" : "status"}
                >
                  <AlertDescription>{installation.message}</AlertDescription>
                </Alert>
              ) : null}
            </div>

            {installed ? (
              <ProviderAuthenticationSection
                environmentId={environmentId}
                environmentLabel={environmentLabel}
                instanceId={instanceId}
                provider={effectiveProvider}
                readOnly={false}
                presentation="inline"
              />
            ) : (
              <div className="rounded-card surface-card p-4 opacity-64">
                <Text variant="label" tone="strong" render={<p />}>
                  {gt`Account`}
                </Text>
                <p className="mt-0.5 text-meta text-muted-foreground">
                  <T>Install Antigravity above before signing in.</T>
                </p>
              </div>
            )}

            {error || queryError ? (
              <Alert variant="error">
                <AlertDescription>{error ?? queryError}</AlertDescription>
                {queryError ? (
                  <AlertAction>
                    <Button
                      size="xs"
                      variant="secondary"
                      onClick={() => {
                        authQuery.refresh();
                        installQuery.refresh();
                      }}
                    >
                      <T>Retry setup status</T>
                    </Button>
                  </AlertAction>
                ) : null}
              </Alert>
            ) : null}
          </div>
        </WizardPanel>
        <WizardFooter>
          <Button
            size="sm"
            variant={ready ? "default" : "secondary"}
            disabled={installActive || authActive}
            onClick={onFinish}
          >
            {ready ? gt`Done` : gt`Skip for now`}
          </Button>
        </WizardFooter>
      </>
    );
  }

  return (
    <div className="divide-y divide-divider">
      {/* Keep the live region first so sibling divider rules do not add a divider after the last visible
       * row. */}
      <p className="sr-only" role="status">
        {pendingLabel ? `${pendingLabel}.` : null}
      </p>
      {!enabled && onEnable ? (
        <SettingsRow
          title={gt`Setup`}
          description={gt`Enable Antigravity on ${{ environment: environmentLabel }} to install and sign in.`}
          control={
            <Button size="sm" variant="secondary" onClick={onEnable}>
              <T>Enable Antigravity</T>
            </Button>
          }
        />
      ) : null}
      <SettingsRow
        title={gt`Runtime`}
        // A status region, so a finished install is announced once its progress line is gone.
        description={<span role="status">{runtimeDescription}</span>}
        control={
          installActive && installation?.operationId ? (
            <Button
              size="sm"
              variant="secondary"
              disabled={actionsDisabled}
              onClick={handleCancelInstall}
            >
              <T>Cancel installation</T>
            </Button>
          ) : !installActive &&
            provider.setup?.canInstall &&
            !usesCustomBinary &&
            (managedRuntime ||
              !installed ||
              // The vendor scripts (Claude Code, and Codex outside ChatGPT account mode)
              // stop at an installed CLI, so they cannot reinstall it.
              (installation?.installedVersion &&
                provider.driver !== "claudeAgent" &&
                provider.driver !== "codex")) ? (
            <div className="flex shrink-0 items-center gap-1.5">
              {installation?.canRemove ? (
                <SharedTooltipTrigger
                  render={
                    <Button
                      size="icon-sm"
                      variant="ghost-destructive"
                      aria-label={gt`Remove downloaded runtime`}
                      disabled={actionsDisabled || authActive}
                      onClick={() => void removeRuntime()}
                    />
                  }
                  label={
                    <>
                      <T>Remove downloaded runtime</T>
                    </>
                  }
                >
                  <Trash2Icon className="size-3.5" />
                </SharedTooltipTrigger>
              ) : null}
              <Button
                size="sm"
                variant="secondary"
                disabled={actionsDisabled || authActive}
                onClick={handleStartInstall}
              >
                {installButtonLabel}
              </Button>
            </div>
          ) : undefined
        }
      >
        {installActive && installation ? (
          <div className="pt-2.5 pb-2.5">
            <AntigravityInstallProgressPanel installation={installation} name={name} />
          </div>
        ) : !installActive && installation?.message ? (
          <div className="pt-2 pb-2">
            <Alert
              variant={installation.phase === "failed" ? "error" : "default"}
              // Only a failure interrupts; a cancelled install or a note is read politely.
              role={installation.phase === "failed" ? "alert" : "status"}
            >
              <AlertDescription>{installation.message}</AlertDescription>
            </Alert>
          </div>
        ) : null}
      </SettingsRow>

      <ProviderAuthenticationSection
        environmentId={environmentId}
        environmentLabel={environmentLabel}
        instanceId={instanceId}
        provider={effectiveProvider}
        readOnly={false}
        presentation="settings"
      />

      {error || queryError ? (
        <div className="px-3 py-3 sm:px-4">
          <Alert variant="error">
            <AlertDescription>{error ?? queryError}</AlertDescription>
            {queryError ? (
              <AlertAction>
                <Button
                  size="xs"
                  variant="secondary"
                  onClick={() => {
                    authQuery.refresh();
                    installQuery.refresh();
                  }}
                >
                  <T>Retry setup status</T>
                </Button>
              </AlertAction>
            ) : null}
          </Alert>
        </div>
      ) : null}
    </div>
  );
}
