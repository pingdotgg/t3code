export function createQueuedDraftSnapshot() {
  let pending: symbol | null = null;
  return {
    reserve() {
      if (pending !== null) return null;
      const request = Symbol();
      pending = request;
      return () => {
        if (pending === request) pending = null;
      };
    },
    separate() {
      pending = null;
    },
  };
}
