import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { useMemo } from "react";

/** `atom`'s value, or null without mounting anything while there is no atom to read. */
export function useOptionalAtomValue<A>(atom: Atom.Atom<A> | null): A | null {
  // Atom families return the same atom for the same key, so this rebuilds only on a new target.
  const wrapper = useMemo(
    () => Atom.make((get): A | null => (atom === null ? null : get(atom))),
    [atom],
  );
  return useAtomValue(wrapper);
}
