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
const RELEASE_GAP = 6;
export const HTML_RENDER_CITE_HEIGHT = 44;

/**
 * Where Cite goes inside an inline page that can be several screens tall: beside the part of the
 * selection on screen, clear of the header, the composer, the system's selection menu and the
 * point where a mouse drag let go.
 */
export function htmlRenderCiteTop(input: {
  readonly selection: {
    readonly top: number;
    readonly bottom: number;
    readonly release: { readonly y: number } | null;
  };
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
  const placed = Math.max(0, Math.min(onScreen - offset, frame.height - HTML_RENDER_CITE_HEIGHT));
  const { release } = selection;
  if (
    !release ||
    release.y <= placed - RELEASE_GAP ||
    release.y >= placed + HTML_RENDER_CITE_HEIGHT + RELEASE_GAP
  )
    return placed;
  const under = release.y + RELEASE_GAP;
  const over = release.y - RELEASE_GAP - HTML_RENDER_CITE_HEIGHT;
  // Moving away from the text first keeps Cite off the selection.
  const cleared = release.y < selection.top ? [over, under] : [under, over];
  return cleared.find((y) => y >= min - offset && y <= max - offset) ?? placed;
}
