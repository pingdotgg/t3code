import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import type { MatrixEnvironment } from "./environmentMatrix.ts";

/** A setting's value on one environment, and why this client can't change it there. */
export interface ChoiceTarget<Environment extends MatrixEnvironment, Value> {
  readonly environment: Environment;
  readonly value: Value;
  readonly blocked: string | null;
}

/** One value to pick for several environments, by the rules `scopedSwitch` has for a switch. */
export interface ScopedChoice<Environment extends MatrixEnvironment, Value> {
  /** Null while environments differ. */
  readonly value: Value | null;
  /** Where it can't be changed, in one line. */
  readonly note: string | null;
  readonly disabled: boolean;
  readonly writes: (value: Value) => ReadonlyArray<Environment>;
}

export function scopedChoice<Environment extends MatrixEnvironment, Value>(
  targets: ReadonlyArray<ChoiceTarget<Environment, Value>>,
  resolve: MFunctionType,
): ScopedChoice<Environment, Value> {
  const movable = targets.filter(({ blocked }) => blocked === null);
  const stuck = targets.filter(({ blocked }) => blocked !== null);
  const [first, ...others] = movable.length > 0 ? movable : targets;
  const [stuckFirst] = stuck;
  return {
    value:
      first !== undefined && others.every(({ value }) => value === first.value)
        ? first.value
        : null,
    note:
      stuckFirst === undefined
        ? null
        : movable.length === 0 && new Set(stuck.map(({ blocked }) => resolve(blocked!))).size === 1
          ? resolve(stuckFirst.blocked!)
          : stuck.length === 1
            ? resolve(
                msg("Can't change {environment}", { environment: stuckFirst.environment.label }),
              )
            : resolve(msg("Can't change {count} environments", { count: stuck.length })),
    disabled: movable.length === 0,
    writes: (value) =>
      movable.flatMap((target) => (target.value === value ? [] : [target.environment])),
  };
}
