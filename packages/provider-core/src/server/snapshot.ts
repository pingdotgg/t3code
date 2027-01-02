import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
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
  /** The reading says nothing about the plan, so a complete one must not clear its label. */
  readonly keepAuthLabel?: true;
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
  readonly refresh: Effect.Effect<ServerProvider>;
  /** `fresh` marks a user's refresh, which skips a provider's own limit on how often it reads. */
  readonly refreshUsage?: (options?: {
    readonly fresh?: boolean;
  }) => Effect.Effect<void, ServerSettingsError>;
  /**
   * When the account's own limits let `model` run again, for a usage limit that gave no reset
   * time. Null for a temporary rate limit. It can take as long as a usage read.
   */
  readonly usageLimitResetAt?: (
    failure: OrchestrationV2ProviderFailure,
    model: string | null,
  ) => Effect.Effect<string | null>;
  readonly streamChanges: Stream.Stream<ServerProvider>;
  /**
   * Merge windows by ID and set any authLabel; an update with no window leaves the snapshot
   * untouched unless it sets `needsUsageAccess`.
   */
  readonly applyUsageLimits: (update: ProviderUsageLimitsReport) => Effect.Effect<void>;
}
