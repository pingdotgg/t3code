interface ThreadDismissal {
  readonly finished: Promise<void>;
  readonly restore: () => void;
}

type Dismiss = (motionScale: number) => ThreadDismissal;

const rows = new Map<string, Set<Dismiss>>();

export function registerThreadDismissal(key: string, dismiss: Dismiss) {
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
  motionScale = 1,
): Promise<T> {
  const dismissals = Array.from(rows.get(key) ?? [], (dismiss) => dismiss(motionScale));
  let committed = false;
  try {
    await Promise.all(dismissals.map(({ finished }) => finished));
    const result = await action();
    committed = succeeded(result);
    return result;
  } finally {
    if (!committed) dismissals.forEach(({ restore }) => restore());
  }
}
