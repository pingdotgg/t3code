import type { AgentsLiveProvider } from "../../domain/settings/AgentsModel.ts";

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

/** apps/web's getProviderRestartNotice: only OpenCode reports a CLI apart from its server. */
export function providerRestartNotice(provider: ProviderVersionFacts | undefined): string | null {
  return provider?.updateState?.status === "succeeded" &&
    provider.installedVersion != null &&
    provider.version != null &&
    provider.installedVersion !== provider.version
    ? (provider.updateState.message ?? null)
    : null;
}
