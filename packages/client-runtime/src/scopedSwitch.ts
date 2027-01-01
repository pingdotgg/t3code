import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { POP_DIRECTIONAL_ISOLATE, textDirectionIsolate } from "@t3tools/shared/textDirection";
import { type M, msg, type Msg } from "gt-i18n";

type SwitchEnvironment = { readonly label: string };

/** A switch's value on one environment, and why this client can't change it there. */
export interface SwitchTarget<Environment extends SwitchEnvironment> {
  readonly environment: Environment;
  readonly on: boolean;
  /** Why it can't be turned on, or off; null when it can. */
  readonly blocked: {
    readonly on: string | Msg | null;
    readonly off: string | Msg | null;
  };
}

/** One switch for several environments. */
export interface ScopedSwitch<Environment extends SwitchEnvironment = SwitchEnvironment> {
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
export function scopedSwitch<Environment extends SwitchEnvironment>(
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

/** One switch for a setting that is saved to every target, or with `blocked` to none. */
export const settingSwitch = <Settings>(
  targets: ReadonlyArray<{
    readonly environment: SwitchEnvironment;
    readonly settings: Settings;
  }>,
  on: (settings: Settings) => boolean,
  blocked: string | undefined,
  resolve: M,
): ScopedSwitch =>
  scopedSwitch(
    targets.map(({ environment, settings }) => ({
      environment,
      on: on(settings),
      blocked: { on: blocked ?? null, off: blocked ?? null },
    })),
    resolve,
  );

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
 * Which environments a settings row's mixed switch is on and off for. Null when all agree. An
 * environment is listed once while its checkouts agree; where they differ, each is named by its
 * folder.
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
  const names = (state: boolean) =>
    targets
      .filter(({ on }) => on === state)
      .flatMap((target) => {
        const { environmentId, projectId, label } = target;
        const siblings = targets.filter((entry) => entry.environmentId === environmentId);
        if (siblings.every(({ on }) => on === state))
          return siblings[0] === target ? [isolated(label)] : [];
        const folder = checkouts
          .find((entry) => entry.environmentId === environmentId && entry.id === projectId)
          ?.workspaceRoot.split(/[\\/]/)
          .filter(Boolean)
          .slice(-2)
          .join("/");
        return [folder ? `${isolated(label)} (${isolated(folder)})` : isolated(label)];
      })
      .join(", ");
  const on = resolve(msg({ context: "state on one environment" })`On`);
  const off = resolve(msg({ context: "state on one environment" })`Off`);
  return `${on}: ${names(true)} · ${off}: ${names(false)}`;
}
