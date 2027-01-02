import { getActiveAppWindow } from "~/lib/ownerWindow";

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

interface PreviewActionEventDetail {
  readonly action: PreviewAction;
  readonly targetDocument: Document | null;
}

const EVENT_NAME = "t3code:preview-action";

export function dispatchPreviewAction(action: PreviewAction, targetDocument?: Document): void {
  if (typeof window === "undefined") return;
  const resolvedTarget =
    targetDocument ??
    (typeof document !== "undefined" ? (getActiveAppWindow().document ?? document) : null);
  window.dispatchEvent(
    new CustomEvent<PreviewActionEventDetail>(EVENT_NAME, {
      detail: { action, targetDocument: resolvedTarget },
    }),
  );
}

export function subscribePreviewAction(
  listener: (action: PreviewAction) => void,
  ownerDocument?: Document,
): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<PreviewAction | PreviewActionEventDetail>).detail;
    if (typeof detail === "string") {
      listener(detail);
      return;
    }
    if (!detail || typeof detail.action !== "string") return;
    if (
      ownerDocument !== undefined &&
      detail.targetDocument !== null &&
      detail.targetDocument !== ownerDocument
    ) {
      return;
    }
    listener(detail.action);
  };
  window.addEventListener(EVENT_NAME, handler);
  return () => window.removeEventListener(EVENT_NAME, handler);
}
