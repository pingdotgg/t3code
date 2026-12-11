import type { ProviderInstallState, ServerProvider } from "@t3tools/contracts";

export type ProviderInstallAction = "cancel" | "install" | "update" | "reinstall" | "retry";

export function isProviderInstallActive(installation: ProviderInstallState | null | undefined) {
  return (
    installation?.phase === "downloading" ||
    installation?.phase === "extracting" ||
    installation?.phase === "verifying"
  );
}

/** The one action a provider's runtime row offers, so every client shows the same button. */
export function providerInstallAction(
  provider: Pick<ServerProvider, "driver" | "installed" | "setup">,
  installation: ProviderInstallState | null | undefined,
): ProviderInstallAction | null {
  if (!installation) return null;
  if (isProviderInstallActive(installation)) return installation.operationId ? "cancel" : null;
  if (!provider.setup?.canInstall) return null;
  if (installation.installedVersion) {
    // The vendor scripts for Claude Code and Codex stop at an installed CLI, so they cannot reinstall it.
    if (
      installation.source !== "managed" &&
      (provider.driver === "claudeAgent" || provider.driver === "codex")
    ) {
      return null;
    }
    return installation.version && installation.version !== installation.installedVersion
      ? "update"
      : "reinstall";
  }
  // A CLI on PATH is used as is; only Antigravity offers its managed runtime next to one.
  if (provider.installed && provider.driver !== "antigravity") return null;
  return installation.phase === "failed" || installation.phase === "cancelled"
    ? "retry"
    : "install";
}
