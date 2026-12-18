export function createFeatureClientLifetime() {
  let active = true;
  const requests = new Set<AbortController>();
  return {
    isActive: () => active,
    resume: () => {
      active = true;
    },
    dispose: () => {
      active = false;
      for (const request of requests) request.abort();
      requests.clear();
    },
    begin: (parent?: AbortSignal) => {
      if (!active) return null;
      const request = new AbortController();
      const abort = () => request.abort();
      requests.add(request);
      parent?.addEventListener("abort", abort, { once: true });
      if (parent?.aborted) request.abort();
      return {
        signal: request.signal,
        release: () => {
          parent?.removeEventListener("abort", abort);
          requests.delete(request);
        },
      };
    },
  };
}
