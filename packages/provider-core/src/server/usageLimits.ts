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
  readonly usageBlocked?: boolean | undefined;
}): ServerProviderUsageLimits {
  return {
    checkedAt: input.checkedAt,
    windows: sortWindows(input.windows),
    ...(input.usageBlocked ? { usageBlocked: true } : {}),
  };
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
const usageBlockedUpdateTimes = new WeakMap<ServerProviderUsageLimits["windows"], string>();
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
  const blockedAt = usageBlockedUpdateTimes.get(limits.windows);
  const probeLimits =
    probe && blockedAt && blockedAt > probe.checkedAt && !limits.usageBlocked && probe.usageBlocked
      ? (({ usageBlocked: _cleared, ...rest }) => rest)(probe)
      : probe;
  const reports: UsageReport[] = probeLimits ? [{ ...provider, usageLimits: probeLimits }] : [];
  for (const [checkedAt, windows] of Map.groupBy(
    planUsageWindows(provider.driver, limits.windows),
    (w) => updateTimes.get(w),
  )) {
    if (checkedAt && (!probe || checkedAt > probe.checkedAt))
      reports.push({
        ...provider,
        partial: true,
        usageLimits: {
          checkedAt,
          windows,
          ...(blockedAt === checkedAt && limits.usageBlocked ? { usageBlocked: true } : {}),
        },
      });
  }
  if (
    blockedAt &&
    (!probe || blockedAt > probe.checkedAt) &&
    !reports.some((report) => report.usageLimits?.checkedAt === blockedAt)
  ) {
    reports.push({
      ...provider,
      partial: true,
      usageLimits: {
        checkedAt: blockedAt,
        windows: [],
        ...(limits.usageBlocked ? { usageBlocked: true } : {}),
      },
    });
  }
  return reports;
}

export function applyUsageLimitsUpdate(input: {
  readonly previous: ServerProviderUsageLimits | undefined;
  readonly update: ProviderUsageLimitsUpdate;
  readonly checkedAt: string;
}): ServerProviderUsageLimits | undefined {
  const { previous, update } = input;
  if (previous?.unavailable?.reason === "unsupported") {
    return previous;
  }
  const previousBlocked = previous?.usageBlocked === true;
  const nextUsageBlocked =
    update.usageBlocked === undefined ? previousBlocked : update.usageBlocked === true;
  const usageBlockedChanged =
    update.usageBlocked !== undefined && nextUsageBlocked !== previousBlocked;
  if (update.windows.length === 0 && !usageBlockedChanged) {
    return previous;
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
  if (!changed && !usageBlockedChanged && previous !== undefined) {
    return previous;
  }
  const unavailable =
    previous === undefined ? { reason: "probeFailed" as const } : previous.unavailable;
  const limits = makeUsageLimits({
    checkedAt: input.checkedAt,
    windows: merged.values(),
    usageBlocked: nextUsageBlocked,
  });
  const probe = previous && probes.get(previous.windows);
  probes.set(limits.windows, probe === undefined ? (previous ?? null) : probe);
  const previousBlockedTime = previous ? usageBlockedUpdateTimes.get(previous.windows) : undefined;
  if (usageBlockedChanged) {
    usageBlockedUpdateTimes.set(limits.windows, input.checkedAt);
  } else if (previousBlockedTime !== undefined) {
    usageBlockedUpdateTimes.set(limits.windows, previousBlockedTime);
  }
  return {
    ...limits,
    ...(previous?.resetCredits !== undefined ? { resetCredits: previous.resetCredits } : {}),
    ...(previous?.zeroSpendCap ? { zeroSpendCap: true } : {}),
    ...(previous?.ordinaryUsageDenied !== undefined
      ? { ordinaryUsageDenied: previous.ordinaryUsageDenied }
      : {}),
    ...(unavailable !== undefined ? { unavailable } : {}),
  };
}

function usageWindowEquals(a: ServerProviderUsageWindow, b: ServerProviderUsageWindow): boolean {
  return (
    a.id === b.id &&
    a.kind === b.kind &&
    a.label === b.label &&
    a.usedPercent === b.usedPercent &&
    a.overageAllowed === b.overageAllowed &&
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
  const { published, probed } = input;
  // Callers pass the same account only, and a read that cannot tell does not restore usage.
  // Applied before resolving so the cached probe that usageReports returns keeps it too.
  const carriesDenial =
    probed &&
    !probed.unavailable &&
    probed.ordinaryUsageDenied === undefined &&
    published?.ordinaryUsageDenied === true;
  return resolveProbe(
    carriesDenial ? { ...input, probed: { ...probed, ordinaryUsageDenied: true } } : input,
  );
}

function resolveProbe(input: {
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
  if (
    probed &&
    !probed.unavailable &&
    !probed.needsUsageAccess &&
    Date.parse(published.checkedAt) > Date.parse(probed.checkedAt)
  ) {
    // A tick during a probe only supersedes the windows it updated.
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
      const publishedBlockedAt = usageBlockedUpdateTimes.get(published.windows);
      const usePublishedBlocked =
        publishedBlockedAt !== undefined && publishedBlockedAt > probed.checkedAt;
      if (usePublishedBlocked) usageBlockedUpdateTimes.set(windows, publishedBlockedAt);
      const usageBlocked = usePublishedBlocked ? published.usageBlocked : probed.usageBlocked;
      const { usageBlocked: _probedBlocked, ...probedBase } = probed;
      return {
        ...probedBase,
        checkedAt: published.checkedAt,
        windows,
        ...(usageBlocked ? { usageBlocked: true } : {}),
      };
    }
    const {
      usageBlocked: _probedBlocked,
      ordinaryUsageDenied: _probedDenied,
      ...probedBase
    } = probed;
    const ordinaryUsageDenied = published.ordinaryUsageDenied ?? probed.ordinaryUsageDenied;
    return {
      ...probedBase,
      checkedAt: published.checkedAt,
      windows: published.windows,
      ...(published.usageBlocked ? { usageBlocked: true } : {}),
      ...(ordinaryUsageDenied !== undefined ? { ordinaryUsageDenied } : {}),
    };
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
