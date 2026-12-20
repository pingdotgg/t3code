import { sortSettledThreads, type SettledThreadTimestampInput } from "./threadSort.ts";

/** Reuses the last sorted settled array when input elements are reference-identical. */
export function createMemoizedSettledThreadSorter<
  T extends SettledThreadTimestampInput & { readonly id: string },
>(): (settled: readonly T[]) => readonly T[] {
  let lastInput: readonly T[] = [];
  let lastOutput: readonly T[] = [];
  return (settled) => {
    if (settled.length === lastInput.length) {
      let same = true;
      for (let index = 0; index < settled.length; index += 1) {
        if (settled[index] !== lastInput[index]) {
          same = false;
          break;
        }
      }
      if (same) return lastOutput;
    }
    lastInput = settled;
    lastOutput = sortSettledThreads(settled);
    return lastOutput;
  };
}
