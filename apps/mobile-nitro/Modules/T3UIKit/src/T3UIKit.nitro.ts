import { Android, iOS, type HybridObject } from "nitro-core";

export * from "#nitro/T3UIKit";

/** UIKit behavior React Nitro alpha.17 does not expose: keyboard dismissal and scroll edge effects. */
@iOS({ language: "swift", implementation: { className: "HybridT3UIKit" } })
@Android({ language: "kotlin", implementation: { className: "HybridT3UIKit" } })
export declare class T3UIKit extends HybridObject {
  public constructor();

  /** Ends editing in the key window, which hides the keyboard. */
  dismiss(): void;

  /**
   * Hides iOS 26 scroll edge effects on vertically flipped scroll views in the key window.
   * A flipped (inverted) list reads as scrolled under the bars, so the effect blurs all of it.
   */
  hideFlippedScrollEdgeEffects(): void;
}
