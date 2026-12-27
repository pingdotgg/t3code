interface ThreadDismissal {
  readonly finished: Promise<void>;
  readonly restore: () => void;
}

const rows = new Map<string, Set<() => ThreadDismissal>>();
// Keeps per-thread dispatch order even if a row unregisters while an earlier action waits to dismiss.
const pendingDispatches = new Map<string, Promise<void>>();

export function registerThreadDismissal(key: string, dismiss: () => ThreadDismissal) {
  const registrations = rows.get(key) ?? new Set();
  registrations.add(dismiss);
  rows.set(key, registrations);
  return () => {
    registrations.delete(dismiss);
    if (registrations.size === 0) rows.delete(key);
  };
}

export async function withThreadDismissal<T>(
  key: string,
  action: () => Promise<T>,
  succeeded: (result: T) => boolean,
): Promise<T> {
  const dismissals = Array.from(rows.get(key) ?? [], (dismiss) => dismiss());
  const previous = pendingDispatches.get(key);
  const wait =
    previous !== undefined || dismissals.length > 0
      ? Promise.all([previous, ...dismissals.map(({ finished }) => finished)])
      : undefined;
  let releaseDispatch: (() => void) | undefined;
  let current: Promise<void> | undefined;
  if (wait !== undefined) {
    current = new Promise<void>((resolve) => {
      releaseDispatch = resolve;
    });
    pendingDispatches.set(key, current);
  }
  const finishDispatch = () => {
    releaseDispatch?.();
    if (current !== undefined && pendingDispatches.get(key) === current) {
      pendingDispatches.delete(key);
    }
  };
  let committed = false;
  try {
    if (wait !== undefined) await wait;
    const invocation = action();
    finishDispatch();
    const result = await invocation;
    committed = succeeded(result);
    return result;
  } finally {
    finishDispatch();
    if (!committed) dismissals.forEach(({ restore }) => restore());
  }
}
