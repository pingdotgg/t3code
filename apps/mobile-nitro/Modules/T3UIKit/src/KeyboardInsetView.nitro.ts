import { Android, iOS } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/KeyboardInsetView";

/** One of the user's own messages: its row in the list, and its title in the picker. */
export interface OwnMessageRow {
  readonly row: number;
  readonly title: string;
}

/** The message navigation's accessibility copy, translated in JS. */
export interface OwnMessageLabels {
  readonly previous: string;
  readonly next: string;
  readonly list: string;
  readonly end: string;
}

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
   * The user's own messages in an end-anchored list. With any, the scroll-to-latest button becomes a
   * pill that also steps between them and lists them; `onSelect` gets the index of the one to show.
   */
  setOwnMessages(
    messages: OwnMessageRow[],
    labels: OwnMessageLabels,
    onSelect: ((index: number) => void) | undefined,
  ): void;
  /**
   * Raises the other children by this fraction of what the last child and the keyboard cover, so
   * content placed part-way down the full height keeps that place in the space left. 0 leaves them.
   */
  contentRise: number;
}
