/**
 * Loads an image, and once more after `refresh` when that fails. `spent` holds the `source` that
 * used its retry, which names the file and its revision, not its URL: refreshing signs a new URL,
 * which would otherwise grant an unreadable image another retry without end.
 */
export async function loadWithOneRetry<Image>(input: {
  readonly load: () => Promise<Image>;
  readonly source: string;
  readonly spent: { current: string | null };
  readonly refresh: () => Promise<unknown>;
  /** False once a new URL or an unmount replaced this load. */
  readonly isLive: () => boolean;
}): Promise<{ readonly image: Image; readonly retried: boolean }> {
  try {
    return { image: await input.load(), retried: false };
  } catch (error) {
    if (input.spent.current === input.source || !input.isLive()) throw error;
    input.spent.current = input.source;
    await input.refresh();
    if (!input.isLive()) throw error;
    return { image: await input.load(), retried: true };
  }
}
