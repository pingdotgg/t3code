// oxlint-disable effecttsgo/global-timers -- A host turn reports the error, as for an event handler.
/** Runs one of several independent handlers. An error is reported in its own turn, as for an event. */
export function runIsolated(run: () => void): void {
  try {
    run();
  } catch (error) {
    setTimeout(() => {
      throw error;
    }, 0);
  }
}

/** Runs all of them, also when one throws. */
export function runEach<A>(values: Iterable<A>, run: (value: A) => void): void {
  for (const value of values) runIsolated(() => run(value));
}
