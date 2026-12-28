import { Android, iOS } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/KeyboardInsetView";

/**
 * Keeps a screen clear of the keyboard in UIKit's layout pass on `keyboardLayoutGuide`, so it moves
 * with the keyboard's curve and interactive dismissal: the last child rides the keyboard, and the first
 * scroll view inside gains the overlap plus that child's height as inset. Lay out for no keyboard.
 */
@iOS({ language: "swift", implementation: { className: "HybridKeyboardInsetView" } })
@Android({ language: "kotlin", implementation: { className: "HybridKeyboardInsetView" } })
export declare class KeyboardInsetView extends View {
  public constructor();
  /**
   * Pins the scroll view (a List) to its end like a chat: it opens there, follows new content while
   * resting there, and shows a scroll-to-latest button once scrolled away.
   */
  anchorsToEnd: boolean;
  /**
   * Raises the other children by this fraction of what the last child and the keyboard cover, so
   * content placed part-way down the full height keeps that place in the space left. 0 leaves them.
   */
  contentRise: number;
  /**
   * The height in points the other children need above the last child, a composer. 0 asks for
   * nothing.
   */
  contentRoomNeeded: number;
  /**
   * Called when that room falls short of `contentRoomNeeded`, and again when it is back. While it
   * is short, `editorRoom` is how tall the composer's text input may be before the composer's top
   * passes this view's top, and a change to it is reported too.
   */
  setOnContentRoomShort(
    listener: ((isShort: boolean, editorRoom: number) => void) | undefined,
  ): void;
}
