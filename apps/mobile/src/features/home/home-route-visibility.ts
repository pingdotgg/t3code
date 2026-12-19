import { RegistryContext } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { useContext, useMemo, useRef, useSyncExternalStore } from "react";
import type { Atom, AtomRegistry } from "effect/reactivity";

import {
  NativePrimaryColumnContext,
  NativeWorkspaceTabActivityContext,
} from "../../native/v5-workspace-context";

/**
 * Home stays mounted under a pushed Thread, and native-stack never freezes the
 * route directly below the focused one on Fabric, so Home has to stop its own
 * work. The Home screen's static `listeners` (Stack.tsx) drive this store.
 */
let homeVisible: boolean | null = null;
const visibilityListeners = new Set<() => void>();

function setHomeVisible(next: boolean) {
  if (next === homeVisible) return;
  homeVisible = next;
  for (const listener of visibilityListeners) listener();
}

function subscribeHomeVisibility(onChange: () => void) {
  visibilityListeners.add(onChange);
  return () => {
    visibilityListeners.delete(onChange);
    // The value describes one Home instance. A later Home can mount under a
    // Thread with no event of its own (Android activity replacement, a cold
    // deep link), so it must fall back to `isFocused()` instead of this one.
    if (visibilityListeners.size === 0) homeVisible = null;
  };
}

let onHomeCovered: (() => void) | null = null;

/** Runs `action` once the page opening over Home covers it; Home starting to reappear first drops it. */
export function runWhenHomeCovered(action: () => void): void {
  onHomeCovered = action;
}

export function recordHomeTransitionStart(closing: boolean): void {
  if (closing) return;
  onHomeCovered = null;
  setHomeVisible(true);
}

/**
 * Each iOS tab slot shows its own copy of the Home route, and the slot a tab switch leaves
 * disappears last. So a disappear hides Home only when another route has the focus.
 */
export function recordHomeTransitionEnd(closing: boolean, homeFocused: boolean): void {
  if (!closing || homeFocused) return;
  setHomeVisible(false);
  const action = onHomeCovered;
  onHomeCovered = null;
  action?.();
}

/** Popping a sheet or a deep-linked route above Home has no appear event. */
export function recordHomeFocus(): void {
  setHomeVisible(true);
}

export function useHomeRouteVisible(): boolean {
  const navigation = useNavigation();
  const primaryColumn = useContext(NativePrimaryColumnContext);
  const tabActive = useContext(NativeWorkspaceTabActivityContext)?.active ?? true;
  const visible = useSyncExternalStore(subscribeHomeVisibility, () => homeVisible);
  // Every tab slot's primary column reports to the one Home route, so a tab
  // switch can end on the leaving slot's disappear. Trust this column instead.
  if (primaryColumn) return primaryColumn.presented;
  // The store is true for the Home route of every tab; this list shows in one of them.
  if (!tabActive) return false;
  // Before Home's first navigation event: a cold deep link mounts Home under
  // its Thread without ever showing it.
  return visible ?? navigation.isFocused();
}

export function useAtomValueWhileVisible<A>(atom: Atom.Atom<A>, visible: boolean): A {
  const registry = useContext(RegistryContext);
  const held = useRef<{ readonly value: A } | null>(null);
  const subscribe = (onChange: () => void) =>
    visible ? registry.subscribe(atom, onChange) : () => undefined;
  return useSyncExternalStore(subscribe, () => {
    if (visible || held.current === null) held.current = { value: registry.get(atom) };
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
