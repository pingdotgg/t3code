import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WRAPPED_UNTIL } from "@t3tools/shared/wrappedEveryone";
import * as Atom from "effect/reactivity/Atom";

import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import type { EnvironmentThreadShell } from "./models.ts";

/**
 * Whether Wrapped has something to tell this person. Reads the thread list the client already has,
 * because Wrapped itself loads no history until someone opens it.
 */
/** Whether a thread list holds any of Wrapped's year: a thread from it, or an older settled one. */
export function hasWrappedYear(
  threads: Iterable<{ readonly createdAt: string }>,
  olderSettledCounts: Iterable<number>,
): boolean {
  for (const thread of threads) if (thread.createdAt < WRAPPED_UNTIL) return true;
  for (const count of olderSettledCounts) if (count > 0) return true;
  return false;
}

export function createHasWrappedYearAtom(input: {
  readonly threadShellsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly olderSettledAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<{ readonly counts: ReadonlyMap<unknown, number> } | null>;
}) {
  return Atom.make((get) => {
    // Threads settled a while ago are only counted, not listed. Read lazily, so the first count
    // found ends the reads.
    function* olderSettledCounts() {
      for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
        yield* get(input.olderSettledAtom(environmentId))?.counts.values() ?? [];
      }
    }
    return hasWrappedYear(get(input.threadShellsAtom), olderSettledCounts());
  }).pipe(Atom.withLabel("has-wrapped-year"));
}
