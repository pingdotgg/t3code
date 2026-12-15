import { RegistryContext } from "@effect/atom-react";
import type { Atom } from "effect/reactivity";
import { useCallback, useContext, useRef, useSyncExternalStore } from "react";

const noopUnsubscribe = () => undefined;

/**
 * Mirrors apps/mobile's `useAtomValueWhileVisible`: holds the last rendered value while the
 * screen is occluded (`visible === false`), unsubscribing from atom updates until visible again.
 * Returning to `visible === true` reads `registry.get(atom)` synchronously during render with zero
 * stale flash.
 */
export function useAtomValueWhileVisible<A>(atom: Atom.Atom<A>, visible: boolean): A {
  const registry = useContext(RegistryContext);
  const held = useRef<{ readonly atom: Atom.Atom<A>; readonly value: A } | null>(null);
  const subscribe = useCallback(
    (onChange: () => void) => (visible ? registry.subscribe(atom, onChange) : noopUnsubscribe),
    [registry, atom, visible],
  );
  return useSyncExternalStore(subscribe, () => {
    if (visible || held.current === null || held.current.atom !== atom) {
      held.current = { atom, value: registry.get(atom) };
    }
    return held.current.value;
  });
}

/**
 * Visibility-gated counterpart to `useSyncExternalStore` for non-atom external stores
 * (minute clock ticks, snooze deadlines, inbox return grace timers).
 */
export function useSyncExternalStoreWhileVisible<A>(
  subscribe: (onStoreChange: () => void) => () => void,
  getSnapshot: () => A,
  visible: boolean,
): A {
  const held = useRef<{ readonly value: A } | null>(null);
  const gatedSubscribe = useCallback(
    (onStoreChange: () => void) => (visible ? subscribe(onStoreChange) : noopUnsubscribe),
    [subscribe, visible],
  );
  return useSyncExternalStore(gatedSubscribe, () => {
    if (visible || held.current === null) {
      held.current = { value: getSnapshot() };
    }
    return held.current.value;
  });
}
