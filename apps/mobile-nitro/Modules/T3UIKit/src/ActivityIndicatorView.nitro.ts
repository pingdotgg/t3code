import { Android, iOS } from "nitro-core";
import type { View } from "react-nitro-renderer/hybrids";

export * from "#nitro/ActivityIndicatorView";

/** The platform's indeterminate spinner in a muted tint, animating while on screen. */
@iOS({ language: "swift", implementation: { className: "HybridActivityIndicatorView" } })
@Android({ language: "kotlin", implementation: { className: "HybridActivityIndicatorView" } })
export declare class ActivityIndicatorView extends View {
  public constructor();
}
