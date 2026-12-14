import { Android, iOS } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/ShimmerView";

/**
 * apps/mobile's working shimmer. The last child is masked to a soft band that steps across the
 * view (12 steps, then a pause), so a highlighted copy sweeps over the base copy beneath it. It
 * steps only while `active`, on screen, in the foreground and without Reduce Motion.
 */
@iOS({ language: "swift", implementation: { className: "HybridShimmerView" } })
@Android({ language: "kotlin", implementation: { className: "HybridShimmerView" } })
export declare class ShimmerView extends View {
  public constructor();
  active: boolean;
}
