import { useEffect, useEffectEvent, useRef, useState } from "react";

/**
 * A report can measure just its text before its images load. Keep the reserved space until the
 * load measurement arrives: smaller sizes wait for load (one frame after it if the page sends no
 * new size), while larger ones apply at once so a reader can expand a section mid-load.
 * `report` must be called from an effect event so it sees the current load state.
 */
export function useHtmlRenderContentHeight(
  frameRef: React.RefObject<HTMLIFrameElement | null>,
  onContentHeight: ((height: number) => void) | undefined,
) {
  const [loaded, setLoaded] = useState(false);
  const pendingHeight = useRef<number | undefined>(undefined);
  const flushHeight = useEffectEvent(() => {
    if (pendingHeight.current !== undefined) {
      onContentHeight?.(pendingHeight.current);
      pendingHeight.current = undefined;
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release the last frame measurement after load if the page sends no new size
  useEffect(() => {
    if (!loaded || pendingHeight.current === undefined) return;
    const view = frameRef.current?.ownerDocument.defaultView ?? window;
    const id = view.requestAnimationFrame(() => flushHeight());
    return () => view.cancelAnimationFrame(id);
  }, [loaded, frameRef]);
  const report = (frame: HTMLIFrameElement, height: number) => {
    pendingHeight.current = height;
    if (loaded || height >= frame.clientHeight) flushHeight();
  };
  return { loaded, onLoad: () => setLoaded(true), report };
}
