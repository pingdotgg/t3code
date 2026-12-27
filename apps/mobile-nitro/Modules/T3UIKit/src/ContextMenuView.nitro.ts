import { Android, iOS } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/ContextMenuView";

/**
 * One entry of a native menu. An item that other items name as `parent` is a submenu; selecting a
 * leaf reports its id. Empty strings mean none.
 */
export interface MenuItem {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly systemImage: string;
  readonly parent: string;
  readonly destructive: boolean;
  readonly disabled: boolean;
  readonly on: boolean;
  /** Toggles in place and leaves the menu open, so several choices can be made at once. */
  readonly keepsMenuOpen?: boolean;
}

/**
 * Opens a native context menu on long press over its children, previewing the view itself with
 * rounded corners. An empty `items` disables it. A tap recognizer on a descendant keeps working.
 */
@iOS({ language: "swift", implementation: { className: "HybridContextMenuView" } })
@Android({ language: "kotlin", implementation: { className: "HybridContextMenuView" } })
export declare class ContextMenuView extends View {
  public constructor();
  items: MenuItem[];
  menuTitle: string;
  /** A change closes an open menu, e.g. a recycled cell showing another item. */
  resetKey: string;
  setItemProvider(provider: (() => MenuItem[]) | undefined): void;
  setOnSelect(listener: ((id: string) => void) | undefined): void;
}
