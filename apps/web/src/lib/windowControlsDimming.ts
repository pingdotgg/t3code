let heldLayers = 0;
let generation = 0;
let dimmed = false;

function sync(nextDimmed: boolean, force = false): void {
  if (!force && nextDimmed === dimmed) return;
  dimmed = nextDimmed;
  if (typeof window === "undefined") return;
  const call = window.desktopBridge?.setWindowControlsDimmed?.(nextDimmed);
  // A renderer that unloads mid-modal can reject the invoke; the next startup resets the state.
  void call?.catch(() => {});
}

/**
 * Dims the native caption buttons until the returned release runs. Layers nest, so closing a
 * dialog above another one keeps the buttons dimmed.
 */
export function holdDimmedWindowControls(): () => void {
  const heldGeneration = generation;
  heldLayers += 1;
  sync(true);
  let released = false;
  return () => {
    if (released || heldGeneration !== generation) return;
    released = true;
    heldLayers -= 1;
    sync(heldLayers > 0);
  };
}

/** Clears the dim state a renderer that unloaded mid-modal left in the main process. */
export function resetDimmedWindowControls(): void {
  generation += 1;
  heldLayers = 0;
  sync(false, true);
}
