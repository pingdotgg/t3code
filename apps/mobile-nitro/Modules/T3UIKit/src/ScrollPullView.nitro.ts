import { Android, iOS } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/ScrollPullView";

/**
 * apps/mobile's T3ScrollPull: reports drags past the first inner scroll view's end without taking
 * touches. `distance` is points of bounce (iOS) or unscrolled dp (Android); `dx`/`dy` are the
 * finger's travel since the pull began, right and up positive. Listeners run synchronously.
 */
@iOS({ language: "swift", implementation: { className: "HybridScrollPullView" } })
@Android({ language: "kotlin", implementation: { className: "HybridScrollPullView" } })
export declare class ScrollPullView extends View {
  public constructor();
  enabled: boolean;
  setOnPull(listener: ((distance: number, dx: number, dy: number) => void) | undefined): void;
  /** `released` is false when the touch was cancelled. */
  setOnPullEnd(listener: ((released: boolean) => void) | undefined): void;
}
