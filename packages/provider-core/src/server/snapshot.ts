import type { ProviderUsageLimitsUpdate } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettingsError } from "@t3tools/contracts/settings";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";
import type { ProviderMaintenanceCapabilities } from "./maintenance.ts";

/** authLabel names the plan, for drivers whose usage report carries it. */
export type ProviderUsageLimitsReport = ProviderUsageLimitsUpdate & {
  readonly checkedAt: string;
  readonly authLabel?: string;
  /** A full reading replaces sparse windows and clears a previous probe failure. */
  readonly complete?: boolean;
  /** The user withdrew usage access: drop every window and ask for access again. */
  readonly needsUsageAccess?: true;
};

export interface ManagedServerProvider {
  /** Cached; pass { fresh: true } before executing updates. */
  readonly resolveMaintenance: (options?: {
    readonly fresh?: boolean;
  }) => Effect.Effect<ProviderMaintenanceCapabilities>;
  readonly getSnapshot: Effect.Effect<ServerProvider>;
  /** True while getSnapshot still returns the placeholder from before the first completed check. */
  readonly isAwaitingFirstCheck?: Effect.Effect<boolean>;
  /**
   * When the last finished sign-in through T3 changed the login, for providers whose snapshot can
   * look the same for another account. Stays undefined until that sign-in ends.
   */
  readonly signedInAt?: Effect.Effect<number | undefined>;
  readonly refresh: Effect.Effect<ServerProvider>;
  /** `fresh` marks a user's refresh, which skips a provider's own limit on how often it reads. */
  readonly refreshUsage?: (options?: {
    readonly fresh?: boolean;
  }) => Effect.Effect<void, ServerSettingsError>;
  readonly streamChanges: Stream.Stream<ServerProvider>;
  /**
   * Merge windows by ID and set any authLabel; an update with no window leaves the snapshot
   * untouched unless it sets `needsUsageAccess`.
   */
  readonly applyUsageLimits: (update: ProviderUsageLimitsReport) => Effect.Effect<void>;
}
