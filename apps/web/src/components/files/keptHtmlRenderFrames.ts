// A sandboxed page holds the only copy of what the reader typed, and the host can neither read it
// nor give a published page new script. So a frame the reader used outlives its row here, running
// and hidden, until the row mounts again. Only the newest few are kept.
const MAX_KEPT_FRAMES = 4;

const kept = new Map<string, HTMLIFrameElement>();

const discard = (frame: HTMLIFrameElement) => (frame.parentElement ?? frame).remove();

/** Moves a kept frame into `slot` with its page as the reader left it. */
export function takeKeptHtmlRenderFrame(key: string, slot: HTMLElement): HTMLIFrameElement | null {
  const frame = kept.get(key);
  if (frame === undefined) return null;
  kept.delete(key);
  const holder = frame.parentElement;
  // Only a move within one live document keeps the page; a closed pop-out took its frames along.
  if (!frame.isConnected || frame.ownerDocument !== slot.ownerDocument) {
    discard(frame);
    return null;
  }
  slot.moveBefore(frame, null);
  holder?.remove();
  return frame;
}

/** Takes `frame` out of its row without reloading it. Returns false where the browser cannot. */
export function keepHtmlRenderFrame(key: string, frame: HTMLIFrameElement): boolean {
  const { body } = frame.ownerDocument;
  if (typeof body.moveBefore !== "function" || !frame.isConnected) return false;
  const holder = frame.ownerDocument.createElement("div");
  holder.inert = true;
  // The page keeps its size, so it sees no resize while it waits.
  holder.style.cssText = `position:fixed;top:0;left:0;width:${frame.clientWidth}px;height:${frame.clientHeight}px;visibility:hidden;pointer-events:none`;
  body.append(holder);
  frame.blur();
  holder.moveBefore(frame, null);
  const replaced = kept.get(key);
  if (replaced !== undefined) discard(replaced);
  kept.delete(key);
  kept.set(key, frame);
  if (kept.size > MAX_KEPT_FRAMES) {
    const [oldestKey, oldest] = kept.entries().next().value!;
    kept.delete(oldestKey);
    discard(oldest);
  }
  return true;
}
