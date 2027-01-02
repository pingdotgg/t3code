import type { ServerSetTelemetryTierInput } from "@t3tools/contracts/server";
import { isTelemetryTierBelow, type TelemetryTier } from "@t3tools/contracts/settings";

/**
 * What a host saves for a telemetry tier write, or undefined when it keeps its choice. `saved`
 * is the host's saved choice and `now` the host's clock, as an ISO time.
 */
export function telemetryTierWrite(
  input: ServerSetTelemetryTierInput,
  saved: { readonly tier: TelemetryTier; readonly updatedAt?: string | undefined },
  now: string,
): { readonly tier: TelemetryTier; readonly updatedAt: string } | undefined {
  const fleetSync = input.source === "fleet_sync";
  // A choice older than the one saved here is stale. Device clocks differ, so a tie or an
  // unreadable time is not stale, and a stale choice made on this host can still lower.
  const given = input.updatedAt ?? now;
  const stale = Date.parse(given) < Date.parse(saved.updatedAt ?? "");
  const lowers = isTelemetryTierBelow(input.tier, saved.tier);
  // Another device's choice only lowers, and only when it has the time the user made it: a
  // default is not a choice. Any write raises only when the user reviewed this host for it,
  // so a reduction that arrives after a lower choice cannot undo that choice.
  const timed = Number.isFinite(Date.parse(input.updatedAt ?? ""));
  const raises = isTelemetryTierBelow(saved.tier, input.tier);
  if (fleetSync ? stale || !lowers || !timed : raises && (stale || input.raise !== true)) {
    return undefined;
  }
  // The saved time never moves back, so a raise older than it stays stale. A stale reduction
  // and one with no time on a host whose clock is behind both keep the saved time.
  const updatedAt =
    saved.updatedAt != null && Date.parse(given) < Date.parse(saved.updatedAt)
      ? saved.updatedAt
      : given;
  return { tier: input.tier, updatedAt };
}
