import { Android, iOS } from "nitro-core";
import type { GestureRecognizerState } from "nitro-ui-renderer";
import type { View } from "nitro-ui-renderer/hybrids";

import type { NavigationFilter } from "./NavigationBarItems.nitro";

export * from "#nitro/MenuButton";

/**
 * An invisible button over its frame that opens a native menu on tap: choices sharing a
 * `group` read as one exclusive, checkmarked section. Lay it over a chip drawn in JS. With
 * `opensOnLongPress`, a tap calls the press listener instead and a long press opens the menu.
 */
@iOS({ language: "swift", implementation: { className: "HybridMenuButton" } })
@Android({ language: "kotlin", implementation: { className: "HybridMenuButton" } })
export declare class MenuButton extends View {
  public constructor();
  items: NavigationFilter[];
  accessibilityTitle: string;
  opensOnLongPress: boolean;
  setOnSelect(listener: ((id: string) => void) | undefined): void;
  setOnPress(listener: (() => void) | undefined): void;
  /** A hold starts dragging instead of opening the menu. A tap still opens it. */
  setOnDrag(
    listener: ((state: GestureRecognizerState, dx: number, dy: number) => void) | undefined,
  ): void;
}
