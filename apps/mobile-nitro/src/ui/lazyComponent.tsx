import { type ComponentType, useSyncExternalStore } from "react";

type LoadState<Props> =
  | { readonly status: "pending" }
  | { readonly status: "loaded"; readonly Component: ComponentType<Props> }
  | { readonly status: "failed"; readonly error: unknown };

const preloads: Array<() => Promise<void>> = [];

/**
 * A component whose module evaluates when it first renders instead of at launch. Release bundles
 * turn `import()` into a chunk required a microtask later, so once loaded (or preloaded) it renders
 * in the same pass as an eager one. `preload: false` leaves it out of `preloadLazyComponents`.
 */
export function lazyComponent<Props extends object>(
  load: () => Promise<ComponentType<Props>>,
  options?: { readonly preload?: boolean },
): ComponentType<Props> {
  let state: LoadState<Props> = { status: "pending" };
  let pending: Promise<void> | undefined;
  const listeners = new Set<() => void>();
  const preload = () =>
    (pending ??= load()
      .then(
        (Component) => {
          state = { status: "loaded", Component };
        },
        (error: unknown) => {
          state = { status: "failed", error };
        },
      )
      .then(() => {
        for (const listener of listeners) listener();
      }));
  if (options?.preload !== false) preloads.push(preload);
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    void preload();
    return () => {
      listeners.delete(listener);
    };
  };
  const read = () => state;

  function LazyComponent(props: Props) {
    const current = useSyncExternalStore(subscribe, read);
    if (current.status === "failed") throw current.error;
    if (current.status === "pending") return null;
    return <current.Component {...props} />;
  }
  return LazyComponent;
}

/** Loads every lazy component, one per task so input and frames keep running in between. */
export function preloadLazyComponents(): () => void {
  let index = 0;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const next = () => {
    const preload = preloads[index++];
    if (stopped || preload === undefined) return;
    void preload().then(() => {
      if (!stopped) timer = setTimeout(next, 0);
    });
  };
  timer = setTimeout(next, 0);
  return () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
  };
}
