/** Builds a value on first call and returns the same value after, so module load stays cheap. */
export const lazy = <A extends {}>(make: () => A): (() => A) => {
  let value: A | undefined;
  return () => (value ??= make());
};
