import type {
  ServerProvider,
  ServerProviderCompatibilityAdvisory,
  ServerProviderVersionAdvisory,
} from "@t3tools/contracts/server";
import { type M, mSource, msg } from "gt-i18n";

import { getProviderVersionLabel } from "./providerStatus.ts";

const COMPATIBILITY_TITLES = {
  graceful: msg("Limited support"),
  unsupported: msg("Unsupported version"),
  broken: msg("Known broken version"),
} as const;

export interface ProviderVersionAdvisory {
  readonly title: string;
  readonly detail: string;
  /** Updates it by hand, where T3 Code knows the command. */
  readonly updateCommand: string | null;
  readonly emphasis: "normal" | "strong";
  /** The version T3 Code recommends when the latest isn't the one to install. */
  readonly targetVersion: string | null;
}

const isLimited = (compatibility: ServerProviderCompatibilityAdvisory | undefined) =>
  compatibility?.status === "graceful" ||
  compatibility?.status === "unsupported" ||
  compatibility?.status === "broken";

export function getProviderVersionAdvisoryPresentation(
  advisory: ServerProviderVersionAdvisory | undefined,
  compatibility?: ServerProviderCompatibilityAdvisory | undefined,
  showCompatibility = true,
  resolve: M = mSource,
): ProviderVersionAdvisory | null {
  const latestIsIncompatible =
    compatibility?.latestVersionStatus === "broken" ||
    compatibility?.latestVersionStatus === "unsupported";
  if (
    showCompatibility &&
    compatibility &&
    (compatibility.status === "graceful" ||
      compatibility.status === "unsupported" ||
      compatibility.status === "broken")
  ) {
    const targetVersion = compatibility.recommendedVersion;
    const recommendation = getProviderVersionLabel(targetVersion) ?? compatibility.recommendedRange;
    // Latest package versions cannot be updated into recommendations requiring another package.
    const isAlreadyLatest = advisory?.status === "current";
    return {
      title: resolve(COMPATIBILITY_TITLES[compatibility.status]),
      detail:
        compatibility.message ??
        (recommendation
          ? resolve(msg`Use ${{ version: recommendation }} for full support.`)
          : resolve(msg("Update for full support."))),
      updateCommand:
        targetVersion || latestIsIncompatible || isAlreadyLatest
          ? null
          : (advisory?.updateCommand ?? null),
      emphasis: compatibility.status === "graceful" ? "normal" : "strong",
      targetVersion,
    };
  }
  if (
    !advisory ||
    advisory.status === "current" ||
    advisory.status === "unknown" ||
    latestIsIncompatible
  ) {
    return null;
  }
  const versionLabel = getProviderVersionLabel(advisory.latestVersion);
  return {
    title: resolve(msg("Update available")),
    detail:
      advisory.message ??
      (versionLabel
        ? resolve(msg`Update available: install ${{ version: versionLabel }}.`)
        : resolve(msg("Update available: install the latest provider version."))),
    updateCommand: advisory.updateCommand,
    emphasis: "normal",
    targetVersion: null,
  };
}

// npm can install a launcher without its platform package; the launcher then reports this.
const MISSING_PLATFORM_PACKAGE = "Missing optional dependency";

function getProviderReinstallCommand(provider: ServerProvider): string | null {
  const advisory = provider.versionAdvisory;
  if (
    !provider.installed ||
    provider.status !== "error" ||
    provider.version ||
    !provider.message?.includes(MISSING_PLATFORM_PACKAGE) ||
    provider.compatibilityAdvisory?.latestVersionStatus === "broken" ||
    provider.compatibilityAdvisory?.latestVersionStatus === "unsupported" ||
    advisory?.canUpdate !== true ||
    !advisory.updateCommand
  ) {
    return null;
  }
  return advisory.updateCommand;
}

// Only OpenCode reports an installed CLI apart from a running external server.
export function getProviderRestartNotice(
  provider: Pick<ServerProvider, "version" | "installedVersion" | "updateState">,
): string | null {
  return provider.updateState?.status === "succeeded" &&
    provider.installedVersion != null &&
    provider.version != null &&
    provider.installedVersion !== provider.version
    ? provider.updateState.message
    : null;
}

export function isProviderUpdateActive(provider: Pick<ServerProvider, "updateState">): boolean {
  return provider.updateState?.status === "queued" || provider.updateState?.status === "running";
}

/** Whether T3 Code can move the provider to its latest version itself. */
export const canUpdateProvider = (provider: ServerProvider): boolean =>
  provider.enabled &&
  provider.compatibilityAdvisory?.latestVersionStatus !== "broken" &&
  provider.compatibilityAdvisory?.latestVersionStatus !== "unsupported" &&
  provider.versionAdvisory?.status === "behind_latest" &&
  provider.versionAdvisory.canUpdate === true;

/** The server names the command it runs, whose arguments can differ from the one to copy. */
const saysCommand = (progress: string | null, command: string): boolean =>
  progress?.startsWith(`Running ${command.split(" ", 1)[0]} `) === true;

export interface ProviderVersionState {
  /** Null while there is nothing to say about the installed version. */
  readonly advisory: ProviderVersionAdvisory | null;
  readonly isReinstall: boolean;
  readonly isUpdating: boolean;
  readonly progress: string | null;
  /** Why the last update did not finish. */
  readonly problem: string | null;
  /** Said after an update that a running server has not picked up. */
  readonly restartNotice: string | null;
  /** Null when T3 Code can't change this install itself; the command may still be known. */
  readonly run: { readonly label: string; readonly targetVersion?: string } | null;
  /** The version to move to, when it is known. */
  readonly available: { readonly kind: "latest" | "recommended"; readonly version: string } | null;
  readonly installed: string | null;
  /**
   * The detail and progress for a page that lists the versions and the command itself, without what
   * those already say.
   */
  readonly note: string | null;
  readonly step: string | null;
}

/** What a provider's page says about its version, and what it can do about it. */
export function providerVersionState(
  provider: ServerProvider | undefined,
  {
    enabled,
    dispatching,
  }: {
    /** On in the scope the page shows; a provider that is off isn't judged. */
    readonly enabled: boolean;
    /** This client asked for an update whose answer is still out. */
    readonly dispatching: boolean;
  },
  resolve: M = mSource,
): ProviderVersionState {
  const isUpdating = dispatching || (provider !== undefined && isProviderUpdateActive(provider));
  const updateState = provider?.updateState;
  const update = getProviderVersionAdvisoryPresentation(
    provider?.versionAdvisory,
    provider?.compatibilityAdvisory,
    enabled,
    resolve,
  );
  const reinstallCommand =
    enabled && update === null && provider !== undefined
      ? getProviderReinstallCommand(provider)
      : null;
  const isReinstall = reinstallCommand !== null;
  const advisory: ProviderVersionAdvisory | null =
    update ??
    (isReinstall
      ? {
          title: resolve(msg("Reinstall needed")),
          detail: resolve(
            msg("This installation is missing files it needs to start. Reinstall it to fix it."),
          ),
          updateCommand: reinstallCommand,
          emphasis: "strong",
          targetVersion: null,
        }
      : null);
  const targetVersion = advisory?.targetVersion ?? null;
  const available = getProviderVersionLabel(
    targetVersion ?? provider?.versionAdvisory?.latestVersion,
  );
  const latestStatus = provider?.compatibilityAdvisory?.latestVersionStatus;
  const runnable =
    advisory !== null &&
    provider !== undefined &&
    (targetVersion !== null
      ? Boolean(provider.compatibilityAdvisory?.message) &&
        provider.versionAdvisory?.canInstallVersion === true
      : isReinstall || canUpdateProvider(provider));
  const plainUpdate =
    runnable &&
    !isReinstall &&
    targetVersion === null &&
    !(enabled && isLimited(provider?.compatibilityAdvisory));
  const progress = isUpdating
    ? ((updateState?.status === "queued" || updateState?.status === "running"
        ? updateState.message
        : null) ?? resolve(msg("Starting update")))
    : null;
  const command = advisory?.updateCommand ?? null;
  return {
    advisory,
    isReinstall,
    isUpdating,
    progress,
    step: command !== null && saysCommand(progress, command) ? null : progress,
    note: plainUpdate ? null : (advisory?.detail ?? null),
    installed: getProviderVersionLabel(provider?.installedVersion ?? provider?.version),
    problem:
      !isUpdating && (updateState?.status === "failed" || updateState?.status === "unchanged")
        ? updateState.message
        : null,
    restartNotice:
      enabled && !isUpdating && provider !== undefined ? getProviderRestartNotice(provider) : null,
    run: !runnable
      ? null
      : targetVersion !== null
        ? {
            label: resolve(msg`Install ${{ version: getProviderVersionLabel(targetVersion) }}`),
            targetVersion,
          }
        : { label: isReinstall ? resolve(msg("Reinstall")) : resolve(msg("Update now")) },
    available:
      advisory === null || available === null
        ? null
        : targetVersion !== null
          ? { kind: "recommended", version: available }
          : provider?.versionAdvisory?.status === "behind_latest" &&
              latestStatus !== "broken" &&
              latestStatus !== "unsupported"
            ? { kind: "latest", version: available }
            : null,
  };
}
