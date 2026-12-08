import type {
  ProviderUsageLimitsUpdate,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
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

export function applyUsageLimitsUpdate(input: {
  readonly previous: ServerProviderUsageLimits | undefined;
  readonly update: ProviderUsageLimitsUpdate;
  readonly checkedAt: string;
}): ServerProviderUsageLimits | undefined {
  const { previous, update } = input;
  if (update.windows.length === 0 || previous?.unavailable?.reason === "unsupported") {
    return previous;
  }
  const previousById = new Map(previous?.windows.map((window) => [window.id, window] as const));
  const merged = new Map(
    previous?.windows.map(
      (window) =>
        [
          window.id,
          window.checkedAt === undefined ? { ...window, checkedAt: previous.checkedAt } : window,
        ] as const,
    ),
  );
  const checkedMs = Date.parse(input.checkedAt);
  // Codex repeats unchanged limits on token ticks; avoid allocating snapshots for no-ops.
  let changed = false;
  for (const window of update.windows) {
    const existing = previousById.get(window.id);
    const { checkedAt: _windowCheckedAt, ...windowRest } = window;
    const inheritedResetMs =
      existing?.resetsAt === undefined ? Number.NaN : Date.parse(existing.resetsAt);
    const keepExistingReset =
      window.resetsAt === undefined &&
      existing?.resetsAt !== undefined &&
      (!Number.isFinite(checkedMs) ||
        !Number.isFinite(inheritedResetMs) ||
        inheritedResetMs > checkedMs);
    const next: ServerProviderUsageWindow = {
      ...windowRest,
      usedPercent: clampPercent(window.usedPercent),
      ...(keepExistingReset ? { resetsAt: existing.resetsAt } : {}),
      ...(window.windowDurationMins === undefined && existing?.windowDurationMins !== undefined
        ? { windowDurationMins: existing.windowDurationMins }
        : {}),
    };
    if (
      existing === undefined ||
      !usageWindowEquals(existing, next) ||
      (existing.checkedAt !== undefined && existing.checkedAt !== input.checkedAt)
    ) {
      changed = true;
    }
    merged.set(window.id, next);
  }
  if (!changed && previous !== undefined) {
    return previous;
  }
  const unavailable =
    previous === undefined ? { reason: "probeFailed" as const } : previous.unavailable;
  return {
    ...makeUsageLimits({ checkedAt: input.checkedAt, windows: merged.values() }),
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

function withWindowCheckedAt(
  window: ServerProviderUsageWindow,
  checkedAt: string,
  snapshotCheckedAt: string,
): ServerProviderUsageWindow {
  if (checkedAt === snapshotCheckedAt) {
    if (window.checkedAt === undefined) return window;
    const { checkedAt: _checkedAt, ...rest } = window;
    return rest;
  }
  return window.checkedAt === checkedAt ? window : { ...window, checkedAt };
}

export function resolveUsageLimitsAfterProbe(input: {
  readonly published: ServerProviderUsageLimits | undefined;
  readonly probed: ServerProviderUsageLimits | undefined;
}): ServerProviderUsageLimits | undefined {
  const { published, probed } = input;
  if (probed?.unavailable?.reason === "probeFailed" && published && !published.unavailable) {
    return published;
  }
  if (
    published &&
    probed &&
    !published.unavailable &&
    !probed.unavailable &&
    !probed.needsUsageAccess &&
    Date.parse(published.checkedAt) > Date.parse(probed.checkedAt)
  ) {
    // Reconcile overlapping windows by per-window timestamp so a partial update to one window
    // cannot keep a carried-forward older reading over a newer probe reading for another window.
    const merged = new Map<string, ServerProviderUsageWindow>();
    const probedById = new Map(probed.windows.map((window) => [window.id, window] as const));
    for (const pubWindow of published.windows) {
      const pubCheckedAt = pubWindow.checkedAt ?? published.checkedAt;
      const probedWindow = probedById.get(pubWindow.id);
      if (probedWindow === undefined) {
        merged.set(pubWindow.id, withWindowCheckedAt(pubWindow, pubCheckedAt, published.checkedAt));
        continue;
      }
      const probedCheckedAt = probedWindow.checkedAt ?? probed.checkedAt;
      const pubMs = Date.parse(pubCheckedAt);
      const probedMs = Date.parse(probedCheckedAt);
      if (Number.isFinite(probedMs) && (!Number.isFinite(pubMs) || probedMs > pubMs)) {
        merged.set(
          probedWindow.id,
          withWindowCheckedAt(probedWindow, probedCheckedAt, published.checkedAt),
        );
      } else {
        merged.set(pubWindow.id, withWindowCheckedAt(pubWindow, pubCheckedAt, published.checkedAt));
      }
    }
    return {
      ...probed,
      checkedAt: published.checkedAt,
      windows: sortWindows(merged.values()),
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
