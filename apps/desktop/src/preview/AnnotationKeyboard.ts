import type { PreviewAnnotationSubmission } from "@t3tools/contracts/ipc";

interface AnnotationKeyboardEvent {
  readonly isTrusted: boolean;
  readonly key: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly repeat: boolean;
  readonly isComposing: boolean;
  readonly keyCode?: number;
}

export function resolveAnnotationSubmission(
  event: AnnotationKeyboardEvent,
  canSend: boolean,
): PreviewAnnotationSubmission | null {
  if (
    !event.isTrusted ||
    event.key !== "Enter" ||
    event.shiftKey ||
    event.altKey ||
    event.repeat ||
    event.isComposing ||
    event.keyCode === 229
  ) {
    return null;
  }
  return event.metaKey || event.ctrlKey ? (canSend ? "send" : null) : "attach";
}
