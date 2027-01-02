import type {
  ProviderUsageLimitsUpdate,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { planUsageWindows } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

const WINDOW_KIND_ORDER: Record<ServerProviderUsageWindow["kind"], number> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

export function clampPercent(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0;
}

function sortWindows(
  windows: Iterable<ServerProviderUsageWindow>,
): ReadonlyArray<ServerProviderUsageWindow> {
  return [...windows].toSorted(
    (left, right) =>
      WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind] ||
      left.id.localeCompare(right.id),
  );
}

export function makeUsageLimits(input: {
  readonly checkedAt: string;
  readonly windows: Iterable<ServerProviderUsageWindow>;
}): ServerProviderUsageLimits {
  return { checkedAt: input.checkedAt, windows: sortWindows(input.windows) };
}

export function makeUnavailableUsageLimits(input: {
  readonly checkedAt: string;
  readonly reason: "unsupported" | "probeFailed";
  readonly message?: string;
}): ServerProviderUsageLimits {
  return {
    checkedAt: input.checkedAt,
    windows: [],
    unavailable: {
      reason: input.reason,
      ...(input.message ? { message: input.message } : {}),
    },
  };
}

// A token tick advances the display timestamp for the whole snapshot. Keep
// the actual probe and window times server-side, including across metadata refreshes.
const probes = new WeakMap<
  ServerProviderUsageLimits["windows"],
  ServerProviderUsageLimits | null
>();
const updateTimes = new WeakMap<ServerProviderUsageWindow, string>();
// Without an explicit live decision, eligibility dates from the snapshot's probe.
const liveOverageTimes = new WeakMap<ServerProviderUsageWindow, string>();
// The snapshot's latest live decision, so a probe skips the merge when there is none.
const lastOverageTime = new WeakMap<ServerProviderUsageLimits["windows"], string>();
// A usage or health check can omit the workspace id. Its windows are fresh, but
// the retained id still dates from the last probe that supplied it.
const retainedWorkspaceTime = new WeakMap<ServerProviderUsageLimits["windows"], string>();
// Keep the credential digest with the auth that produced the reading, off the wire.
export const usageCredentialKeys = new WeakMap<ServerProvider["auth"], string>();
// A fallback credential can report its own limits after a workspace confirmed no budgets.
export const workspaceUsage = new WeakMap<ServerProviderUsageLimits, ServerProviderUsageLimits>();

const latest = (a = "", b = "") => (a > b ? a : b);

export type UsageReport = ServerProvider & { readonly partial?: boolean };

// A probe can confirm a streamed refill without changing any displayed field.
export function usageProbeTime(provider: ServerProvider, field: "usage" | "workspace" = "usage") {
  const limits = provider.usageLimits;
  if (!limits) return;
  const original = probes.get(limits.windows);
  const probe = original === undefined ? limits : original;
  if (!probe) return;
  return field === "workspace"
    ? (retainedWorkspaceTime.get(probe.windows) ?? probe.checkedAt)
    : probe.checkedAt;
}

export function usageReports(provider: ServerProvider): UsageReport[] {
  const limits = provider.usageLimits;
  if (!limits) return [provider];
  const probe = probes.get(limits.windows);
  if (probe === undefined) return [provider];
  const reports: UsageReport[] = probe ? [{ ...provider, usageLimits: probe }] : [];
  for (const [checkedAt, windows] of Map.groupBy(
    planUsageWindows(provider.driver, limits.windows),
    // A live credit decision is news even when the utilization beside it is not.
    (w) => latest(updateTimes.get(w), liveOverageTimes.get(w)),
  )) {
    if (checkedAt && (!probe || checkedAt > probe.checkedAt))
      reports.push({ ...provider, partial: true, usageLimits: { checkedAt, windows } });
  }
  return reports;
}

export function applyUsageLimitsUpdate(input: {
  readonly previous: ServerProviderUsageLimits | undefined;
  readonly update: ProviderUsageLimitsUpdate;
  readonly checkedAt: string;
}): ServerProviderUsageLimits | undefined {
  const { previous, update } = input;
  if (update.windows.length === 0 || previous?.unavailable?.reason === "unsupported") {
    return previous;
  }
  const merged = new Map(previous?.windows.map((window) => [window.id, window] as const));
  // Codex repeats unchanged limits on token ticks; avoid allocating snapshots for no-ops.
  let changed = false;
  let decidedAt = previous && lastOverageTime.get(previous.windows);
  for (const window of update.windows) {
    const existing = merged.get(window.id);
    const next: ServerProviderUsageWindow = {
      ...window,
      usedPercent: clampPercent(window.usedPercent),
      ...(window.overageAllowed === undefined && existing?.overageAllowed !== undefined
        ? { overageAllowed: existing.overageAllowed }
        : {}),
      ...(window.resetsAt === undefined && existing?.resetsAt !== undefined
        ? { resetsAt: existing.resetsAt }
        : {}),
      ...(window.windowDurationMins === undefined && existing?.windowDurationMins !== undefined
        ? { windowDurationMins: existing.windowDurationMins }
        : {}),
    };
    const usageMoved = !existing || !usageWindowEquals(existing, next);
    // No decision reads the same as a denial.
    const moved = usageMoved || !existing.overageAllowed !== !next.overageAllowed;
    const overageAt =
      window.overageAllowed !== undefined
        ? input.checkedAt
        : existing && liveOverageTimes.get(existing);
    if (window.overageAllowed !== undefined) decidedAt = input.checkedAt;
    // A repeated decision refreshes its time without publishing an unchanged snapshot.
    if (overageAt) liveOverageTimes.set(moved ? next : existing, overageAt);
    if (moved) {
      const usageAt = usageMoved ? input.checkedAt : updateTimes.get(existing);
      if (usageAt) updateTimes.set(next, usageAt);
      merged.set(window.id, next);
      changed = true;
    }
  }
  if (!changed && previous !== undefined) {
    if (decidedAt) lastOverageTime.set(previous.windows, decidedAt);
    return previous;
  }
  const unavailable =
    previous === undefined ? { reason: "probeFailed" as const } : previous.unavailable;
  const limits = makeUsageLimits({ checkedAt: input.checkedAt, windows: merged.values() });
  if (decidedAt) lastOverageTime.set(limits.windows, decidedAt);
  const probe = previous && probes.get(previous.windows);
  probes.set(limits.windows, probe === undefined ? (previous ?? null) : probe);
  return {
    ...limits,
    ...(previous?.resetCredits !== undefined ? { resetCredits: previous.resetCredits } : {}),
    ...(previous?.zeroSpendCap ? { zeroSpendCap: true } : {}),
    ...(unavailable !== undefined ? { unavailable } : {}),
  };
}

function usageWindowEquals(a: ServerProviderUsageWindow, b: ServerProviderUsageWindow): boolean {
  return (
    a.id === b.id &&
    a.kind === b.kind &&
    a.label === b.label &&
    a.usedPercent === b.usedPercent &&
    (a.modelIds === b.modelIds ||
      (a.modelIds !== undefined &&
        b.modelIds !== undefined &&
        a.modelIds.length === b.modelIds.length &&
        a.modelIds.every((id, index) => id === b.modelIds?.[index]))) &&
    (a.providerIds === b.providerIds ||
      (a.providerIds !== undefined &&
        b.providerIds !== undefined &&
        a.providerIds.length === b.providerIds.length &&
        a.providerIds.every((id, index) => id === b.providerIds?.[index]))) &&
    a.resetsAt === b.resetsAt &&
    a.windowDurationMins === b.windowDurationMins
  );
}

export function resolveUsageLimitsAfterProbe(input: {
  readonly published: ServerProviderUsageLimits | undefined;
  readonly probed: ServerProviderUsageLimits | undefined;
  readonly retainedWorkspace?: ServerProvider | undefined;
}): ServerProviderUsageLimits | undefined {
  const { published, probed, retainedWorkspace } = input;
  if (probed && retainedWorkspace?.auth.workspaceId) {
    retainedWorkspaceTime.set(
      probed.windows,
      usageProbeTime(retainedWorkspace, "workspace") ?? retainedWorkspace.checkedAt,
    );
  }
  if (!published) return probed;
  const previous = probes.get(published.windows);
  // Bare unsupported means the account has no limits. With a message it asks for a sign-in or
  // update that may since have happened, so a failed read replaces it.
  if (
    published.unavailable?.reason === "unsupported" &&
    !published.unavailable.message &&
    probed?.unavailable?.reason === "probeFailed"
  )
    return published;
  if (
    published.unavailable &&
    (published.unavailable.reason !== "probeFailed" || previous === undefined)
  )
    return probed;
  if (probed?.unavailable?.reason === "probeFailed") return published;
  if (!probed || probed.unavailable || probed.needsUsageAccess) return probed;
  const decidedAt = lastOverageTime.get(published.windows) ?? "";
  const ticked = Date.parse(published.checkedAt) > Date.parse(probed.checkedAt);
  if (
    ticked &&
    (previous === undefined ||
      (previous && !previous.unavailable && previous.checkedAt >= probed.checkedAt))
  )
    return { ...probed, checkedAt: published.checkedAt, windows: published.windows };
  if (!ticked && decidedAt <= probed.checkedAt) return probed;
  // A tick during a probe only supersedes the windows it updated. A repeated overage
  // decision supersedes the probe's too, though it left the published snapshot alone.
  let checkedAt = ticked ? published.checkedAt : probed.checkedAt;
  const merged = new Map(probed.windows.map((window) => [window.id, window]));
  for (const window of published.windows) {
    const probedWindow = merged.get(window.id);
    const updatedAt = updateTimes.get(window) ?? "";
    const overageAt = liveOverageTimes.get(window) ?? "";
    const base = updatedAt > probed.checkedAt ? window : probedWindow;
    const decided = overageAt > probed.checkedAt;
    if (!base || (base === probedWindow && !decided)) continue;
    const { overageAllowed: _prior, ...usage } = base;
    const overageAllowed = (decided ? window : probedWindow)?.overageAllowed;
    const next = overageAllowed === undefined ? usage : { ...usage, overageAllowed };
    if (base === window) updateTimes.set(next, updatedAt);
    if (decided) liveOverageTimes.set(next, overageAt);
    checkedAt = latest(checkedAt, latest(updatedAt, overageAt));
    merged.set(window.id, next);
  }
  if (checkedAt === probed.checkedAt) return probed;
  const windows = sortWindows(merged.values());
  if (decidedAt > probed.checkedAt) lastOverageTime.set(windows, decidedAt);
  probes.set(windows, probed);
  return { ...probed, checkedAt, windows };
}

/** What a provider reports when its limits need the user's usage access first. */
const needsUsageAccessLimits: Effect.Effect<ServerProviderUsageLimits> = Effect.map(
  DateTime.now,
  (now) => ({ checkedAt: DateTime.formatIso(now), windows: [], needsUsageAccess: true }),
);

/** Runs a limits read that opens the provider's own sign-in files only once the user allows usage access. */
export const withUsageAccess = <E, R>(
  usageAccess: Effect.Effect<boolean>,
  read: Effect.Effect<ServerProviderUsageLimits, E, R>,
): Effect.Effect<ServerProviderUsageLimits, E, R> =>
  Effect.flatMap(usageAccess, (allowed) => (allowed ? read : needsUsageAccessLimits));
