interface ThreadDismissal {
  readonly finished: Promise<void>;
  readonly restore: () => void;
}

const rows = new Map<string, Set<() => ThreadDismissal>>();
const waiting = new Map<string, Promise<unknown>>();

/** Sends now, or right after a row action that is still waiting for its row to slide out. */
export const afterThreadDismissal = <T>(key: string, send: () => Promise<T>): Promise<T> =>
  waiting.get(key)?.then(send) ?? send();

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
  // A row that left the screen is unregistered while its action may still wait, so wait for that too.
  const finished = Promise.all([
    waiting.get(key),
    ...dismissals.map((dismissal) => dismissal.finished),
  ]);
  waiting.set(key, finished);
  let committed = false;
  try {
    await finished;
    if (waiting.get(key) === finished) waiting.delete(key);
    const result = await action();
    committed = succeeded(result);
    return result;
  } finally {
    if (!committed) dismissals.forEach(({ restore }) => restore());
  }
}
