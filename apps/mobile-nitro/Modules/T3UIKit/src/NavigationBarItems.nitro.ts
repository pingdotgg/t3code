import { Android, iOS } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/NavigationBarItems";

/** One choice in a filter menu; choices sharing a `group` read as one exclusive section. */
export interface NavigationFilter {
  readonly id: string;
  readonly title: string;
  readonly group: string;
  readonly on: boolean;
  /** A second line under the title, in menus that explain each choice. */
  readonly subtitle?: string;
  /** An SF Symbol before the title. */
  readonly systemImage?: string;
  readonly destructive?: boolean;
  readonly disabled?: boolean;
  /** Toggles in place and leaves the menu open, so several choices can be made at once. */
  readonly keepsMenuOpen?: boolean;
}

/** A header button with an SF Symbol, reported by id. */
export interface NavigationAction {
  readonly id: string;
  readonly title: string;
  readonly systemImage: string;
  /** Optional CSS tint color for semantic emphasis on the header button. */
  readonly tintColor?: string;
  /** Optional accessibility label overriding `title` on native controls. */
  readonly accessibilityLabel?: string;
  /** Keeps this action pinned outside iPhone Duo's collapsed More actions menu when room allows. */
  readonly pinOutsideDuoMore?: boolean;
}

/** A row in the bar's "more" menu, reported by id through `setOnActionSelected`. */
export interface NavigationMenuItem {
  readonly id: string;
  readonly title: string;
  readonly systemImage: string;
  readonly subtitle?: string;
  readonly destructive: boolean;
  readonly disabled: boolean;
  /** Draws a checkmark, for toggles. */
  readonly on: boolean;
}

/**
 * Configures the navigation bar of the screen it is rendered in, as apps/mobile's headers do:
 * an inline title (never large), a native search field (iOS 26 integrated search button, allowed
 * into the toolbar) when `searchPlaceholder` is set, and a filter button with a native menu when
 * `filters` is non-empty. Renders nothing itself.
 */
@iOS({ language: "swift", implementation: { className: "HybridNavigationBarItems" } })
@Android({ language: "kotlin", implementation: { className: "HybridNavigationBarItems" } })
export declare class NavigationBarItems extends View {
  public constructor();
  searchPlaceholder: string | undefined;
  filters: NavigationFilter[];
  actions: NavigationAction[];
  /** When non-empty, an ellipsis button right of `actions` opens these as a native menu. */
  menuItems: NavigationMenuItem[];
  /** The menu's header, e.g. "Pull request actions". */
  menuTitle: string | undefined;
  /** A leading-aligned title in place of the centred one, like apps/mobile's tab roots. */
  leadingTitle: string | undefined;
  /** Draws `leadingTitle` as the T3 Code wordmark: the first word bold, the rest secondary. */
  leadingTitleBrand: boolean;
  /** A second line under `leadingTitle`, e.g. a thread's project and machine. */
  leadingSubtitle: string | undefined;
  /** When non-empty, the leading title is a button with a chevron that opens these choices. */
  titleMenu: NavigationFilter[];
  /** Puts the tab bar's compose button in this bar while the iPhone Duo's rail holds the tabs. */
  railCompose: boolean;
  /**
   * Gives the bar UIKit's default material background in every scroll state. For screens whose
   * list is flipped, where the bar's scroll edge effect can't follow the content.
   */
  materialBackground: boolean;
  /**
   * How the bar minimizes on scroll (iOS 27): "automatic" (iOS decides; it minimizes on the
   * iPhone Duo), "scrollUp" for flipped newest-first lists, or "never".
   */
  minimization: string;
  /** Replaces the leading title with a tappable connection status, like apps/mobile's headers. */
  statusTitle: string | undefined;
  /** Shows a spinner beside `statusTitle` instead of the offline symbol. */
  statusProgress: boolean;
  /** The SF Symbol beside `statusTitle` when there is no spinner; "" is the offline symbol. */
  statusSymbol: string;
  /** The status label's color as a CSS string; "" uses UIKit's secondary label color. */
  statusColor: string;
  /** The status symbol's and spinner's color as a CSS string; "" uses `statusColor`. */
  statusIconColor: string;
  setOnTitleMenuSelected(listener: ((id: string) => void) | undefined): void;
  setOnSearchTextChanged(listener: ((text: string) => void) | undefined): void;
  /** Called with true when the search field opens and false when it closes. */
  setOnSearchActiveChanged(listener: ((active: boolean) => void) | undefined): void;
  /** Fills the open search field with `text`, which then reports it like typing would. */
  setSearchText(text: string): void;
  setOnFilterSelected(listener: ((id: string) => void) | undefined): void;
  setOnActionSelected(listener: ((id: string) => void) | undefined): void;
  setOnStatusTitlePressed(listener: (() => void) | undefined): void;
}
