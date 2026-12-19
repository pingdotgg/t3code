import type {
  ProviderUsageLimitsUpdate,
  ServerProvider,
  ServerProviderUsageCredits,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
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
const creditUpdates = new WeakMap<
  ServerProviderUsageLimits["windows"],
  { readonly checkedAt: string; readonly credits: ServerProviderUsageCredits | undefined }
>();
// A usage or health check can omit the workspace id. Its windows are fresh, but
// the retained id still dates from the last probe that supplied it.
const retainedWorkspaceTime = new WeakMap<ServerProviderUsageLimits["windows"], string>();
// A fallback credential can report its own limits after a workspace confirmed no budgets.
export const workspaceUsage = new WeakMap<ServerProviderUsageLimits, ServerProviderUsageLimits>();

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
    (w) => updateTimes.get(w),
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
  if (
    (update.windows.length === 0 && update.credits === undefined) ||
    previous?.unavailable?.reason === "unsupported"
  ) {
    return previous;
  }
  const nextCredits =
    update.credits === undefined ? previous?.credits : (update.credits ?? undefined);
  if (previous === undefined && update.windows.length === 0 && nextCredits === undefined) {
    return undefined;
  }
  const merged = new Map(previous?.windows.map((window) => [window.id, window] as const));
  // Codex repeats unchanged limits on token ticks; avoid allocating snapshots for no-ops.
  let changed = false;
  for (const window of update.windows) {
    const existing = merged.get(window.id);
    const next: ServerProviderUsageWindow = {
      ...window,
      usedPercent: clampPercent(window.usedPercent),
      ...(window.resetsAt === undefined && existing?.resetsAt !== undefined
        ? { resetsAt: existing.resetsAt }
        : {}),
      ...(window.windowDurationMins === undefined && existing?.windowDurationMins !== undefined
        ? { windowDurationMins: existing.windowDurationMins }
        : {}),
    };
    if (existing === undefined || !usageWindowEquals(existing, next)) {
      updateTimes.set(next, input.checkedAt);
      merged.set(window.id, next);
      changed = true;
    }
  }
  const creditsChanged =
    update.credits !== undefined && !usageCreditsEquals(previous?.credits, nextCredits);
  if (creditsChanged) {
    changed = true;
  }
  if (!changed && previous !== undefined) {
    // Still record explicit credit observations without reallocating so an older in-flight probe cannot restore stale credits.
    if (update.credits !== undefined) {
      creditUpdates.set(previous.windows, { checkedAt: input.checkedAt, credits: nextCredits });
    }
    return previous;
  }
  const unavailable =
    previous === undefined ? { reason: "probeFailed" as const } : previous.unavailable;
  const limits = makeUsageLimits({ checkedAt: input.checkedAt, windows: merged.values() });
  const probe = previous && probes.get(previous.windows);
  probes.set(limits.windows, probe === undefined ? (previous ?? null) : probe);
  const trackedCreditUpdate =
    update.credits !== undefined
      ? { checkedAt: input.checkedAt, credits: nextCredits }
      : previous && creditUpdates.get(previous.windows);
  if (trackedCreditUpdate) {
    creditUpdates.set(limits.windows, trackedCreditUpdate);
  }
  return {
    ...limits,
    ...(nextCredits !== undefined ? { credits: nextCredits } : {}),
    ...(previous?.resetCredits !== undefined ? { resetCredits: previous.resetCredits } : {}),
    ...(previous?.zeroSpendCap ? { zeroSpendCap: true } : {}),
    ...(unavailable !== undefined ? { unavailable } : {}),
  };
}

function usageCreditsEquals(
  a: ServerProviderUsageCredits | undefined,
  b: ServerProviderUsageCredits | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.hasCredits === b.hasCredits && a.unlimited === b.unlimited && a.balance === b.balance;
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
  if (
    published.unavailable &&
    (published.unavailable.reason !== "probeFailed" || previous === undefined)
  )
    return probed;
  if (probed?.unavailable?.reason === "probeFailed") return published;
  if (probed && !probed.unavailable && !probed.needsUsageAccess) {
    const creditUpdate = creditUpdates.get(published.windows);
    const fresherCredits =
      creditUpdate && Date.parse(creditUpdate.checkedAt) > Date.parse(probed.checkedAt)
        ? creditUpdate
        : undefined;
    const withCredits = (
      base: ServerProviderUsageLimits,
      credits: ServerProviderUsageCredits | undefined,
    ): ServerProviderUsageLimits => {
      const { credits: _dropped, ...rest } = base;
      return credits !== undefined ? { ...rest, credits } : rest;
    };
    if (Date.parse(published.checkedAt) > Date.parse(probed.checkedAt)) {
      // A tick during a probe only supersedes the windows (and credits) it updated.
      if (
        previous !== undefined &&
        (!previous || previous.unavailable || previous.checkedAt < probed.checkedAt)
      ) {
        const merged = new Map(probed.windows.map((window) => [window.id, window]));
        for (const window of published.windows) {
          if ((updateTimes.get(window) ?? "") > probed.checkedAt) merged.set(window.id, window);
        }
        const windows = sortWindows(merged.values());
        probes.set(windows, probed);
        if (fresherCredits) creditUpdates.set(windows, fresherCredits);
        return withCredits(
          { ...probed, checkedAt: published.checkedAt, windows },
          fresherCredits ? fresherCredits.credits : probed.credits,
        );
      }
      return withCredits(
        {
          ...probed,
          checkedAt: published.checkedAt,
          windows: published.windows,
        },
        fresherCredits ? fresherCredits.credits : published.credits,
      );
    }
    if (fresherCredits) {
      creditUpdates.set(probed.windows, fresherCredits);
      return withCredits(probed, fresherCredits.credits);
    }
  }
  return probed;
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
