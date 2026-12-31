/**
 * The device's short date pattern (such as `d.M.yyyy`), as a platform adapter reads it. Listeners
 * hear of a refresh only when the pattern changed, so an unchanged setting re-renders nothing.
 */
export function createNumericDatePatternStore(read: () => Promise<string | null | undefined>) {
  let pattern: string | undefined;
  const listeners = new Set<() => void>();
  return {
    get: () => pattern,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh() {
      void read().then(
        (next) => {
          const value = next ?? undefined;
          if (value === pattern) return;
          pattern = value;
          for (const listener of listeners) listener();
        },
        // The date keeps its last known pattern.
        () => undefined,
      );
    },
  };
}
