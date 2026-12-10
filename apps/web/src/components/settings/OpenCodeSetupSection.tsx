import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { m } from "~/i18n/messages";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProviderInstanceId, ServerProvider } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { Trash2Icon } from "lucide-react";
import { useRef, useState } from "react";

import { ensureLocalApi } from "../../localApi";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SettingsRow } from "./settingsLayout";
import { ProviderAuthenticationSection } from "./ProviderAuthenticationSection";

interface OpenCodeSetupSectionProps {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly provider: ServerProvider | undefined;
  readonly binaryPath?: string | undefined;
  readonly serverUrl?: string | undefined;
  readonly enabled?: boolean | undefined;
  readonly onEnable?: (() => void) | undefined;
  readonly readOnly: boolean;
}

export function OpenCodeSetupSection({
  environmentId,
  environmentLabel,
  instanceId,
  provider,
  binaryPath,
  serverUrl,
  enabled,
  onEnable,
  readOnly,
}: OpenCodeSetupSectionProps) {
  const gt = useGT();
  const target = { environmentId, input: { instanceId } };
  const isEnabled = enabled ?? provider?.enabled ?? true;
  const usesCustomBinary = Boolean(binaryPath?.trim() && binaryPath.trim() !== "opencode");
  const usesExternalServer = Boolean(serverUrl?.trim());
  const canManageInstall =
    !readOnly &&
    isEnabled &&
    Boolean(provider?.setup?.canInstall) &&
    !usesCustomBinary &&
    !usesExternalServer;
  const canSubscribeAuth =
    !readOnly && isEnabled && Boolean(provider?.enabled && provider?.setup?.canAuthenticate);
  const installQuery = useEnvironmentQuery(
    canManageInstall ? serverEnvironment.providerInstallState(target) : null,
    useMessages(),
  );
  const authQuery = useEnvironmentQuery(
    canSubscribeAuth ? serverEnvironment.providerAuthState(target) : null,
    useMessages(),
  );
  const installation = installQuery.data;
  const auth = authQuery.data;
  const commandOptions = { reportFailure: false, reportDefect: false };
  const startInstall = useAtomCommand(serverEnvironment.startProviderInstall, commandOptions);
  const cancelInstall = useAtomCommand(serverEnvironment.cancelProviderInstall, commandOptions);
  const removeInstall = useAtomCommand(
    serverEnvironment.removeProviderInstallation,
    commandOptions,
  );
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);

  const authActive =
    auth?.phase === "starting" || auth?.phase === "waiting" || auth?.phase === "verifying";
  const installActive =
    installation?.phase === "downloading" ||
    installation?.phase === "extracting" ||
    installation?.phase === "verifying";
  const installed =
    Boolean(provider?.installed) || (!usesCustomBinary && installation?.installedVersion != null);
  const actionsDisabled = readOnly || pending || installQuery.error !== null;

  async function runCommand<A, E>(
    request: () => Promise<AtomCommandResult<A, E>>,
  ): Promise<boolean> {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    const settled = await settlePromise(request);
    pendingRef.current = false;
    setPending(false);
    if (settled._tag === "Failure") {
      setError(gt`OpenCode setup failed. Try again.`);
      return false;
    }
    const result = settled.value;
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setError(
          failure instanceof Error
            ? (thrownErrorMessage(failure, m) ?? failure.message)
            : gt`OpenCode setup failed.`,
        );
      }
      return false;
    }
    return true;
  }

  const installationStatusMessage =
    installation?.phase === "downloading"
      ? installation.totalBytes !== null && installation.totalBytes > 0
        ? gt`Downloading ${{ downloaded: (installation.downloadedBytes / 1_000_000).toFixed(1) }} MB of ${{ total: (installation.totalBytes / 1_000_000).toFixed(1) }} MB.`
        : gt`Downloading ${{ downloaded: (installation.downloadedBytes / 1_000_000).toFixed(1) }} MB.`
      : installation?.phase === "extracting"
        ? gt`Extracting OpenCode.`
        : installation?.phase === "verifying"
          ? gt`Checking OpenCode.`
          : installed
            ? installation?.installedVersion
              ? installation.source === "local"
                ? gt`Using your installed OpenCode · v${{ version: installation.installedVersion }}.`
                : gt`Managed by T3 Code · v${{ version: installation.installedVersion }}.`
              : gt`Installed.`
            : gt`Downloads standalone OpenCode 2 (no Node or npm needed).`;

  const progressBar =
    installation?.phase === "downloading" &&
    installation.totalBytes !== null &&
    installation.totalBytes > 0 ? (
      <progress
        aria-label={gt`OpenCode download`}
        className="block h-1.5 w-full appearance-none overflow-hidden rounded-full bg-muted forced-colors:border [&::-moz-progress-bar]:rounded-full [&::-moz-progress-bar]:bg-primary forced-colors:[&::-moz-progress-bar]:bg-[Highlight] [&::-webkit-progress-bar]:rounded-full [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:bg-primary forced-colors:[&::-webkit-progress-value]:bg-[Highlight]"
        value={installation.downloadedBytes}
        max={installation.totalBytes}
      />
    ) : null;

  async function removeRuntime() {
    const confirmed = await ensureLocalApi().dialogs.confirm(
      gt`Remove the downloaded OpenCode runtime from ${{ environment: environmentLabel }}? Stored credentials and thread history are kept.`,
    );
    if (confirmed) {
      await runCommand(() => removeInstall(target));
    }
  }

  if (readOnly) {
    return (
      <section
        aria-label={gt`OpenCode setup`}
        className="@container/setup divide-y divide-border/50 text-xs [&_[data-slot=settings-row]]:rounded-none"
      >
        <SettingsRow title={gt`Setup unavailable`} description={gt`Provider setup is read-only.`} />
      </section>
    );
  }

  if (!isEnabled) {
    if (!onEnable) return null;
    return (
      <section
        aria-label={gt`OpenCode setup`}
        className="@container/setup divide-y divide-border/50 text-xs [&_[data-slot=settings-row]]:rounded-none"
      >
        <SettingsRow
          title={gt`Environment`}
          description={gt`Device that runs this provider.`}
          control={
            <div className="flex min-w-0 flex-col gap-2 sm:items-end">
              <span className="text-muted-foreground [overflow-wrap:anywhere]">
                {environmentLabel}
              </span>
              <Button size="sm" variant="outline" onClick={onEnable}>
                {gt`Enable ${{ name: "OpenCode" }}`}
              </Button>
            </div>
          }
        />
      </section>
    );
  }

  if (!canManageInstall && !canSubscribeAuth && !error && !installQuery.error) {
    return null;
  }

  return (
    <section
      aria-label={gt`OpenCode setup`}
      className="@container/setup divide-y divide-border/50 text-xs [&_[data-slot=settings-row]]:rounded-none"
    >
      {canManageInstall ? (
        <SettingsRow
          title={gt`Runtime`}
          description={gt`Install and manage standalone OpenCode 2.`}
          control={
            <div className="flex w-full min-w-0 flex-col gap-2 @min-[32rem]/settings-row:w-56 @min-[32rem]/settings-row:text-right">
              <p role="status" className="min-h-4 text-muted-foreground tabular-nums">
                {installationStatusMessage}
              </p>
              {progressBar ? <div>{progressBar}</div> : null}
              {!installActive &&
              installation?.message &&
              installation.message !== installationStatusMessage ? (
                <p className="text-muted-foreground [overflow-wrap:anywhere]">
                  {installation.message}
                </p>
              ) : null}
              <div className="grid min-h-7 grid-cols-[1.75rem_minmax(0,1fr)] gap-2">
                <div className="col-start-2 row-start-1 grid">
                  {installActive && installation?.operationId ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={actionsDisabled}
                      onClick={() => {
                        const operationId = installation.operationId;
                        if (!operationId) return;
                        void runCommand(() =>
                          cancelInstall({ environmentId, input: { instanceId, operationId } }),
                        );
                      }}
                    >
                      <T>Cancel installation</T>
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={actionsDisabled || authActive}
                      onClick={() => void runCommand(() => startInstall(target))}
                    >
                      {installation?.installedVersion
                        ? installation.version &&
                          installation.version !== installation.installedVersion
                          ? gt`Update OpenCode`
                          : gt`Reinstall OpenCode`
                        : installation?.phase === "failed" || installation?.phase === "cancelled"
                          ? gt`Retry installation`
                          : gt`Install OpenCode`}
                    </Button>
                  )}
                </div>
                {installation?.canRemove && !installActive ? (
                  <SharedTooltipTrigger
                    render={
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        className="col-start-1 row-start-1"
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
              </div>
            </div>
          }
        />
      ) : null}

      {provider && canSubscribeAuth ? (
        <ProviderAuthenticationSection
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          instanceId={instanceId}
          provider={provider}
          readOnly={readOnly}
        />
      ) : null}

      {error || installQuery.error ? (
        <div className="px-3 py-2 sm:px-4">
          <p role="alert" className="text-destructive [overflow-wrap:anywhere]">
            {error ?? installQuery.error}
          </p>
        </div>
      ) : null}
    </section>
  );
}
