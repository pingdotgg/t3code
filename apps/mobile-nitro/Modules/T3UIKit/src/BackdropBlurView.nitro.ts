import { Android, iOS } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/BackdropBlurView";

/**
 * A frosted surface for Android, where liquid glass does not exist: it draws the List behind it
 * (the nearest one among its ancestors' children) blurred, then `tintColor` over it, under its own
 * children. Without a List, below Android 12, and on iOS it draws only the tint.
 */
@iOS({ language: "swift", implementation: { className: "HybridBackdropBlurView" } })
@Android({ language: "kotlin", implementation: { className: "HybridBackdropBlurView" } })
export declare class BackdropBlurView extends View {
  public constructor();
  /** Blur radius in points. */
  blurRadius: number;
  /** 0xRRGGBBAA drawn over the blurred backdrop. */
  tintColor: number;
  /** 0xRRGGBBAA drawn under the List, which is transparent where the screen shows through. */
  backdropColor: number;
}
