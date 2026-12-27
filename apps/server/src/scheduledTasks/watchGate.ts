// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import type { WatchGate, WatchGateState } from "@t3tools/contracts/scheduledTask";
import { isPublicFaviconHost } from "@t3tools/shared/hostClassification";

export type WatchGateObservation = { ok: true; value: string } | { ok: false; error: string };

export function parseGateTarget(gate: WatchGate) {
  const target = gate.target;
  switch (gate.kind) {
    case "pr-checks": {
      const match = /^([\w.-]+(?:\/[\w.-]+)+)#([1-9]\d*)$/.exec(target);
      return match && Number.isSafeInteger(Number(match[2]))
        ? { kind: gate.kind, repository: match[1]!, number: Number(match[2]) }
        : null;
    }
    case "branch-head": {
      const match = /^(?:([\w][\w.-]*):)?([\w][\w./-]*)$/.exec(target);
      if (
        !match ||
        target.includes("..") ||
        target.includes("//") ||
        /[./]$|\.lock(?:\/|$)|\/\./.test(target)
      )
        return null;
      return { kind: gate.kind, remote: match[1], branch: match[2]! };
    }
    case "url": {
      const url = URL.parse(target);
      return url?.protocol === "https:" &&
        !url.username &&
        !url.password &&
        isPublicFaviconHost(url.hostname)
        ? { kind: gate.kind, url }
        : null;
    }
  }
}

export function decideWatchGate(
  previous: WatchGateState | undefined,
  observation: WatchGateObservation,
  checkedAt: string,
  day: string,
  dailyWakeCap: number,
): WatchGateState {
  const baseline = previous?.baseline ?? null;
  const wakesOnDay = previous?.wakeDay === day ? previous.wakesOnDay : 0;
  const base = {
    baseline,
    checkedAt,
    wakeDay: day,
    wakesOnDay,
    consecutiveErrors: 0,
    lastError: null,
  };
  if (!observation.ok)
    return {
      ...base,
      result: "error",
      observed: null,
      consecutiveErrors: (previous?.consecutiveErrors ?? 0) + 1,
      lastError: observation.error.slice(0, 500),
    };
  const observed = observation.value;
  if (baseline === null) return { ...base, observed, baseline: observed, result: "baseline" };
  if (baseline === observed) return { ...base, observed, result: "unchanged" };
  // Keep a suppressed change pending so tomorrow's first probe can wake the task.
  if (wakesOnDay >= dailyWakeCap) return { ...base, observed, result: "capped" };
  return { ...base, observed, baseline: observed, result: "changed", wakesOnDay: wakesOnDay + 1 };
}
