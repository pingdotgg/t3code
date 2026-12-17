/** Pure helpers for mobile inline provider installation status and actions on Settings → Providers. */

/** Whether a provider row on Settings → Providers should offer an inline Install button before sign-in. */
export function needsInlineProviderInstall(provider: {
  readonly enabled: boolean;
  readonly installed: boolean;
  readonly setup?: { readonly canInstall?: boolean } | null;
}): boolean {
  return provider.enabled && !provider.installed && provider.setup?.canInstall === true;
}

export interface ProviderInstallStateLike {
  readonly phase: string;
  readonly downloadedBytes: number;
  readonly totalBytes: number | null;
  readonly operationId: string | null;
  readonly message?: string | null;
}

export interface ProviderInstallSummary {
  readonly active: boolean;
  readonly status: string;
  readonly action: "install" | "retry" | "cancel" | null;
}

const megabytes = (bytes: number) => (bytes / 1_000_000).toFixed(1);

/** Live status line and trailing action for an inline provider Install row on mobile. */
export function providerInstallSummary(
  installation: ProviderInstallStateLike | null,
): ProviderInstallSummary {
  if (installation === null) {
    return { active: false, status: "Not installed", action: "install" };
  }
  if (installation.phase === "downloading") {
    const status =
      installation.totalBytes === null
        ? `Downloading ${megabytes(installation.downloadedBytes)} MB…`
        : `Downloading ${megabytes(installation.downloadedBytes)} MB of ${megabytes(installation.totalBytes)} MB…`;
    return { active: true, status, action: installation.operationId ? "cancel" : null };
  }
  if (installation.phase === "extracting") {
    return {
      active: true,
      status: "Extracting…",
      action: installation.operationId ? "cancel" : null,
    };
  }
  if (installation.phase === "verifying") {
    return {
      active: true,
      status: "Checking download…",
      action: installation.operationId ? "cancel" : null,
    };
  }
  if (installation.phase === "failed" || installation.phase === "cancelled") {
    return {
      active: false,
      status:
        installation.message?.trim() ||
        (installation.phase === "failed" ? "Installation failed" : "Installation cancelled"),
      action: "retry",
    };
  }
  return { active: false, status: "Not installed", action: "install" };
}
