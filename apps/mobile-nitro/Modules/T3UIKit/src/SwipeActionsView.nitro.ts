import { Android, iOS } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

import type { MenuItem } from "./ContextMenuView.nitro";

export * from "#nitro/SwipeActionsView";

/**
 * A trailing swipe action: a colored circle with an SF Symbol and a label under it. A non-empty
 * `menu` opens a native menu on tap instead, and reports the chosen item's id. Colors are CSS
 * strings (`#rgb`, `#rrggbb`, `#rrggbbaa`, `rgb()`, `rgba()`).
 */
export interface SwipeAction {
  readonly id: string;
  readonly title: string;
  readonly accessibilityLabel: string;
  readonly systemImage: string;
  readonly fill: string;
  readonly iconColor: string;
  readonly menu: MenuItem[];
  readonly menuTitle: string;
  /** "dismiss" slides the row away, "close" returns it, "none" only reveals the buttons. */
  readonly fullSwipe: string;
}

/**
 * A row swipe. iOS: dragging the children left reveals `actions` (the first action determines full
 * swipe behavior), one row open at a time. Android, like Gmail: a swipe past the threshold runs the
 * first action (left) or the second (right). An empty `actions` disables swiping.
 */
@iOS({ language: "swift", implementation: { className: "HybridSwipeActionsView" } })
@Android({ language: "kotlin", implementation: { className: "HybridSwipeActionsView" } })
export declare class SwipeActionsView extends View {
  public constructor();
  actions: SwipeAction[];
  /** Enables swipe recognition when actions are supplied lazily through `setActionProvider`. */
  hasActions: boolean;
  compact: boolean;
  actionsBackground: string;
  labelColor: string;
  /** A change snaps the row closed without animation, e.g. a recycled cell showing another item. */
  resetKey: string;
  close(): void;
  setActionProvider(provider: (() => SwipeAction[]) | undefined): void;
  /** Asked as a full swipe dismisses the row: multiplies its animation length, 0 for none. */
  setDismissScale(provider: ((id: string) => number) | undefined): void;
  setOnAction(listener: ((id: string) => void) | undefined): void;
}
