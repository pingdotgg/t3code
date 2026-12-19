import { RegistryContext } from "@effect/atom-react";
import type { Atom, AtomRegistry } from "effect/reactivity";
import { useCallback, useContext, useMemo, useRef, useSyncExternalStore } from "react";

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

// A streaming thread changes its row many times a second; a covered list rebuilds once per batch.
const HIDDEN_UPDATE_INTERVAL_MS = 1_000;

function batchedWhileHiddenStore<A>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<A>,
  visible: boolean,
) {
  if (visible) {
    return {
      subscribe: (onChange: () => void) => registry.subscribe(atom, onChange),
      getSnapshot: () => registry.get(atom),
    };
  }
  let value = registry.get(atom);
  return {
    subscribe: (onChange: () => void) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const schedule = () => {
        timer ??= setTimeout(() => {
          timer = undefined;
          value = registry.get(atom);
          onChange();
        }, HIDDEN_UPDATE_INTERVAL_MS);
      };
      const stop = registry.subscribe(atom, schedule);
      // A change between the render and this subscription has no event of its own.
      if (registry.get(atom) !== value) schedule();
      return () => {
        stop();
        clearTimeout(timer);
      };
    },
    getSnapshot: () => value,
  };
}

/**
 * Like `useAtomValueWhileVisible`, but a hidden screen keeps following the value in batches, so
 * what it shows is already current when it is uncovered.
 */
export function useAtomValueBatchedWhileHidden<A>(atom: Atom.Atom<A>, visible: boolean): A {
  const registry = useContext(RegistryContext);
  const store = useMemo(
    () => batchedWhileHiddenStore(registry, atom, visible),
    [registry, atom, visible],
  );
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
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
