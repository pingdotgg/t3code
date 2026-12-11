import type {
  HostPrerequisite,
  HostPrerequisiteKind,
  ProviderInstanceId,
  ServerProvider,
} from "@t3tools/contracts";
import { isVendorCliInstallDriver } from "@t3tools/shared/vendorCliInstall";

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

/**
 * The model Start free opens a thread on, or null when there is no free one. Only OpenCode with no
 * account connected is on free models, and then it lists nothing else; a connected account can make
 * any listed model paid.
 */
export function freeStartModel(provider: ServerProvider): string | null {
  if (provider.auth.type !== "opencode-free") return null;
  const models = provider.models.filter((model) => !model.isCustom);
  return (models.find((model) => model.isDefault) ?? models[0])?.slug ?? null;
}

/** Ready and signed in or free, yet with no free model to open a thread on. */
export function freeModelsUnavailable(provider: ServerProvider): boolean {
  return (
    isProviderReadyForPrompt(provider) &&
    provider.auth.status === "authenticated" &&
    freeStartModel(provider) === null
  );
}

/** Ready for a prompt with a model to take it on: OpenCode's free models can be none at all. */
export function canStartChat(provider: ServerProvider): boolean {
  return (
    isProviderReadyForPrompt(provider) &&
    !(provider.auth.type === "opencode-free" && freeStartModel(provider) === null)
  );
}

/**
 * The host tool an agent's install needs but the host lacks, or null. The vendors' install
 * scripts download with curl; OpenCode's managed install does not.
 */
export function installBlockedBy(
  provider: ServerProvider,
  missing: ReadonlyArray<HostPrerequisite>,
): HostPrerequisiteKind | null {
  if (provider.installed || !isVendorCliInstallDriver(provider.driver)) return null;
  return missing.some((item) => item.kind === "curl") ? "curl" : null;
}

/**
 * Start free from the click until the first thread opens. Each start is a new attempt, and a
 * result from an older attempt is dropped.
 */
export type FreeStartState =
  | { readonly phase: "idle"; readonly attempt: number }
  | {
      readonly phase: "installing" | "starting" | "opening" | "failed";
      readonly attempt: number;
      readonly instanceId: ProviderInstanceId;
    };

export type FreeStartEvent =
  | { readonly type: "start"; readonly instanceId: ProviderInstanceId }
  // The agent is on and installed.
  | { readonly type: "installed"; readonly attempt: number }
  // The agent is ready on free models, so the first thread opens.
  | { readonly type: "ready"; readonly attempt: number }
  // Install, start, or opening the thread failed or took too long.
  | { readonly type: "failed"; readonly attempt: number }
  | { readonly type: "cancel" };

export const FREE_START_IDLE: FreeStartState = { phase: "idle", attempt: 0 };

export function freeStartTransition(state: FreeStartState, event: FreeStartEvent): FreeStartState {
  if (event.type === "start") {
    if (state.phase === "installing" || state.phase === "starting" || state.phase === "opening") {
      return state;
    }
    return { phase: "installing", attempt: state.attempt + 1, instanceId: event.instanceId };
  }
  if (event.type === "cancel") return { phase: "idle", attempt: state.attempt };
  if (state.phase === "idle" || event.attempt !== state.attempt) return state;
  switch (event.type) {
    case "installed":
      return state.phase === "installing" ? { ...state, phase: "starting" } : state;
    case "ready":
      return state.phase === "starting" ? { ...state, phase: "opening" } : state;
    case "failed":
      return state.phase === "failed" ? state : { ...state, phase: "failed" };
  }
}
