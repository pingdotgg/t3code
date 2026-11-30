import { Android, iOS } from "nitro-core";
import type { View } from "react-nitro-renderer/hybrids";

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
  setItemProvider(provider: (() => MenuItem[]) | undefined): void;
  setOnSelect(listener: ((id: string) => void) | undefined): void;
}
