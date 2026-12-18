// Removing an img from the DOM leaves its download running. React also detaches refs
// without removing the node, so wait until the commit has finished before cancelling.
export function cancelDetachedImage(image: HTMLImageElement | null) {
  if (!image) return;
  return () => {
    if (image.complete) return;
    queueMicrotask(() => {
      if (!image.isConnected) image.removeAttribute("src");
    });
  };
}
