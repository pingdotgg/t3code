import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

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
import { useRef, useState } from "react";
import { Trash2Icon } from "lucide-react";

import { ensureLocalApi } from "../../localApi";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { SettingsRow } from "./settingsLayout";
import { ProviderAuthenticationSection } from "./ProviderAuthenticationSection";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { getProviderVersionLabel } from "./providerStatus";
import { POP_DIRECTIONAL_ISOLATE, textDirection, textDirectionIsolate } from "~/textDirection";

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

function InstallProgress({
  installation,
  name,
}: {
  readonly installation: ProviderInstallState;
  readonly name: string;
}) {
  const gt = useGT();
  const total =
    installation.phase === "downloading" && installation.totalBytes
      ? installation.totalBytes
      : null;
  const percent =
    total === null ? null : Math.min(100, Math.round((installation.downloadedBytes / total) * 100));
  const phaseTitle =
    installation.phase === "downloading"
      ? gt`Downloading ${{ name }}`
      : installation.phase === "extracting"
        ? gt`Extracting ${{ name }}`
        : gt`Verifying runtime`;
  const metric =
    installation.phase === "downloading"
      ? total !== null
        ? gt`${{ downloaded: formatMegabytes(installation.downloadedBytes) }} / ${{ total: formatMegabytes(total) }} MB`
        : gt`${{ downloaded: formatMegabytes(installation.downloadedBytes) }} MB`
      : null;
  return (
    <div className="my-2 grid gap-2 rounded-lg border border-border/50 p-3">
      <div role="status" aria-atomic="false" className="flex items-baseline justify-between gap-3">
        <span className="flex min-w-0 items-center gap-2 text-foreground">
          <Spinner size="xs" tone="muted" aria-hidden />
          <span className="truncate">{phaseTitle}</span>
        </span>
        {metric !== null ? (
          <span className="flex shrink-0 items-baseline gap-2 font-mono tabular-nums">
            <span className="text-muted-foreground">{metric}</span>
            {percent !== null ? <span className="text-foreground">{`${percent}%`}</span> : null}
          </span>
        ) : null}
      </div>
      {total !== null ? (
        <progress
          aria-label={gt`${{ name }} download`}
          // Forced-colors mode repaints the track and fill as Canvas, and
          // appearance:auto cannot bring the native widget back: the
          // preflight border reset marks every <progress> as author-styled,
          // so Chromium keeps its fallback paint. Use system colors instead.
          className="block h-1 w-full appearance-none overflow-hidden rounded-full bg-muted forced-colors:border [&::-moz-progress-bar]:rounded-full [&::-moz-progress-bar]:bg-primary forced-colors:[&::-moz-progress-bar]:bg-[Highlight] [&::-webkit-progress-bar]:rounded-full [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:bg-primary forced-colors:[&::-webkit-progress-value]:bg-[Highlight]"
          value={installation.downloadedBytes}
          max={total}
        />
      ) : null}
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
      className="@container/setup divide-y divide-border/50 text-xs [&_[data-slot=settings-row]]:rounded-none"
    >
      {/* Otherwise the Runtime row names the environment. */}
      {props.readOnly || props.provider?.setup === undefined || !props.enabled ? (
        <SettingsRow
          className="@max-lg/setup:[&>div:first-child]:flex @max-lg/setup:[&>div:first-child]:items-stretch @max-lg/setup:[&>div:first-child]:gap-3"
          title={gt`Environment`}
          description={gt`Device that runs this provider.`}
          control={
            <div className="flex min-w-0 flex-col gap-2 sm:items-end">
              <span
                className="text-muted-foreground [overflow-wrap:anywhere]"
                dir={textDirection(props.environmentLabel)}
              >
                {props.environmentLabel}
              </span>
              {!props.enabled && !props.readOnly ? (
                <Button size="sm" variant="outline" onClick={props.onEnable}>
                  {gt`Enable ${{ name }}`}
                </Button>
              ) : null}
            </div>
          }
        />
      ) : null}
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
          name={name}
          managedRuntime={props.managedRuntime ?? false}
        />
      )}
    </section>
  );
}

function ProviderSetupActions({
  environmentId,
  environmentLabel,
  instanceId,
  provider,
  enabled,
  binaryPath,
  name,
  managedRuntime,
}: Pick<
  ProviderSetupSectionProps,
  "environmentId" | "environmentLabel" | "instanceId" | "enabled" | "binaryPath"
> & {
  readonly provider: ServerProvider;
  readonly authMethod: AntigravityAuthMethod;
  readonly name: string;
  readonly managedRuntime: boolean;
}) {
  const m = useMessages();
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
  const queryError = authQuery.error ?? installQuery.error;
  const actionsDisabled = pendingLabel !== null || queryError !== null;
  const runtimeVersion = provider.installed ? provider.version : null;
  const versionLabel = getProviderVersionLabel(
    usesCustomBinary ? runtimeVersion : runtimeVersion || installation?.installedVersion,
  );
  // Older servers only reported managed Antigravity installs and omitted the source.
  const managedFallback =
    !runtimeVersion &&
    (installation?.source === "managed" ||
      (installation?.source == null && provider.driver === "antigravity"));
  const environment = `${textDirectionIsolate(environmentLabel)}${environmentLabel}${POP_DIRECTIONAL_ISOLATE}`;
  const withEnvironment = (detail: string, version?: string | null) =>
    [enabled && environment, version, detail].filter(Boolean).join(" · ");
  const runtimeDescription = installActive
    ? gt`Installing on ${{ environment }}…`
    : installed
      ? usesCustomBinary
        ? withEnvironment(
            gt`Uses the custom binary path below. Installation keeps that path.`,
            versionLabel,
          )
        : !versionLabel
          ? gt`Installed on ${{ environment }}.`
          : managedFallback
            ? withEnvironment(gt`Managed by T3 Code.`, versionLabel)
            : gt`Installed on ${{ environment }} (${{ version: versionLabel }}).`
      : usesCustomBinary
        ? enabled
          ? withEnvironment(gt`The configured ${{ name }} binary is unavailable.`)
          : gt`The configured ${{ name }} binary has not been checked.`
        : !provider.setup?.canInstall
          ? withEnvironment(
              gt`Automatic installation unavailable. Set a binary path or use another environment.`,
            )
          : installation === null
            ? withEnvironment(gt`Checking ${{ name }}.`)
            : installation.totalBytes
              ? withEnvironment(
                  gt`Not installed (${{ size: Math.ceil(installation.totalBytes / 1_000_000) }} MB download).`,
                )
              : gt`Not installed on ${{ environment }}.`;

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
      gt`Remove the downloaded Antigravity runtime from ${{ environment }}? Google sign-in and thread history are kept.`,
    );
    if (confirmed) {
      await runCommand(gt`Removing runtime`, () => removeInstall(target));
    }
  }

  return (
    <div className="divide-y divide-border/50">
      {/* Keep the live region first so sibling divider rules do not add a divider after the last visible
       * row. */}
      <p className="sr-only" role="status">
        {pendingLabel ? `${pendingLabel}.` : null}
      </p>
      <SettingsRow
        title={gt`Runtime`}
        // A status region, so a finished install is announced once its progress line is gone.
        description={
          <span role="status" className="[overflow-wrap:anywhere]">
            {runtimeDescription}
          </span>
        }
        control={
          <div className="flex shrink-0 items-center gap-1.5">
            {installation?.canRemove && !installActive ? (
              <SharedTooltipTrigger
                render={
                  <Button
                    size="icon-sm"
                    variant="ghost"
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
            {installActive && installation.operationId ? (
              <Button
                size="sm"
                variant="outline"
                disabled={actionsDisabled}
                onClick={() => {
                  const operationId = installation.operationId;
                  if (!operationId) return;
                  void runCommand(gt`Cancelling installation`, () =>
                    cancelInstall({ environmentId, input: { instanceId, operationId } }),
                  );
                }}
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
              <Button
                size="sm"
                variant="outline"
                disabled={actionsDisabled || authActive}
                onClick={() =>
                  void runCommand(gt`Starting installation`, () => startInstall(target))
                }
              >
                {installation?.installedVersion
                  ? installation.version && installation.version !== installation.installedVersion
                    ? gt`Update ${{ name }}`
                    : gt`Reinstall ${{ name }}`
                  : installation?.phase === "failed" || installation?.phase === "cancelled"
                    ? gt`Retry installation`
                    : installed
                      ? gt`Install managed runtime`
                      : gt`Install ${{ name }}`}
              </Button>
            ) : null}
          </div>
        }
      >
        {installActive ? (
          <InstallProgress installation={installation} name={name} />
        ) : installation?.message ? (
          <Alert
            variant={installation.phase === "failed" ? "error" : "default"}
            // Only a failure interrupts; a cancelled install or a note is read politely.
            role={installation.phase === "failed" ? "alert" : "status"}
            className="my-2"
          >
            <AlertDescription>
              <span className="[overflow-wrap:anywhere]">{installation.message}</span>
            </AlertDescription>
          </Alert>
        ) : null}
      </SettingsRow>

      <ProviderAuthenticationSection
        environmentId={environmentId}
        environmentLabel={environmentLabel}
        instanceId={instanceId}
        provider={provider}
        readOnly={false}
      />

      {error || queryError ? (
        <div className="grid gap-2 px-3 py-3 sm:px-4">
          <p role="alert" className="text-destructive [overflow-wrap:anywhere]">
            {error ?? queryError}
          </p>
          {queryError ? (
            <Button
              size="sm"
              variant="outline"
              className="w-fit"
              onClick={() => {
                authQuery.refresh();
                installQuery.refresh();
              }}
            >
              <T>Retry setup status</T>
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
