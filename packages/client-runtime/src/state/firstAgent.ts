import type { HostPrerequisiteKind, ServerProvider } from "@t3tools/contracts";

/** Tool names stay English in every language. */
export const HOST_PREREQUISITE_NAMES: Record<HostPrerequisiteKind, string> = {
  developerTools: "Xcode Command Line Tools",
  git: "Git",
  gitBash: "Git Bash",
  curl: "curl",
};

/** An agent that can take a prompt now: on, installed, signed in or free, and healthy. */
export function isProviderReadyForPrompt(provider: ServerProvider): boolean {
  return (
    provider.enabled &&
    provider.installed &&
    provider.status === "ready" &&
    provider.auth.status !== "unauthenticated"
  );
}

/**
 * The OpenCode instance that can start a user on its free models without an account, or null when
 * there is none or it cannot be set up here (such as an OpenCode 1 install that blocks the managed
 * one). The managed policy decides earlier whether OpenCode is listed at all.
 */
export function freeStartProvider(providers: ReadonlyArray<ServerProvider>): ServerProvider | null {
  return (
    providers.find(
      (provider) =>
        provider.driver === "opencode" &&
        provider.status !== "error" &&
        (provider.installed || provider.setup?.canInstall === true),
    ) ?? null
  );
}

/** Ready on free models with nothing to pick from means OpenCode is offering none right now. */
export function freeModelsUnavailable(provider: ServerProvider): boolean {
  return isProviderReadyForPrompt(provider) && provider.models.length === 0;
}
