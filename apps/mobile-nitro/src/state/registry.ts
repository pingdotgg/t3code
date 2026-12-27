import type * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

export const appAtomRegistry = AtomRegistry.make();

/** Resolves once `atom` holds a value, or with null when none arrives in time. */
export function waitForValue<A>(atom: Atom.Atom<A | null>, timeoutMs = 15_000): Promise<A | null> {
  const current = appAtomRegistry.get(atom);
  if (current !== null) return Promise.resolve(current);
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      unsubscribe();
      resolve(null);
    }, timeoutMs);
    const unsubscribe = appAtomRegistry.subscribe(atom, (value) => {
      if (value === null) return;
      clearTimeout(timeout);
      unsubscribe();
      resolve(value);
    });
  });
}
