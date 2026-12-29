const IMAGE_READ_TIMEOUT_MS = 60_000;

/**
 * Rejects when an image's bytes do not arrive in time: a file still in the cloud can block a read
 * for good. The read cannot be cancelled, so `onLateResult` disposes of what it returns afterwards.
 */
export function withImageReadTimeout<T>(
  read: Promise<T>,
  onLateResult?: (result: T) => void,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let timedOut = false;
    // oxlint-disable-next-line effecttsgo/global-timers -- Clients call this outside an Effect runtime.
    const timer = setTimeout(() => {
      timedOut = true;
      reject(new Error("The image's bytes did not arrive in time."));
    }, IMAGE_READ_TIMEOUT_MS);
    read.then(
      (result) => {
        clearTimeout(timer);
        if (timedOut) onLateResult?.(result);
        else resolve(result);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
