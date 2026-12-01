import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

export interface HoldingRegistry {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly setHolding: (holding: boolean) => void;
}

/**
 * The app registry as a hidden pane sees it. Reads and writes go straight through, and atoms keep
 * their subscribers, so streams and polls carry on; only change notices wait while holding. On
 * release each waiting subscriber hears once, with the value current then.
 */
export function makeHoldingRegistry(target: AtomRegistry.AtomRegistry): HoldingRegistry {
  let holding = false;
  const waiting = new Set<() => void>();
  const subscribe: AtomRegistry.AtomRegistry["subscribe"] = (atom, f, options) => {
    const deliverLatest = () => f(target.get(atom));
    if (options?.immediate) f(target.get(atom));
    const unsubscribe = target.subscribe(atom, (value) => {
      if (holding) waiting.add(deliverLatest);
      else f(value);
    });
    return () => {
      waiting.delete(deliverLatest);
      unsubscribe();
    };
  };
  // The registry keeps private fields, so its methods must run against the real instance.
  const bound = new Map<PropertyKey, unknown>();
  const registry = new Proxy(target, {
    get(registryTarget, key) {
      if (key === "subscribe") return subscribe;
      const value: unknown = Reflect.get(registryTarget, key, registryTarget);
      if (typeof value !== "function") return value;
      let method = bound.get(key);
      if (method === undefined) {
        method = value.bind(registryTarget);
        bound.set(key, method);
      }
      return method;
    },
  });
  return {
    registry,
    setHolding: (next) => {
      holding = next;
      if (next) return;
      const release = [...waiting];
      waiting.clear();
      for (const deliver of release) deliver();
    },
  };
}
