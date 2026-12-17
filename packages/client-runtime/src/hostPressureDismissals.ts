import {
  type EnvironmentId,
  type HostPressure,
  HostPressureKind,
  hostPressureWarningKinds,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

export function macOSMemoryMessage(
  memory: NonNullable<HostPressure["macOSMemory"]>,
  formatBytes: (bytes: number) => string,
) {
  return memory.agentBytes === null
    ? msg("macOS can include local agents and their tools in T3 Code’s memory total.")
    : msg`Local agents and their tools use about ${{ usage: formatBytes(memory.agentBytes) }}. macOS can include this in T3 Code’s memory total.`;
}

/** One machine's warning of one kind, hidden on this device. */
export const HostPressureDismissal = Schema.Struct({
  environmentId: Schema.String,
  kind: HostPressureKind,
  /** The episode's start time; null from a server that does not send it. */
  since: Schema.NullOr(Schema.Number),
  /** When it may show again, in epoch ms; null hides it until the episode ends. */
  until: Schema.NullOr(Schema.Number),
});
export type HostPressureDismissal = typeof HostPressureDismissal.Type;

export const HostPressureDismissals = Schema.Array(HostPressureDismissal);
export type HostPressureDismissals = typeof HostPressureDismissals.Type;

export type HostPressureHide = "untilClear" | "hour" | "tomorrow";

export interface HostPressureTarget {
  readonly environmentId: EnvironmentId;
  readonly pressure: HostPressure;
}

const HOUR_MS = 60 * 60 * 1000;

const episodeOf = (pressure: HostPressure, kind: HostPressureKind) =>
  kind === "memory" && pressure.macOSMemory
    ? pressure.macOSMemory.since
    : (pressure.severeSince?.[kind] ?? null);

/**
 * Warning kinds not hidden. A timed hide lasts until its time; "until it clears" covers one
 * episode, so the problem returning, or a gap nobody watched, shows it again.
 */
export function shownHostPressureKinds(
  dismissals: HostPressureDismissals,
  target: HostPressureTarget,
  now: number,
): ReadonlyArray<HostPressureKind> {
  return hostPressureWarningKinds(target.pressure).filter(
    (kind) =>
      !dismissals.some(
        (dismissal) =>
          dismissal.environmentId === target.environmentId &&
          dismissal.kind === kind &&
          (dismissal.until === null
            ? dismissal.since === episodeOf(target.pressure, kind)
            : now < dismissal.until),
      ),
  );
}

/** Without episode times the end of a problem is unknowable, so only timed hides are offered. */
export function canHideHostPressureUntilClear(targets: ReadonlyArray<HostPressureTarget>): boolean {
  return targets.every((target) => target.pressure.severeSince !== undefined);
}

/* oxlint-disable effecttsgo/global-date -- the device's local calendar, outside any Effect. */
/** 9:00 the next local day, the default "Tomorrow" snooze. */
function tomorrowMorning(now: number): number {
  const date = new Date(now);
  // One constructor call: setDate, then setHours, can carry a DST gap into the day after.
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1, 9).getTime();
}
/* oxlint-enable effecttsgo/global-date */

/** A target with the kinds its notice displayed. */
export interface ShownHostPressure extends HostPressureTarget {
  readonly kinds: ReadonlyArray<HostPressureKind>;
}

/**
 * Hides the kinds the notice displayed, dropping hides that have expired. Not recomputed here:
 * a hide expiring between render and press would hide a kind the user never saw.
 */
export function hideHostPressure(
  dismissals: HostPressureDismissals,
  targets: ReadonlyArray<ShownHostPressure>,
  hide: HostPressureHide,
  now: number,
): HostPressureDismissals {
  const added = targets.flatMap((target) =>
    target.kinds.map((kind): HostPressureDismissal => {
      const since = episodeOf(target.pressure, kind);
      return {
        environmentId: target.environmentId,
        kind,
        since,
        until:
          hide === "tomorrow"
            ? tomorrowMorning(now)
            : hide === "hour" || since === null
              ? now + HOUR_MS
              : null,
      };
    }),
  );
  const replaced = (dismissal: HostPressureDismissal) =>
    added.some(
      (next) => next.environmentId === dismissal.environmentId && next.kind === dismissal.kind,
    );
  return [
    ...dismissals.filter(
      (dismissal) => !replaced(dismissal) && (dismissal.until === null || now < dismissal.until),
    ),
    ...added,
  ];
}
