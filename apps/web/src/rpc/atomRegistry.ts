import { RegistryContext } from "@effect/atom-react";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import { createElement } from "react";

export const appAtomRegistry = AtomRegistry.make();

export function AppAtomRegistryProvider({ children }: React.PropsWithChildren) {
  return createElement(RegistryContext.Provider, { value: appAtomRegistry }, children);
}

/** Reads an atom's current value only if its node is already mounted in the registry. */
export function peekMountedAtom<A>(atom: Atom.Atom<A>): Option.Option<A> {
  const key = Atom.isSerializable(atom) ? atom[Atom.SerializableTypeId].key : atom;
  const node = appAtomRegistry.getNodes().get(key);
  return node ? (node.valueOption() as Option.Option<A>) : Option.none();
}

/**
 * Calls `listener` with each value after the current one. A bare `subscribe` never computes a
 * derived atom nobody has read, so it never learns its parents and never fires.
 */
export function subscribeAtomChanges<A>(
  atom: Atom.Atom<A>,
  listener: (value: A) => void,
): () => void {
  let current = true;
  return appAtomRegistry.subscribe(
    atom,
    (value) => {
      if (current) {
        current = false;
        return;
      }
      listener(value);
    },
    { immediate: true },
  );
}
