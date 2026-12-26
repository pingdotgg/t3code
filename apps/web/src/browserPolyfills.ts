// Safari before 17.4 lacks these, and the build target only lowers syntax. Workers have their own
// globals, so one that needs these imports this file too.
Promise.withResolvers ??= function withResolvers<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
};

Map.groupBy ??= function groupBy<K, T>(items: Iterable<T>, keyOf: (item: T, index: number) => K) {
  const groups = new Map<K, T[]>();
  let index = 0;
  for (const item of items) {
    const key = keyOf(item, index++);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
};

AbortSignal.any ??= function any(signals: Iterable<AbortSignal>) {
  const controller = new AbortController();
  for (const signal of signals) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    signal.addEventListener("abort", () => controller.abort(signal.reason), {
      once: true,
      signal: controller.signal,
    });
  }
  return controller.signal;
};

if (typeof Element !== "undefined") {
  Element.prototype.checkVisibility ??= function checkVisibility(
    this: Element,
    options?: CheckVisibilityOptions,
  ) {
    return (
      this.getClientRects().length > 0 &&
      (!options?.visibilityProperty || getComputedStyle(this).visibility === "visible")
    );
  };
}
