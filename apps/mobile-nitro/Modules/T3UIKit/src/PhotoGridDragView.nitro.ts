import { Android, iOS } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/PhotoGridDragView";

/**
 * Wraps the iOS attachment photo grid to recognize native iOS multi-selection drag gestures:
 * 1-finger horizontal-initiated swipe (iOS Photos) and 2-finger pan in any direction (UIKit
 * multipleSelectionInteraction with 1-finger continuation), with edge auto-scroll and haptics.
 * Pass-through container on Android.
 */
@iOS({ language: "swift", implementation: { className: "HybridPhotoGridDragView" } })
@Android({ language: "kotlin", implementation: { className: "HybridPhotoGridDragView" } })
export declare class PhotoGridDragView extends View {
  public constructor();
  dragEnabled: boolean;
  columns: number;
  tileSize: number;
  gap: number;
  leadingCount: number;
  photoCount: number;
  contentInsetLeft: number;
  contentInsetTop: number;
  bottomAutoScrollInset: number;
  setOnDragSelect(
    listener: ((phase: string, anchorIndex: number, currentIndex: number) => void) | undefined,
  ): void;
}
