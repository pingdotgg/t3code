import type { EnvironmentId } from "@t3tools/contracts";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";

export const ACCOUNT_DISCOVERY_INTERVAL_MS = 5 * 60_000;

/**
 * The account machines to register now: discovered, not saved on this phone in
 * any way, not removed by the user, and not already being registered.
 */
export function accountEnvironmentsToConnect(input: {
  readonly enabled: boolean;
  readonly signedIn: boolean;
  readonly catalogReady: boolean;
  readonly discovered: Iterable<RelayClientEnvironmentRecord>;
  readonly catalogEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly dismissedEnvironmentIds: ReadonlySet<string>;
  readonly inFlightEnvironmentIds: ReadonlySet<EnvironmentId>;
}): RelayClientEnvironmentRecord[] {
  if (!input.enabled || !input.signedIn || !input.catalogReady) return [];
  return [...input.discovered].filter(
    (environment) =>
      !input.catalogEnvironmentIds.has(environment.environmentId) &&
      !input.dismissedEnvironmentIds.has(environment.environmentId) &&
      !input.inFlightEnvironmentIds.has(environment.environmentId),
  );
}

/** Whether a foreground or start should ask the account for its machines again. */
export function accountDiscoveryDue(lastRefreshAt: number | null, now: number): boolean {
  return lastRefreshAt === null || now - lastRefreshAt >= ACCOUNT_DISCOVERY_INTERVAL_MS;
}
