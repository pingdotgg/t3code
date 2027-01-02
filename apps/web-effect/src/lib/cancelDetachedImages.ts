/**
 * apps/web's cancelDetachedImage: removing an img leaves its download running. A mount's
 * release can run before its node leaves the document, so it checks after the patch finishes.
 */
export function cancelDetachedImages(root: ParentNode): void {
  const unfinished = [...root.querySelectorAll("img")].filter((image) => !image.complete);
  if (unfinished.length === 0) return;
  queueMicrotask(() => {
    for (const image of unfinished) if (!image.isConnected) image.removeAttribute("src");
  });
}
