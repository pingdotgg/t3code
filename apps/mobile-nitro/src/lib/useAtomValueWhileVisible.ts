import { RegistryContext } from "@effect/atom-react";
import type * as Atom from "effect/reactivity/Atom";
import { useCallback, useContext, useRef, useSyncExternalStore } from "react";

const unsubscribed = () => undefined;

/**
 * apps/mobile's useAtomValueWhileVisible: a screen that stays mounted under another holds the
 * value it last showed and stops listening, then reads the latest in the render that shows it
 * again. Whatever acts on a held value has to be off while hidden too.
 */
export function useAtomValueWhileVisible<A>(atom: Atom.Atom<A>, visible: boolean): A {
  const registry = useContext(RegistryContext);
  const held = useRef<{ readonly atom: Atom.Atom<A>; readonly value: A } | null>(null);
  const subscribe = useCallback(
    (onChange: () => void) => (visible ? registry.subscribe(atom, onChange) : unsubscribed),
    [registry, atom, visible],
  );
  return useSyncExternalStore(subscribe, () => {
    if (visible || held.current?.atom !== atom) held.current = { atom, value: registry.get(atom) };
    return held.current.value;
  });
}

/** The same for a store that is not an atom, such as the minute clock. */
export function useSyncExternalStoreWhileVisible<A>(
  subscribe: (onChange: () => void) => () => void,
  getSnapshot: () => A,
  visible: boolean,
): A {
  const held = useRef<{ readonly value: A } | null>(null);
  const subscribeWhileVisible = useCallback(
    (onChange: () => void) => (visible ? subscribe(onChange) : unsubscribed),
    [subscribe, visible],
  );
  return useSyncExternalStore(subscribeWhileVisible, () => {
    if (visible || held.current === null) held.current = { value: getSnapshot() };
    return held.current.value;
  });
}
