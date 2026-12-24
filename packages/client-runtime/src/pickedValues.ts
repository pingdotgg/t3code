/**
 * What was just picked in some settings of a record, such as an environment's speech engine. It
 * shows from the tap until the record is read again after the save, so no row greys out or jumps
 * back meanwhile. Saves can overlap, so each pick settles on its own.
 */
export interface PickedValues<Settings extends object> {
  readonly id: number;
  readonly values: Partial<Settings>;
  /** The record as it was when the save ended; undefined while it runs. */
  readonly savedOver?: Settings | null;
}

/** A save ended: a failed one drops what it picked, else that stays until the next read. */
export const settlePick = <Settings extends object>(
  picks: ReadonlyArray<PickedValues<Settings>>,
  id: number,
  saved: boolean,
  record: Settings | null,
): ReadonlyArray<PickedValues<Settings>> =>
  saved
    ? picks.map((pick) => (pick.id === id ? { ...pick, savedOver: record } : pick))
    : picks.filter((pick) => pick.id !== id);

/** The record with what was picked, and the picks left now that the record may be read again. */
export function resolvePicked<Settings extends object>(
  picks: ReadonlyArray<PickedValues<Settings>>,
  record: Settings | null,
): { readonly left: ReadonlyArray<PickedValues<Settings>>; readonly shown: Settings | null } {
  const left = picks.filter((pick) => pick.savedOver === undefined || pick.savedOver === record);
  const values: Partial<Settings> = Object.assign({}, ...left.map((pick) => pick.values));
  return { left, shown: record === null || left.length === 0 ? record : { ...record, ...values } };
}
