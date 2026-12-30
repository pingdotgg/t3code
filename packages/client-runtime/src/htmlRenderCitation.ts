import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

export function htmlRenderCitation(
  thread: ScopedThreadRef,
  itemId: string,
  text: string,
): AssistantCitation {
  return {
    version: 1,
    environmentId: thread.environmentId,
    threadId: thread.threadId,
    messageId: MessageId.make(itemId),
    text,
    start: 0,
    end: text.length,
    prefix: "",
    suffix: "",
  };
}

// The system's own selection menu sits against the selection, above it where there is room.
const SYSTEM_MENU_GAP = 64;
const HANDLE_GAP = 24;
export const HTML_RENDER_CITE_HEIGHT = 44;

/**
 * Where Cite goes inside an inline page that can be several screens tall: beside the part of the
 * selection on screen, clear of the header, the composer and the system's selection menu.
 */
export function htmlRenderCiteTop(input: {
  readonly selection: { readonly top: number; readonly bottom: number };
  /** The page and the screen, in window coordinates. */
  readonly frame: { readonly top: number; readonly height: number };
  readonly screen: { readonly top: number; readonly height: number };
}) {
  const { selection, frame, screen } = input;
  const offset = frame.top - screen.top;
  const min = Math.max(screen.height * 0.15, offset);
  const max = Math.min(screen.height * 0.8, offset + frame.height) - HTML_RENDER_CITE_HEIGHT;
  const top = Math.max(0, offset + selection.top);
  const bottom = Math.min(screen.height, offset + selection.bottom);
  const below = bottom + SYSTEM_MENU_GAP;
  const above = top - SYSTEM_MENU_GAP - HTML_RENDER_CITE_HEIGHT;
  const clear = [below, above].find((y) => y >= min && y <= max);
  const systemMenuAbove = top >= screen.height * 0.25;
  const y =
    clear ?? (systemMenuAbove ? bottom + HANDLE_GAP : top - HANDLE_GAP - HTML_RENDER_CITE_HEIGHT);
  const onScreen = Math.max(min, Math.min(y, max));
  // A short page at the screen's edge has no such spot; inside the page Cite can still be tapped.
  return Math.max(0, Math.min(onScreen - offset, frame.height - HTML_RENDER_CITE_HEIGHT));
}

const CITE_RIGHT = 12;
const RELEASE_GAP = 6;

/**
 * How far Cite sits from the right edge of the view that holds a page. Cite slides left of the
 * point where a mouse or pen drag let go when it would cover it, so a click there does not cite.
 */
export function htmlRenderCiteRight(input: {
  /** Null until Cite is measured. */
  readonly cite: { readonly width: number; readonly height: number } | null;
  /** Cite's top edge and the release point, from the top left corner of the view. */
  readonly top: number;
  readonly release: { readonly x: number; readonly y: number } | null;
  readonly frameWidth: number;
}) {
  const { cite, top, release, frameWidth } = input;
  if (
    !cite ||
    !release ||
    release.x <= frameWidth - CITE_RIGHT - cite.width - RELEASE_GAP ||
    release.x >= frameWidth - CITE_RIGHT + RELEASE_GAP ||
    release.y <= top - RELEASE_GAP ||
    release.y >= top + cite.height + RELEASE_GAP
  )
    return CITE_RIGHT;
  const right = frameWidth - release.x + RELEASE_GAP;
  return right + cite.width <= frameWidth ? right : CITE_RIGHT;
}
