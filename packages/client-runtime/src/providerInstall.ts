import type { ProviderInstallState } from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import { type M, mSource, msg, type Msg } from "gt-i18n";

import { providerClients } from "./providerClients.ts";
import { readCodexSetupMode } from "./providerInstanceSettings.ts";
import { readProviderConfigString } from "./providerSettingsForm.ts";
import { isProviderCheckPending } from "./state/providerInstanceDisplay.ts";

export const isProviderInstallActive = (
  installation: Pick<ProviderInstallState, "phase"> | null | undefined,
): boolean =>
  installation?.phase === "downloading" ||
  installation?.phase === "extracting" ||
  installation?.phase === "verifying";

const inMegabytes = (bytes: number, format: Intl.NumberFormat) => format.format(bytes / 1_000_000);

/** What a running install is doing, or null when none runs. */
function providerInstallProgress(
  installation: ProviderInstallState | null,
  name: string,
  format: Intl.NumberFormat,
): Msg | string | null {
  switch (installation?.phase) {
    case "downloading":
      return installation.totalBytes === null
        ? msg`Downloading ${{ downloaded: inMegabytes(installation.downloadedBytes, format) }} MB.`
        : msg`Downloading ${{ downloaded: inMegabytes(installation.downloadedBytes, format) }} MB of ${{ total: inMegabytes(installation.totalBytes, format) }} MB.`;
    case "extracting":
      return msg`Extracting ${{ name }}.`;
    case "verifying":
      return msg`Checking ${{ name }}.`;
    default:
      return null;
  }
}

/** How much of a download is done, when its size is known. */
const downloadPercent = ({
  phase,
  downloadedBytes,
  totalBytes,
}: ProviderInstallState): number | null =>
  phase === "downloading" && totalBytes !== null && totalBytes > 0
    ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100))
    : null;

/** Whether signing in waits for the provider's program, which T3 Code can install there. */
export const providerNeedsInstall = (
  provider: Pick<ServerProvider, "enabled" | "installed" | "setup">,
): boolean => provider.enabled && !provider.installed && provider.setup?.canInstall === true;

export type ProviderInstallStep =
  | { readonly kind: "checking"; readonly status: string }
  | {
      readonly kind: "running";
      readonly status: string;
      readonly percent: number | null;
      readonly operationId: string | null;
    }
  | {
      readonly kind: "offer";
      readonly retry: boolean;
      /** Names the machine it downloads onto, before it starts. */
      readonly note: string;
      readonly problem: string | null;
    };

/** The install a sign-in needs first, from what the environment reports. Null when it needs none. */
export function providerInstallStep(
  provider: ServerProvider,
  installation: ProviderInstallState | null,
  environment: string,
  /** `checkedAt` of the provider while the install ran, or null if none was seen running. */
  checkedDuringInstall: string | null,
  format: Intl.NumberFormat,
  resolve: M = mSource,
): ProviderInstallStep | null {
  if (!providerNeedsInstall(provider)) return null;
  const name = providerClients.get(provider.driver)?.label ?? String(provider.driver);
  const progress = providerInstallProgress(installation, name, format);
  if (installation !== null && progress !== null) {
    return {
      kind: "running",
      status: resolve(progress),
      percent: downloadPercent(installation),
      operationId: installation.operationId,
    };
  }
  // The environment looks at the provider again by itself once an install is done. If that finds
  // nothing, or the program was removed since, it is offered again.
  if (
    installation === null ||
    (installation.phase === "succeeded" && provider.checkedAt === checkedDuringInstall) ||
    isProviderCheckPending(provider)
  ) {
    return { kind: "checking", status: resolve(msg`Checking ${{ name }}.`) };
  }
  return {
    kind: "offer",
    retry: installation.phase === "failed" || installation.phase === "cancelled",
    note: resolve(
      installation.totalBytes === null
        ? msg`${{ name }} isn't installed on ${{ environment }}. Installing downloads it onto that machine.`
        : msg`${{ name }} isn't installed on ${{ environment }}. Installing downloads ${{ size: Math.ceil(installation.totalBytes / 1_000_000) }} MB onto that machine.`,
    ),
    problem: installation.phase === "failed" ? installation.message : null,
  };
}

/** The program a provider runs, apart from signing in. */
export interface ProviderRuntimeState {
  readonly status: string;
  readonly installed: boolean;
  /** Null while no install or update runs. */
  readonly running: {
    readonly percent: number | null;
    readonly operationId: string | null;
  } | null;
  /** What the environment says about the last attempt. */
  readonly message: string | null;
  readonly failed: boolean;
  /** Null when T3 Code can't install or replace it. `isUpdate` moves it to a newer version. */
  readonly install: { readonly label: string; readonly isUpdate: boolean } | null;
  readonly canRemove: boolean;
}

/** Where a provider runs a program T3 Code can install, such as Antigravity's own runtime. */
export function providerRuntimeState(
  provider: ServerProvider,
  installation: ProviderInstallState | null,
  {
    name,
    enabled,
    customBinary,
    managedRuntime,
  }: {
    readonly name: string;
    readonly enabled: boolean;
    /** The instance names its own program, which T3 Code leaves alone. */
    readonly customBinary: boolean;
    /** T3 Code can download a runtime of its own, next to a CLI on PATH. */
    readonly managedRuntime: boolean;
  },
  format: Intl.NumberFormat,
  resolve: M = mSource,
): ProviderRuntimeState {
  const progress = providerInstallProgress(installation, name, format);
  const installed = provider.installed || (!customBinary && installation?.installedVersion != null);
  const checking = !installed && isProviderCheckPending(provider);
  const active = isProviderInstallActive(installation);
  const status =
    installation === null || (progress === null && checking)
      ? msg`Checking ${{ name }}.`
      : progress !== null
        ? progress
        : installed
          ? msg("Installed.")
          : customBinary
            ? enabled
              ? msg`The configured ${{ name }} binary is unavailable.`
              : msg`The configured ${{ name }} binary has not been checked.`
            : installation.totalBytes
              ? msg`${{ size: Math.ceil(installation.totalBytes / 1_000_000) }} MB download.`
              : msg("Not installed.");
  const isUpdate =
    installation?.installedVersion != null &&
    installation.version !== null &&
    installation.version !== installation.installedVersion;
  // The vendor scripts (Claude Code, and Codex outside ChatGPT account mode) stop at an installed
  // CLI, so they cannot reinstall it.
  const canReplace =
    installation?.installedVersion != null &&
    provider.driver !== "claudeAgent" &&
    provider.driver !== "codex";
  const offered =
    !active &&
    !checking &&
    provider.setup?.canInstall === true &&
    !customBinary &&
    (managedRuntime || !installed || canReplace);
  return {
    status: resolve(status),
    installed,
    running:
      installation !== null && active
        ? { percent: downloadPercent(installation), operationId: installation.operationId }
        : null,
    message: active ? null : (installation?.message ?? null),
    failed: installation?.phase === "failed",
    install: !offered
      ? null
      : {
          isUpdate,
          label: resolve(
            installation?.installedVersion != null
              ? isUpdate
                ? msg`Update ${{ name }}`
                : msg`Reinstall ${{ name }}`
              : installation?.phase === "failed" || installation?.phase === "cancelled"
                ? msg("Retry installation")
                : installed
                  ? msg("Install managed runtime")
                  : msg`Install ${{ name }}`,
          ),
        },
    canRemove: installation?.canRemove === true && !active,
  };
}

/** Whether the Codex that T3 Code downloaded for ChatGPT accounts is behind the one it offers. */
export const managedCodexUpdateAvailable = (installation: ProviderInstallState | null): boolean =>
  installation?.installedVersion != null &&
  installation.source !== "local" &&
  installation.version !== null &&
  installation.version !== installation.installedVersion;

/** The Codex behind a ChatGPT account. */
export function managedCodexStatus(
  installation: ProviderInstallState | null,
  format: Intl.NumberFormat,
  resolve: M = mSource,
): string {
  switch (installation?.phase) {
    case "downloading": {
      const downloaded = inMegabytes(installation.downloadedBytes, format);
      return resolve(
        installation.totalBytes === null
          ? msg`Downloading ${{ downloaded }} MB.`
          : msg`Downloading ${{ downloaded }} of ${{ total: inMegabytes(installation.totalBytes, format) }} MB.`,
      );
    }
    case "extracting":
      return resolve(msg("Installing Codex."));
    case "verifying":
      return resolve(msg("Checking Codex."));
  }
  const version = installation?.installedVersion;
  if (version == null) {
    return installation?.message ?? resolve(msg("T3 Code downloads and manages Codex for you."));
  }
  return resolve(
    installation?.source === "local"
      ? msg`Using your installed Codex · v${{ version }}.`
      : msg`Managed by T3 Code · v${{ version }}.`,
  );
}

/** Whether a provider's page has anything to say about a program T3 Code downloads for it. */
export const hasManagedProgram = (
  provider: Pick<ServerProvider, "driver" | "setup"> | undefined,
  config: unknown,
): boolean =>
  provider?.setup !== undefined &&
  (provider.driver === "antigravity" ||
    (provider.driver === "codex" && readCodexSetupMode(config) === "managed"));

export interface ProviderProgram {
  readonly name: string;
  readonly status: string;
  readonly running: ProviderRuntimeState["running"];
  readonly problem: string | null;
  readonly notes: ReadonlyArray<string>;
  /** Installs, replaces or updates it. */
  readonly action: string | null;
  readonly canRemove: boolean;
}

/**
 * The program section of a provider's page. Null while signing in offers the install, and what the
 * page already offers as a version update isn't offered a second time.
 */
export function providerProgram(
  provider: ServerProvider,
  config: unknown,
  installation: ProviderInstallState | null,
  { enabled, updateOffered }: { readonly enabled: boolean; readonly updateOffered: boolean },
  format: Intl.NumberFormat,
  resolve: M = mSource,
): ProviderProgram | null {
  if (!hasManagedProgram(provider, config)) return null;
  const name = providerClients.get(provider.driver)?.label ?? String(provider.driver);
  const signInInstalls = providerNeedsInstall(provider);
  if (provider.driver === "codex") {
    if (!provider.installed) return null;
    const active = installation !== null && isProviderInstallActive(installation);
    return {
      name,
      status:
        installation === null
          ? resolve(msg("Checking Codex."))
          : managedCodexStatus(
              // The environment reads a CLI of the user's own again when it checks the provider, but
              // not for its installation state.
              installation.source === "local" && provider.version
                ? { ...installation, installedVersion: provider.version }
                : installation,
              format,
              resolve,
            ),
      running: active
        ? { percent: downloadPercent(installation), operationId: installation.operationId }
        : null,
      problem: installation?.phase === "failed" ? installation.message : null,
      notes: [],
      action:
        !active && !updateOffered && managedCodexUpdateAvailable(installation)
          ? resolve(msg("Update Codex"))
          : null,
      canRemove: false,
    };
  }
  const customBinary = readProviderConfigString(config, "binaryPath").trim() !== "";
  const runtime = providerRuntimeState(
    provider,
    installation,
    { name, enabled, customBinary, managedRuntime: true },
    format,
    resolve,
  );
  // A download that broke halfway can still be cleared away while signing in offers a new one.
  if (signInInstalls && !runtime.canRemove) return null;
  return {
    name,
    status: runtime.status,
    running: signInInstalls ? null : runtime.running,
    problem: runtime.failed && !signInInstalls ? runtime.message : null,
    notes: [
      ...(runtime.failed || runtime.message === null || runtime.message === runtime.status
        ? []
        : [runtime.message]),
      ...(customBinary
        ? [resolve(msg("Uses the custom binary path below. Installation keeps that path."))]
        : !runtime.installed && provider.setup?.canInstall !== true
          ? [
              resolve(
                msg(
                  "Automatic installation unavailable. Set a binary path or use another environment.",
                ),
              ),
            ]
          : []),
    ],
    action:
      runtime.install === null || signInInstalls || (runtime.install.isUpdate && updateOffered)
        ? null
        : runtime.install.label,
    canRemove: runtime.canRemove,
  };
}
