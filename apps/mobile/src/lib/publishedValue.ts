import { useLayoutEffect, useRef, useSyncExternalStore } from "react";

/**
 * A value one component hands to readers anywhere below it. A context value that changes makes
 * React search the provider's whole subtree for readers; a store keeps the context constant.
 */
export interface PublishedValue<T> {
  readonly get: () => T;
  readonly subscribe: (listener: () => void) => () => void;
  /** Called while rendering, before readers render; see `PublishValue`. */
  readonly set: (value: T) => void;
  /** The publisher calls this from a layout effect on each commit, after its readers' layout effects. */
  readonly notify: () => void;
}

export function createPublishedValue<T>(initial: T): PublishedValue<T> {
  let current = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set: (value) => {
      current = value;
    },
    notify: () => {
      for (const listener of listeners) listener();
    },
  };
}

/**
 * Rendered as the publisher's first child, ahead of the readers below it, so each reader rendering
 * in this pass reads the new value. A component, not a call in the publisher's render, because the
 * React Compiler rejects handing render-time calls a value whose callbacks read refs.
 */
export function PublishValue<T>(props: {
  readonly published: PublishedValue<T>;
  readonly value: T;
}): null {
  props.published.set(props.value);
  return null;
}

export function usePublishedValue<T>(published: PublishedValue<T>): T {
  // React records a rendered snapshot only in a passive effect, after the publisher notifies, so
  // it would render a reader again that already rendered the value; skip those readers here.
  const rendered = useRef<{ readonly value: T } | null>(null);
  const subscribe = (listener: () => void) =>
    published.subscribe(() => {
      if (rendered.current?.value !== published.get()) listener();
    });
  const value = useSyncExternalStore(subscribe, published.get);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records the value this reader committed before its publisher's layout effect notifies readers
  useLayoutEffect(() => {
    rendered.current = { value };
  });
  return value;
}
