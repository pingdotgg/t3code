export type PreviewAction =
  | "toggle-panel"
  | "refresh"
  | "back"
  | "forward"
  | "focus-url"
  | "zoom-in"
  | "zoom-out"
  | "reset-zoom"
  | "find";

const EVENT_NAME = "t3code:preview-action";

/**
 * An action for the right panel of one window: `view`, which is this page's unless a thread
 * pop-out sends or hears it. Each window's panel belongs to a different thread.
 */
export function dispatchPreviewAction(action: PreviewAction, view?: Window): void {
  if (typeof window === "undefined") return;
  (view ?? window).dispatchEvent(new CustomEvent<PreviewAction>(EVENT_NAME, { detail: action }));
}

export function subscribePreviewAction(
  listener: (action: PreviewAction) => void,
  view?: Window,
): () => void {
  if (typeof window === "undefined") return () => {};
  const target = view ?? window;
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<PreviewAction>).detail;
    if (typeof detail === "string") listener(detail);
  };
  target.addEventListener(EVENT_NAME, handler);
  return () => target.removeEventListener(EVENT_NAME, handler);
}
