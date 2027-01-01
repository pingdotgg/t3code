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
   * How much of the last child's height stands in for raised content that had no room, such as
   * the pickers of a hidden heading. Left out of the fit check, or showing them would decide it.
   */
  fitAllowance: number;
  /**
   * With `contentRise`, a raised child holds its content between a leading and a trailing spacer.
   * The rise stops at the leading spacer's top. Content that still reaches under the last child
   * from there has no room: it is hidden here, in the same layout pass, and the listener hears
   * when that changes.
   */
  setOnContentFitChange(listener: ((fits: boolean) => void) | undefined): void;
}
