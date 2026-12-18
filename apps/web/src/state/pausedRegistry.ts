import { RegistryContext } from "@effect/atom-react";
import type { Atom, AtomRegistry } from "effect/reactivity";
import { use } from "react";

// Actions can outlive their view. Their waits must keep listening even if
// the chat is paused and then evicted without ever resuming.
const liveRegistries = new WeakMap<AtomRegistry.AtomRegistry, AtomRegistry.AtomRegistry>();

export function useActionRegistry() {
  const registry = use(RegistryContext);
  return liveRegistries.get(registry) ?? registry;
}

// React reads external-store snapshots even on unrelated renders. Hold the
// last snapshot as well as releasing subscriptions while a run is offscreen.
export function pausableRegistry(parent: AtomRegistry.AtomRegistry) {
  const snapshots = new WeakMap<object, unknown>();
  const subscriptions = new Set<(paused: boolean) => void>();
  let paused = false;
  const registry: AtomRegistry.AtomRegistry = Object.create(parent);
  const overrides: Pick<AtomRegistry.AtomRegistry, "get" | "subscribe" | "ensureNode"> = {
    ensureNode: parent.ensureNode.bind(parent),
    get<A>(atom: Atom.Atom<A>) {
      if (paused && snapshots.has(atom)) return snapshots.get(atom) as A;
      const value = parent.get(atom);
      snapshots.set(atom, value);
      return value;
    },
    subscribe(atom, notify, options) {
      let stop = paused ? undefined : parent.subscribe(atom, notify, options);
      const toggle = (pause: boolean) => {
        if (pause) {
          stop?.();
          stop = undefined;
        } else stop = parent.subscribe(atom, notify, { immediate: true });
      };
      subscriptions.add(toggle);
      return () => {
        subscriptions.delete(toggle);
        if (!paused) stop?.();
      };
    },
  };
  Object.assign(registry, overrides);
  liveRegistries.set(registry, liveRegistries.get(parent) ?? parent);
  return {
    registry,
    setPaused(next: boolean) {
      if (next === paused) return;
      paused = next;
      for (const toggle of subscriptions) toggle(next);
    },
  };
}
