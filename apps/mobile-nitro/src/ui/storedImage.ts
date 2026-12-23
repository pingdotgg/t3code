/** A thread image's file on the phone, as `storedAssetImage` finds it. */
export interface StoredImage {
  /** The file's URL, which a native view loads. */
  readonly url: string;
  /** The cache key of the revision the file holds. */
  readonly key: string;
  /** Whether the host file can change under the same path, so that the key names one revision. */
  readonly mutable: boolean;
  /** Reads the disk: the system may have emptied the cache folder since the file was read. */
  readonly isGone: () => Promise<boolean>;
}

/**
 * The file a full-screen viewer loads in place of downloading the original again, or null when
 * it has to load the signed URL. A file that can change on the host is used only when the host
 * (`freshKey`) reports the revision the file holds now: the thread's own URL can be half an hour
 * old, and the host serves the current bytes for it.
 */
export async function confirmStoredImage(
  stored: StoredImage,
  freshKey: () => Promise<string | undefined>,
): Promise<string | null> {
  if (!stored.mutable) return (await stored.isGone()) ? null : stored.url;
  const [key, gone] = await Promise.all([freshKey().catch(() => undefined), stored.isGone()]);
  return !gone && key === stored.key ? stored.url : null;
}
