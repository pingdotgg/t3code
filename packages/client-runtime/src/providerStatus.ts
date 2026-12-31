import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import { mSource, msg, type M } from "gt-i18n";

import { providerClients } from "./providerClients.ts";
import { isProviderCheckPending } from "./state/providerInstanceDisplay.ts";

export type ProviderStatusKey = "disabled" | "error" | "neutral" | "ready" | "warning";

/** The server names a custom endpoint in English; other auth labels are product or plan names. */
function providerAuthLabel(
  { auth, driver }: Pick<ServerProvider, "auth" | "driver">,
  resolve: M = mSource,
): string | undefined {
  if (auth.type === "customEndpoint") return resolve(msg("Custom API endpoint"));
  // "Grok Build account" says no more than that it is signed in.
  if (auth.label === `${providerClients.get(driver)?.label} account`) return undefined;
  // "ChatGPT Pro 200 Subscription" names a plan without its last word; "Claude Subscription" doesn't.
  return auth.label?.replace(/^(\S+ \S.*) Subscription$/, "$1") ?? auth.type;
}

// Antigravity's local health check verifies installation, not Google sign-in.
// API-key and Agent Platform warnings still need attention.
function isAntigravitySignInUnchecked(provider: ServerProvider): boolean {
  return (
    provider.driver === "antigravity" &&
    provider.installed &&
    provider.status === "warning" &&
    provider.auth.status === "unknown" &&
    (provider.auth.type === undefined ||
      provider.auth.type === "oauth-personal" ||
      provider.auth.type === "oauth-business")
  );
}

export function getProviderStatusKey(provider: ServerProvider | undefined): ProviderStatusKey {
  if (provider && !provider.enabled) return "disabled";
  if (provider && !isProviderAvailable(provider)) return "error";
  if (provider && isAntigravitySignInUnchecked(provider)) return "neutral";
  return provider?.status ?? "warning";
}

/** The color of an instance's status dot under its effective switch. */
export function providerStatusTone(
  provider: ServerProvider | undefined,
  enabled: boolean,
): "success" | "warning" | "danger" | "muted" {
  // An ACP agent that is not prepared reports the same fields as one still being checked.
  if (
    !enabled ||
    provider === undefined ||
    (provider.driver !== "acpRegistry" && isProviderCheckPending(provider))
  ) {
    return "muted";
  }
  switch (getProviderStatusKey({ ...provider, enabled })) {
    case "ready":
      return "success";
    case "warning":
      return "warning";
    case "error":
      // Not set up yet is a step to take, not a failure.
      return !provider.installed || provider.auth.status === "unauthenticated"
        ? "warning"
        : "danger";
    case "disabled":
    case "neutral":
      return "muted";
  }
}

export function getProviderSummary(provider: ServerProvider | undefined, resolve: M = mSource) {
  if (!provider) {
    return {
      headline: resolve(msg("Checking provider status")),
      detail: resolve(
        msg("Waiting for the server to report installation and authentication details."),
      ),
    };
  }
  if (provider.enabled && !isProviderAvailable(provider)) {
    return {
      headline: resolve(msg({ context: "provider status" })`Unavailable`),
      detail: provider.unavailableReason ?? provider.message ?? null,
    };
  }
  // Off on the device, but on for the selected project: nothing has checked it.
  if (provider.enabled && provider.status === "disabled") {
    return { headline: resolve(msg("Not checked yet")), detail: null };
  }
  if (!provider.enabled) {
    return {
      headline: resolve(msg({ context: "setting state" })`Off`),
      detail: provider.message ?? resolve(msg("Turn this provider on to use it in new threads.")),
    };
  }
  // An ACP agent that is not prepared reports the same fields as one still being checked.
  if (
    isProviderAvailable(provider) &&
    provider.driver !== "acpRegistry" &&
    isProviderCheckPending(provider)
  ) {
    return {
      headline: resolve(msg("Checking provider status")),
      detail: provider.message ?? null,
    };
  }
  if (!provider.installed) {
    return {
      headline: resolve(msg("Not installed")),
      detail: provider.message ?? resolve(msg("This provider's command-line tool wasn't found.")),
    };
  }
  if (provider.auth.status === "unauthenticated") {
    const authLabel = providerAuthLabel(provider, resolve);
    return {
      headline: authLabel
        ? resolve(msg`Not signed in · ${{ method: authLabel }}`)
        : resolve(msg("Not signed in")),
      detail: provider.message ?? null,
    };
  }
  if (isAntigravitySignInUnchecked(provider)) {
    return {
      headline: resolve(msg("Sign-in not checked")),
      detail: provider.message ?? null,
    };
  }
  if (provider.status === "warning") {
    return {
      headline: resolve(msg("Needs attention")),
      detail:
        provider.message ??
        resolve(msg("The provider is installed, but the server could not fully verify it.")),
    };
  }
  if (provider.status === "error") {
    return {
      headline: resolve(msg({ context: "provider status" })`Unavailable`),
      detail: provider.message ?? resolve(msg("The provider failed its startup checks.")),
    };
  }
  if (provider.auth.status === "authenticated") {
    const authLabel = providerAuthLabel(provider, resolve);
    return {
      headline: authLabel
        ? resolve(msg`Signed in · ${{ method: authLabel }}`)
        : resolve(msg("Signed in")),
      detail: provider.message ?? null,
      account: authLabel,
    };
  }
  return {
    headline: resolve(msg({ context: "a provider that can be used" })`Ready`),
    detail: provider.message ?? null,
  };
}

/** An instance's status under its effective switch, which a project override can move off the snapshot's. */
export function getProviderInstanceSummary(
  provider: ServerProvider | undefined,
  enabled: boolean,
  resolve: M = mSource,
) {
  return enabled
    ? getProviderSummary(provider && { ...provider, enabled }, resolve)
    : { headline: resolve(msg({ context: "setting state" })`Off`), detail: null };
}

/** The version a provider runs. One not installed may still name the version T3 Code would install. */
export const installedProviderVersion = (provider: ServerProvider | undefined) =>
  provider?.installed === true ? getProviderVersionLabel(provider.version) : null;

export function getProviderVersionLabel(version: string | null | undefined) {
  if (!version) return null;
  const antigravity = /^agy_acp_server_(\d{4})(\d{2})(\d{2})_\d+(?:_(\w+))?$/.exec(version);
  if (antigravity) {
    const [, year, month, day, candidate] = antigravity;
    return `${year}-${month}-${day}${candidate ? ` ${candidate}` : ""}`;
  }
  return /^\d/.test(version) ? `v${version}` : version;
}
