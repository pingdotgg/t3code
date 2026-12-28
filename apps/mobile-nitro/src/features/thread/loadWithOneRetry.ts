/**
 * Loads an image, and once more after `refresh` when that fails. `spent` belongs to the mounted
 * image, not its URL: refreshing signs a new URL, which would otherwise grant an unreadable image
 * another retry without end.
 */
export async function loadWithOneRetry<Image>(input: {
  readonly load: () => Promise<Image>;
  readonly spent: { current: boolean };
  readonly refresh: () => Promise<unknown>;
  /** False once a new URL or an unmount replaced this load. */
  readonly isLive: () => boolean;
}): Promise<{ readonly image: Image; readonly retried: boolean }> {
  try {
    return { image: await input.load(), retried: false };
  } catch (error) {
    if (input.spent.current || !input.isLive()) throw error;
    input.spent.current = true;
    await input.refresh();
    if (!input.isLive()) throw error;
    return { image: await input.load(), retried: true };
  }
}
