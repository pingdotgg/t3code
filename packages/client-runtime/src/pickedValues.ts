/**
 * What was just picked in some settings of a record, such as an environment's speech engine. It
 * shows from the tap until the record is read again after the save, so no row greys out or jumps
 * back meanwhile.
 */
export interface PickedValues<Settings extends object> {
  readonly values: Partial<Settings>;
  /** The latest pick, so an earlier save that ends can't settle it. */
  readonly id: number;
  /** The record as it was when the save ended; undefined while it runs. */
  readonly savedOver?: Settings | null;
}

export const pickValues = <Settings extends object>(
  current: PickedValues<Settings> | null,
  values: Partial<Settings>,
  id: number,
): PickedValues<Settings> => ({ values: { ...current?.values, ...values }, id });

/** A save ended: a failed one drops what was picked, else it stays until the next read. */
export const settlePick = <Settings extends object>(
  current: PickedValues<Settings> | null,
  id: number,
  saved: boolean,
  record: Settings | null,
): PickedValues<Settings> | null =>
  current?.id !== id ? current : saved ? { ...current, savedOver: record } : null;

/** The record with what was picked, and whether that is over because the record was read again. */
export function resolvePicked<Settings extends object>(
  current: PickedValues<Settings> | null,
  record: Settings | null,
): { readonly over: boolean; readonly shown: Settings | null } {
  const over = current?.savedOver !== undefined && current.savedOver !== record;
  return {
    over,
    shown: record === null || current === null || over ? record : { ...record, ...current.values },
  };
}
