import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { POP_DIRECTIONAL_ISOLATE, textDirectionIsolate } from "@t3tools/shared/textDirection";
import { type M, msg, type Msg } from "gt-i18n";

import type { MatrixEnvironment } from "./environmentMatrix.ts";

/** A switch's value on one environment, and why this client can't change it there. */
export interface SwitchTarget<Environment extends MatrixEnvironment> {
  readonly environment: Environment;
  readonly on: boolean;
  /** Why it can't be turned on, or off; null when it can. */
  readonly blocked: {
    readonly on: string | Msg | null;
    readonly off: string | Msg | null;
  };
}

/** One switch for several environments. */
export interface ScopedSwitch<Environment extends MatrixEnvironment> {
  readonly value: boolean;
  readonly mixed: boolean;
  /** Which environments differ, or can't be changed, in one line. */
  readonly note: string | null;
  readonly disabled: boolean;
  /** Where a change to `on` writes. */
  readonly writes: (on: boolean) => ReadonlyArray<Environment>;
  /** Each environment's value, or why it can't change, when `note` doesn't say it all. */
  readonly details: string | null;
}

/**
 * Off while environments differ, so the first tap turns it on everywhere. One that can't be changed
 * from its current value isn't written to, and doesn't count as differing.
 */
export function scopedSwitch<Environment extends MatrixEnvironment>(
  targets: ReadonlyArray<SwitchTarget<Environment>>,
  resolve: M,
): ScopedSwitch<Environment> {
  const reason = ({ on, blocked }: SwitchTarget<Environment>) => (on ? blocked.off : blocked.on);
  const movable = targets.filter((target) => reason(target) === null);
  const stuck = targets.filter((target) => reason(target) !== null);
  const shown = movable.length > 0 ? movable : targets;
  const mixed = mixedSwitchNote(
    movable.map(({ environment: { label }, on }) => ({ label, on })),
    resolve,
  );
  const reasons = new Set(stuck.map((target) => resolve(reason(target)!)));
  const stuckNote =
    stuck.length === 0
      ? null
      : movable.length === 0 && reasons.size === 1
        ? [...reasons][0]!
        : stuck.length === 1
          ? resolve(msg`Can't change ${{ environment: stuck[0]!.environment.label }}`)
          : resolve(msg`Can't change ${{ count: stuck.length }} environments`);
  const note = mixed ?? stuckNote;
  const noteIsReason = reasons.size === 1 && note === [...reasons][0];
  const differ = targets.some(({ on }) => on !== targets[0]!.on);
  return {
    value: mixed === null && shown.length > 0 && shown.every(({ on }) => on),
    mixed: mixed !== null,
    note,
    disabled: movable.length === 0,
    writes: (on) => movable.flatMap((target) => (target.on === on ? [] : [target.environment])),
    details:
      (mixed === null && stuck.length === 0) || (noteIsReason && !differ)
        ? null
        : (mixed === null && !noteIsReason ? stuck : targets)
            .map((target) => {
              const { on, environment } = target;
              const text =
                (noteIsReason ? null : reason(target)) ??
                (on
                  ? msg({ context: "state on one environment" })`On`
                  : msg({ context: "state on one environment" })`Off`);
              return `${environment.label}: ${resolve(text)}`;
            })
            .join("\n"),
  };
}

/** What a mixed switch says: the one that differs, or how many have it on. Null when all agree. */
function mixedSwitchNote(
  targets: ReadonlyArray<{ readonly label: string; readonly on: boolean }>,
  resolve: M,
): string | null {
  const on = targets.filter((target) => target.on);
  const off = targets.filter((target) => !target.on);
  if (on.length === 0 || off.length === 0) return null;
  if (off.length === 1) return resolve(msg`Mixed · off on ${{ environment: off[0]!.label }}`);
  if (on.length === 1) return resolve(msg`Mixed · on for ${{ environment: on[0]!.label }}`);
  return resolve(msg`Mixed · on for ${{ count: on.length }} of ${{ total: targets.length }}`);
}

const isolated = (name: string) => textDirectionIsolate(name) + name + POP_DIRECTIONAL_ISOLATE;

/**
 * Where a settings switch is on and where it is off, for a row whose targets differ. Null when
 * they agree. An environment is named once while its checkouts agree; where they differ, each
 * checkout is named by its folder.
 */
export function mixedSettingNote(
  targets: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId | null;
    readonly label: string;
    readonly on: boolean;
  }>,
  checkouts: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly id: ProjectId;
    readonly workspaceRoot: string;
  }>,
  resolve: M,
): string | null {
  if (targets.every(({ on }) => on === targets[0]!.on)) return null;
  const split = new Set<EnvironmentId>();
  const seen = new Map<EnvironmentId, boolean>();
  for (const { environmentId, on } of targets) {
    if (seen.has(environmentId) && seen.get(environmentId) !== on) split.add(environmentId);
    seen.set(environmentId, on);
  }
  const names = (state: boolean) => {
    const listed = new Set<string>();
    for (const { environmentId, projectId, label, on } of targets) {
      if (on !== state) continue;
      const folder = split.has(environmentId)
        ? checkouts
            .find((entry) => entry.environmentId === environmentId && entry.id === projectId)
            ?.workspaceRoot.split(/[\\/]/)
            .filter(Boolean)
            .slice(-2)
            .join("/")
        : undefined;
      listed.add(folder ? `${isolated(label)} (${isolated(folder)})` : isolated(label));
    }
    return [...listed].join(", ");
  };
  return resolve(msg`On for ${{ on: names(true) }} · Off for ${{ off: names(false) }}`);
}

/**
 * A switch row's text, then on its own line where the switch is on and off while its targets
 * differ.
 */
export function withMixedSwitchNote<Settings>(
  text: string | undefined,
  targets: ReadonlyArray<{
    readonly environment: { readonly environmentId: EnvironmentId; readonly label: string };
    readonly projectId: ProjectId | null;
    readonly settings: Settings;
  }>,
  on: (settings: Settings) => boolean,
  checkouts: Parameters<typeof mixedSettingNote>[1],
  resolve: M,
): string | undefined {
  const note = mixedSettingNote(
    targets.map(({ environment, projectId, settings }) => ({
      environmentId: environment.environmentId,
      projectId,
      label: environment.label,
      on: on(settings),
    })),
    checkouts,
    resolve,
  );
  return note === null ? text : text === undefined ? note : `${text}\n${note}`;
}
