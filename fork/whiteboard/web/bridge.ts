// Provides the cross-panel API for board references, highlights, and panel visibility.
type Listener = (ref: string) => void;
export type HoverOrigin = { x: number; y: number };
type HoverListener = (ref: string | null, origin?: HoverOrigin) => void;

let chatListener: Listener | undefined;
let highlightListener: Listener | undefined;
let hoverListener: HoverListener | undefined;
let readyListener: (() => void) | undefined;
let visibleListener: ((visible: boolean) => void) | undefined;
let latestChatRef: string | undefined;

export function sendRefToChat(ref: string): void {
  if (chatListener) chatListener(ref);
  else latestChatRef = ref;
}

export function onRefToChat(cb: Listener): void {
  chatListener = cb;
  if (latestChatRef) cb(latestChatRef);
  latestChatRef = undefined;
}

export function highlightRegion(ref: string): void {
  highlightListener?.(ref);
}

export function onHighlight(cb: Listener): void {
  highlightListener = cb;
}

export function hoverRegion(ref: string | null, origin?: HoverOrigin): void {
  hoverListener?.(ref, origin);
}

export function onHover(cb: HoverListener): void {
  hoverListener = cb;
}

// Fires when a board's reference handlers are registered and its viewport has a size.
export function boardReady(): void {
  readyListener?.();
}

export function onBoardReady(cb: () => void): void {
  readyListener = cb;
}

// T3 keeps a panel board loaded while its tab is hidden, and says when it is shown or hidden.
export function setBoardVisible(visible: boolean): void {
  visibleListener?.(visible);
}

export function onBoardVisible(cb: (visible: boolean) => void): void {
  visibleListener = cb;
}
