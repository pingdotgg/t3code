import type { AgentsLiveProvider } from "../../domain/settings/AgentsModel.ts";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { providerVersionLabel } from "./AgentsProviderLogic.ts";

/**
 * The provider facts the version advisory reads. The pushed `ProviderVersionFacts` has all of them;
 * the fetched `AgentsLiveProvider` projection lacks the recommendation and install details.
 */
export interface ProviderVersionFacts {
  readonly enabled: boolean;
  readonly installed: boolean;
  readonly status: string;
  readonly version: string | null;
  readonly installedVersion?: string | null | undefined;
  readonly message?: string | null | undefined;
  readonly versionAdvisory?:
    | {
        readonly status: string;
        readonly latestVersion: string | null;
        readonly updateCommand: string | null;
        readonly canUpdate: boolean;
        readonly canInstallVersion?: boolean | undefined;
        readonly message: string | null;
      }
    | null
    | undefined;
  readonly compatibilityAdvisory?:
    | {
        readonly status: string;
        readonly latestVersionStatus?: string | undefined;
        readonly message: string | null;
        readonly recommendedVersion: string | null;
        readonly recommendedRange: string | null;
      }
    | undefined;
  readonly updateState?:
    | { readonly status: string; readonly message: string | null | undefined }
    | undefined;
}

/** The fetched projection's facts, for when no pushed provider is at hand. */
export const factsOfProjection = (live: AgentsLiveProvider): ProviderVersionFacts => ({
  enabled: live.enabled,
  installed: live.installed,
  status: live.status,
  version: live.version,
  message: live.message,
  versionAdvisory: live.versionAdvisory,
  compatibilityAdvisory:
    live.compatibilityStatus === null
      ? undefined
      : {
          status: live.compatibilityStatus,
          message: live.compatibilityMessage,
          recommendedVersion: null,
          recommendedRange: null,
        },
  updateState:
    live.updateStatus === null
      ? undefined
      : { status: live.updateStatus, message: live.updateMessage },
});

const COMPATIBILITY_TITLES: Partial<Record<string, string>> = {
  graceful: msg("Limited support"),
  unsupported: msg("Unsupported version"),
  broken: msg("Known broken version"),
};

export interface ProviderAdvisory {
  readonly title: string;
  readonly detail: string;
  readonly updateCommand: string | null;
  readonly emphasis: "normal" | "strong";
  /** The version a compatibility advisory recommends, installed by "Install vX". */
  readonly targetVersion: string | null;
  /** npm left the launcher without its platform package, so the action reinstalls. */
  readonly isReinstall: boolean;
  /** A compatibility problem or a broken install draws the warning triangle. */
  readonly isWarning: boolean;
}

const latestIsIncompatible = (provider: ProviderVersionFacts) =>
  provider.compatibilityAdvisory?.latestVersionStatus === "broken" ||
  provider.compatibilityAdvisory?.latestVersionStatus === "unsupported";

/** apps/web's getProviderVersionAdvisoryPresentation. */
function versionAdvisory(
  provider: ProviderVersionFacts,
  enabled: boolean,
  m: M,
): Omit<ProviderAdvisory, "isReinstall" | "isWarning"> | null {
  const advisory = provider.versionAdvisory;
  const compatibility = provider.compatibilityAdvisory;
  const compatibilityTitle =
    compatibility === undefined ? undefined : COMPATIBILITY_TITLES[compatibility.status];
  if (enabled && compatibility && compatibilityTitle !== undefined) {
    const targetVersion = compatibility.recommendedVersion;
    const recommendation = providerVersionLabel(targetVersion) ?? compatibility.recommendedRange;
    // Latest package versions cannot be updated into recommendations requiring another package.
    return {
      title: m(compatibilityTitle),
      detail:
        compatibility.message ??
        (recommendation
          ? m(msg`Use ${{ version: recommendation }} for full support.`)
          : m(msg("Update for full support."))),
      updateCommand:
        targetVersion || latestIsIncompatible(provider) || advisory?.status === "current"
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
    latestIsIncompatible(provider)
  ) {
    return null;
  }
  const latest = providerVersionLabel(advisory.latestVersion);
  return {
    title: m(msg("Update available")),
    detail:
      advisory.message ??
      (latest
        ? m(msg`Update available: install ${{ version: latest }}.`)
        : m(msg("Update available: install the latest provider version."))),
    updateCommand: advisory.updateCommand,
    emphasis: "normal",
    targetVersion: null,
  };
}

// npm can install a launcher without its platform package; the launcher then reports this.
const MISSING_PLATFORM_PACKAGE = "Missing optional dependency";

/** apps/web's getProviderReinstallCommand. */
function reinstallCommand(provider: ProviderVersionFacts): string | null {
  const advisory = provider.versionAdvisory;
  if (
    !provider.installed ||
    provider.status !== "error" ||
    provider.version ||
    !provider.message?.includes(MISSING_PLATFORM_PACKAGE) ||
    latestIsIncompatible(provider) ||
    advisory?.canUpdate !== true ||
    !advisory.updateCommand
  ) {
    return null;
  }
  return advisory.updateCommand;
}

/** What the version icon's popover and the Status row's update button say for `provider`. */
export function providerAdvisory(
  provider: ProviderVersionFacts | undefined,
  enabled: boolean,
  m: M = mFallback,
): ProviderAdvisory | null {
  if (provider === undefined) return null;
  const compatibility = provider.compatibilityAdvisory?.status;
  const hasCompatibilityWarning =
    enabled &&
    compatibility !== undefined &&
    compatibility !== "supported" &&
    compatibility !== "unknown";
  const update = versionAdvisory(provider, enabled, m);
  if (update !== null) return { ...update, isReinstall: false, isWarning: hasCompatibilityWarning };
  const reinstall = enabled ? reinstallCommand(provider) : null;
  return reinstall === null
    ? null
    : {
        title: m(msg("Reinstall needed")),
        detail: m(
          msg("This installation is missing files it needs to start. Reinstall it to fix it."),
        ),
        updateCommand: reinstall,
        emphasis: "strong",
        targetVersion: null,
        isReinstall: true,
        isWarning: true,
      };
}

/** apps/web's isProviderSettingsUpdateCandidate: the Status row offers one-click updates. */
export function canUpdateFromSettings(provider: ProviderVersionFacts | undefined): boolean {
  return (
    provider !== undefined &&
    provider.enabled &&
    !latestIsIncompatible(provider) &&
    provider.versionAdvisory?.status === "behind_latest" &&
    provider.versionAdvisory.canUpdate === true
  );
}

/** apps/web's canInstallRecommended: the server can install the advisory's recommended version. */
export function canInstallRecommended(provider: ProviderVersionFacts | undefined): boolean {
  return (
    provider !== undefined &&
    Boolean(provider.compatibilityAdvisory?.message) &&
    Boolean(provider.compatibilityAdvisory?.recommendedVersion) &&
    provider.versionAdvisory?.canInstallVersion === true
  );
}

/** apps/web's getProviderRestartNotice: only OpenCode reports a CLI apart from its server. */
export function providerRestartNotice(provider: ProviderVersionFacts | undefined): string | null {
  return provider?.updateState?.status === "succeeded" &&
    provider.installedVersion != null &&
    provider.version != null &&
    provider.installedVersion !== provider.version
    ? (provider.updateState.message ?? null)
    : null;
}

/** The update's failure or "already current" line, shown under the button once it settles. */
export function providerUpdateProblem(provider: ProviderVersionFacts | undefined): string | null {
  const state = provider?.updateState;
  return state?.status === "failed" || state?.status === "unchanged"
    ? (state.message ?? null)
    : null;
}
