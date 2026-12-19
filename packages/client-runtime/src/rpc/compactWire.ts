import * as Effect from "effect/Effect";

// The Labs "Compact sync" switch. Each wire opt-in it covers reads this when a socket opens or a
// subscription starts, so a change applies from the next connection.
let enabled = false;
let savedRead: Promise<void> | undefined;

export const setCompactWireEnabled = (value: boolean): void => {
  enabled = value;
};

export const compactWireEnabled = (): boolean => enabled;

/**
 * Apps start connecting before their preferences are read. Sessions wait for `applied`, the app's
 * read and its `setCompactWireEnabled` call, before they open a socket, so the first one already
 * sees the saved switch. A read that fails leaves the switch off.
 */
export const waitForSavedCompactWire = (applied: Promise<unknown>): void => {
  const settled: Promise<void> = applied
    .then(
      () => undefined,
      () => undefined,
    )
    .then(() => {
      if (savedRead === settled) savedRead = undefined;
    });
  savedRead = settled;
};

export const savedCompactWireApplied: Effect.Effect<void> = Effect.suspend(() => {
  const pending = savedRead;
  return pending === undefined ? Effect.void : Effect.promise(() => pending);
});
