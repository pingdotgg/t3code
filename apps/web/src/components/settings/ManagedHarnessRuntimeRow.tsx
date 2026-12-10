import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import { T, useGT, useMessages, Var } from "gt-react";
import { Trash2Icon } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";

import { m } from "~/i18n/messages";
import { ensureLocalApi } from "../../localApi";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SettingsRow } from "./settingsLayout";

const CUSTOM_PIN_VALUE = "__custom__";
const MAX_VERSION_LENGTH = 64;
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/u;

const MANAGED_HARNESS_DRIVERS: ReadonlyArray<ProviderDriverKind> = [
  ProviderDriverKind.make("codex"),
  ProviderDriverKind.make("antigravity"),
  ProviderDriverKind.make("claudeAgent"),
  ProviderDriverKind.make("fx"),
];

const MANAGED_HARNESS_DRIVER_SET: ReadonlySet<string> = new Set(MANAGED_HARNESS_DRIVERS);

export function isManagedHarnessDriver(driver: ProviderDriverKind | string): boolean {
  return MANAGED_HARNESS_DRIVER_SET.has(driver);
}

export function ManagedHarnessRuntimeRow({
  environmentId,
  environmentLabel,
  instanceId,
  driver,
  label,
  liveProvider,
  pinnedVersion,
  readOnly,
  onPinVersion,
  title,
  disabled = false,
  canInstall = true,
  showRemoveButton = false,
  statusNote,
  leadingAction,
  className,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel?: string | undefined;
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly label: string;
  readonly liveProvider: ServerProvider | undefined;
  readonly pinnedVersion: string | null;
  readonly readOnly: boolean;
  readonly onPinVersion: (version: string | null) => void;
  readonly title?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly canInstall?: boolean | undefined;
  readonly showRemoveButton?: boolean | undefined;
  readonly statusNote?: ReactNode | undefined;
  readonly leadingAction?: ReactNode | undefined;
  readonly className?: string | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const target = { environmentId, input: { instanceId } };
  const installQuery = useEnvironmentQuery(
    serverEnvironment.providerInstallState(target),
    messages,
  );
  const installation = installQuery.data;

  const commandOptions = { reportFailure: false, reportDefect: false };
  const startInstall = useAtomCommand(serverEnvironment.startProviderInstall, commandOptions);
  const cancelInstall = useAtomCommand(serverEnvironment.cancelProviderInstall, commandOptions);
  const removeInstall = useAtomCommand(
    serverEnvironment.removeProviderInstallation,
    commandOptions,
  );
  const canStartInstall = useAtomValue(
    serverEnvironment.startProviderInstall.permissionAtom(environmentId),
  );
  const canCancelInstall = useAtomValue(
    serverEnvironment.cancelProviderInstall.permissionAtom(environmentId),
  );
  const canRemoveInstall = useAtomValue(
    serverEnvironment.removeProviderInstallation.permissionAtom(environmentId),
  );

  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [editingCustomPin, setEditingCustomPin] = useState(false);
  const [customVersionInput, setCustomVersionInput] = useState(pinnedVersion ?? "");

  const isUnavailable = installQuery.error !== null && installation === null;
  const isActive =
    installation?.phase === "downloading" ||
    installation?.phase === "extracting" ||
    installation?.phase === "verifying";
  const supportsVersionPinning =
    installation !== null && installation.supportsVersionPinning !== false;
  const isVendorOnlyRoute =
    installation !== null &&
    installation.supportsVersionPinning === false &&
    driver !== "antigravity" &&
    !installation.canRemove &&
    installation.source !== "managed";
  const installedVersion =
    isVendorOnlyRoute && liveProvider && !liveProvider.installed
      ? null
      : (installation?.installedVersion ?? liveProvider?.version ?? null);
  const latestVersion = installation?.latestVersion ?? null;
  const effectivePin = supportsVersionPinning ? pinnedVersion : null;
  const updateAvailable =
    effectivePin === null &&
    (typeof installation?.updateAvailable === "boolean"
      ? installation.updateAvailable
      : installation?.source !== "local" &&
        installedVersion !== null &&
        latestVersion !== null &&
        parseSemver(latestVersion) !== null &&
        parseSemver(installedVersion) !== null &&
        compareSemverVersions(latestVersion, installedVersion) > 0);
  const pinMismatch =
    supportsVersionPinning &&
    effectivePin !== null &&
    installedVersion !== null &&
    installedVersion !== effectivePin;

  const versionChoices = [
    ...new Set(
      [
        ...(installation?.availableVersions ?? []),
        installedVersion,
        latestVersion,
        effectivePin,
      ].filter((value): value is string => Boolean(value)),
    ),
  ];

  async function runCommand<A, E>(request: () => Promise<AtomCommandResult<A, E>>) {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    let result: AtomCommandResult<A, E> | null = null;
    let thrown: unknown = null;
    try {
      result = await request();
    } catch (cause) {
      thrown = cause;
    }
    if (thrown !== null) {
      setError(
        thrown instanceof Error
          ? (thrownErrorMessage(thrown, m) ?? thrown.message)
          : gt`Managed harness operation failed.`,
      );
    } else if (result && result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (thrownErrorMessage(failure, m) ?? failure.message)
          : gt`Managed harness operation failed.`,
      );
    }
    pendingRef.current = false;
    setPending(false);
  }

  function handleVersionSelect(nextValue: string | null) {
    if (nextValue === null || nextValue === "") {
      setEditingCustomPin(false);
      onPinVersion(null);
      return;
    }
    if (nextValue === CUSTOM_PIN_VALUE) {
      setCustomVersionInput(effectivePin ?? installedVersion ?? latestVersion ?? "");
      setEditingCustomPin(true);
      return;
    }
    setEditingCustomPin(false);
    onPinVersion(nextValue);
  }

  function commitCustomPin() {
    const trimmed = customVersionInput.trim().replace(/^v/u, "");
    if (trimmed.length > MAX_VERSION_LENGTH || !SEMVER_PATTERN.test(trimmed)) {
      setError(gt`Enter a valid semantic version such as 1.2.3.`);
      return;
    }
    setError(null);
    setEditingCustomPin(false);
    onPinVersion(trimmed);
  }

  const progressText =
    installation?.phase === "downloading"
      ? installation.totalBytes !== null && installation.totalBytes > 0
        ? gt`Downloading ${{ downloaded: (installation.downloadedBytes / 1_000_000).toFixed(1) }} MB of ${{ total: (installation.totalBytes / 1_000_000).toFixed(1) }} MB`
        : gt`Downloading ${{ downloaded: (installation.downloadedBytes / 1_000_000).toFixed(1) }} MB`
      : installation?.phase === "extracting"
        ? gt`Extracting`
        : installation?.phase === "verifying"
          ? gt`Verifying`
          : null;

  const canMutate = !readOnly && canStartInstall && !isUnavailable && canInstall;
  const canPin = supportsVersionPinning && canMutate && !isActive && !disabled;
  const actionLabel =
    installedVersion === null
      ? gt`Install`
      : updateAvailable || pinMismatch
        ? gt`Update now`
        : gt`Reinstall`;

  async function handleRemoveRuntime() {
    const confirmed = await ensureLocalApi().dialogs.confirm(
      environmentLabel
        ? gt`Remove the downloaded ${{ name: label }} runtime from ${{ environment: environmentLabel }}? Sign-in and thread history are kept.`
        : gt`Remove the downloaded ${{ name: label }} runtime? Sign-in and thread history are kept.`,
    );
    if (!confirmed) return;
    await runCommand(() => removeInstall(target));
  }

  const resolvedLeadingAction =
    leadingAction !== undefined ? (
      leadingAction
    ) : showRemoveButton &&
      installation?.canRemove &&
      !isActive &&
      !readOnly &&
      canRemoveInstall ? (
      <SharedTooltipTrigger
        render={
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={gt`Remove downloaded runtime`}
            disabled={pending || disabled}
            onClick={() => void handleRemoveRuntime()}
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
    ) : null;

  const primaryStatus =
    isActive &&
    installation?.phase === "downloading" &&
    installation.totalBytes !== null &&
    installation.totalBytes > 0 ? (
      <progress
        aria-label={gt`${{ harness: label }} download progress`}
        className="block h-1 w-full appearance-none overflow-hidden rounded-full bg-muted forced-colors:border [&::-moz-progress-bar]:rounded-full [&::-moz-progress-bar]:bg-primary forced-colors:[&::-moz-progress-bar]:bg-[Highlight] [&::-webkit-progress-bar]:rounded-full [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:bg-primary forced-colors:[&::-webkit-progress-value]:bg-[Highlight]"
        value={installation.downloadedBytes}
        max={installation.totalBytes}
      />
    ) : error ? (
      <p role="alert" className="text-destructive [overflow-wrap:anywhere]">
        {error}
      </p>
    ) : installation?.phase === "failed" && installation.message ? (
      <p className="text-muted-foreground [overflow-wrap:anywhere]">{installation.message}</p>
    ) : null;

  const statusContent =
    primaryStatus || statusNote ? (
      <div className="space-y-2">
        {primaryStatus}
        {statusNote}
      </div>
    ) : undefined;

  return (
    <SettingsRow
      className={className}
      title={
        <span className="inline-flex flex-wrap items-center gap-1.5">
          {title ? (
            <span>{title}</span>
          ) : (
            <span>
              <T>Managed runtime</T>
            </span>
          )}
          {installedVersion ? (
            <Badge size="sm" variant="secondary">
              <T>
                v<Var>{installedVersion}</Var>
              </T>
            </Badge>
          ) : (
            <Badge size="sm" variant="outline">
              <T>Not installed</T>
            </Badge>
          )}
          {updateAvailable && latestVersion ? (
            <Badge size="sm" variant="info">
              <T>
                Update v<Var>{latestVersion}</Var>
              </T>
            </Badge>
          ) : null}
          {effectivePin ? (
            <Badge size="sm" variant="warning">
              <T>
                Pinned v<Var>{effectivePin}</Var>
              </T>
            </Badge>
          ) : null}
        </span>
      }
      description={
        progressText ? (
          <span className="tabular-nums">{progressText}</span>
        ) : isUnavailable ? (
          gt`Managed installation is not registered for ${{ harness: label }} on this server.`
        ) : installation === null ? (
          gt`Checking ${{ name: label }}.`
        ) : isVendorOnlyRoute ? (
          installedVersion ? (
            gt`Installed.`
          ) : (
            gt`Install and manage ${{ name: label }}.`
          )
        ) : effectivePin ? (
          gt`Pinned to v${{ version: effectivePin }}. Background auto-updates are paused.`
        ) : latestVersion ? (
          gt`Tracks latest release (v${{ version: latestVersion }}).`
        ) : (
          gt`Tracks latest release automatically.`
        )
      }
      status={statusContent}
      control={
        <div className="flex flex-wrap items-center justify-end gap-2">
          {supportsVersionPinning ? (
            editingCustomPin ? (
              <div className="flex items-center gap-1.5">
                <Input
                  size="sm"
                  font="mono"
                  className="w-28"
                  aria-label={gt`Pin ${{ harness: label }} version`}
                  placeholder={gt`e.g. 1.2.3`}
                  value={customVersionInput}
                  disabled={!canPin}
                  onChange={(event) => setCustomVersionInput(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      if (canPin) commitCustomPin();
                    } else if (event.key === "Escape") {
                      setEditingCustomPin(false);
                      setError(null);
                    }
                  }}
                />
                <Button size="sm" variant="outline" disabled={!canPin} onClick={commitCustomPin}>
                  <T>Pin</T>
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setEditingCustomPin(false);
                    setError(null);
                  }}
                >
                  <T>Cancel</T>
                </Button>
              </div>
            ) : (
              <Select
                value={effectivePin ?? ""}
                disabled={!canPin}
                onValueChange={handleVersionSelect}
              >
                <SelectTrigger
                  size="sm"
                  aria-label={gt`${{ harness: label }} version policy`}
                  className="w-44"
                >
                  <SelectValue>
                    {effectivePin
                      ? gt`Pinned v${{ version: effectivePin }}`
                      : gt`Latest (auto-update)`}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="">
                    <T>Latest (auto-update)</T>
                  </SelectItem>
                  {versionChoices.map((version) => (
                    <SelectItem key={`${driver}:${version}`} value={version}>
                      {`v${version}`}
                    </SelectItem>
                  ))}
                  <SelectItem value={CUSTOM_PIN_VALUE}>
                    <T>Pin specific version…</T>
                  </SelectItem>
                </SelectPopup>
              </Select>
            )
          ) : null}
          <div className="flex items-center justify-end gap-1.5">
            {resolvedLeadingAction}
            <div className="flex min-w-24 justify-end">
              {isActive && installation?.operationId ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={pending || !canCancelInstall}
                  onClick={() => {
                    const operationId = installation.operationId;
                    if (!operationId) return;
                    void runCommand(() =>
                      cancelInstall({ environmentId, input: { instanceId, operationId } }),
                    );
                  }}
                >
                  <T>Cancel</T>
                </Button>
              ) : installation === null ||
                (isVendorOnlyRoute && installedVersion !== null) ? null : (
                <Button
                  size="sm"
                  variant={updateAvailable || pinMismatch ? "default" : "outline"}
                  disabled={pending || !canMutate || disabled}
                  onClick={() =>
                    void runCommand(() =>
                      startInstall({
                        environmentId,
                        input: {
                          instanceId,
                          ...(effectivePin ? { version: effectivePin } : {}),
                        },
                      }),
                    )
                  }
                >
                  {actionLabel}
                </Button>
              )}
            </div>
          </div>
        </div>
      }
    />
  );
}
