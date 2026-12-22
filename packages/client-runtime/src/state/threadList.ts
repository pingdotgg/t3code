import {
  sortActiveThreadsByOrderKey,
  sortPinnedThreadsByOrderKey,
  sortSettledThreads,
  type SettledThreadTimestampInput,
} from "./threadSort.ts";

/** Reuses the last sorted array while the input holds the same objects in order. */
function reuseLastSort<T>(sort: (threads: readonly T[]) => readonly T[]) {
  let last: { input: readonly T[]; output: readonly T[] } | undefined;
  return (threads: readonly T[]): readonly T[] => {
    if (
      last !== undefined &&
      threads.length === last.input.length &&
      threads.every((thread, index) => thread === last!.input[index])
    ) {
      return last.output;
    }
    const output = sort(threads);
    last = { input: threads, output };
    return output;
  };
}

/** Reuses the last sorted settled array when input elements are reference-identical. */
export function createMemoizedSettledThreadSorter<
  T extends SettledThreadTimestampInput & { readonly id: string },
>(): (settled: readonly T[]) => readonly T[] {
  return reuseLastSort<T>((settled) => sortSettledThreads(settled));
}

type SectionThread = Parameters<typeof sortPinnedThreadsByOrderKey>[0][number] &
  Parameters<typeof sortActiveThreadsByOrderKey>[0][number];

/**
 * Section order and the list layout sort the same pinned and active threads on each shell
 * update; sharing these lets the second sort reuse the first while nothing in it changed.
 */
export function createMemoizedSectionThreadSorters<T extends SectionThread>() {
  return {
    pinned: reuseLastSort<T>((threads) => sortPinnedThreadsByOrderKey(threads)),
    active: reuseLastSort<T>((threads) => sortActiveThreadsByOrderKey(threads)),
  };
}
