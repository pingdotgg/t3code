import type { ReactNode, RefObject } from "react";
import type { ColorValue, TextInputInstance } from "react-native";
import type { AppSymbolName } from "./AppSymbol";

export interface AppBarAction {
  readonly accessibilityLabel: string;
  readonly icon: AppSymbolName;
  readonly onPress: () => void;
  readonly disabled?: boolean;
  readonly loading?: boolean;
  readonly selected?: boolean;
  readonly tintColor?: ColorValue;
  /** Android overflow menu: the row's second line. */
  readonly subtitle?: string;
  readonly destructive?: boolean;
  /** Android: scales the toolbar glyph, for one that overshoots its neighbours' bounds. */
  readonly iconScale?: number;
  /** Android: always in the overflow menu, never a toolbar button. */
  readonly overflowOnly?: boolean;
  /** iOS: false shares one glass capsule with neighbouring items. Defaults to true. */
  readonly separateBackground?: boolean;
}

export type AppBarMenuItem =
  | {
      readonly id: string;
      readonly title: string;
      readonly icon?: string;
      /** Android: tints the icon, such as a label's color dot. */
      readonly iconColor?: ColorValue;
      readonly subtitle?: string;
      readonly disabled?: boolean;
      readonly selected?: boolean;
      readonly destructive?: boolean;
      readonly onPress: () => void;
    }
  | {
      readonly id: string;
      readonly title?: string;
      readonly icon?: string;
      readonly disabled?: boolean;
      readonly inline?: boolean;
      /** Displays a heading above direct actions in the current menu. */
      readonly compactSection?: boolean;
      readonly items: ReadonlyArray<AppBarMenuItem>;
    };

export interface AppBarMenu {
  readonly title: string;
  readonly icon: AppSymbolName;
  /** Optional custom icon renderer for toolbar menu buttons. */
  readonly customIcon?: (props: { readonly size: number; readonly color: string }) => ReactNode;
  /** Optional status indicator dot rendered on the toolbar menu button. */
  readonly statusDot?: "active" | "inactive";
  readonly status?: string;
  /** Android: optional shortcut fired on long-press without opening the menu. */
  readonly onLongPress?: () => void;
  readonly separateBackground?: boolean;
  /** Keeps this menu directly visible and moves the other controls to More on compact Android. */
  readonly primaryInCompactAndroid?: boolean;
  readonly items: ReadonlyArray<AppBarMenuItem>;
}

export interface AppBarPillMenu {
  readonly title: string;
  readonly label: string;
  readonly accessibilityLabel: string;
  readonly dotTone: "idle" | "working" | "attention" | "danger";
  readonly badgeCount?: number;
  readonly badgeDanger?: boolean;
  readonly items: ReadonlyArray<AppBarMenuItem>;
}

export interface AppBarConfirm {
  readonly label: string;
  readonly onPress: () => void;
  readonly disabled?: boolean;
  readonly loading?: boolean;
}

export interface AppBarSearch {
  readonly inputRef?: RefObject<TextInputInstance | null>;
  readonly value: string;
  readonly onChangeText: (value: string) => void;
  readonly onSubmit?: () => void;
  readonly onClear?: () => void;
  readonly placeholder: string;
  /** Defaults to the placeholder. */
  readonly accessibilityLabel?: string;
  readonly mode?: "inline" | "collapsible";
  readonly compactToolbar?: boolean;
  readonly compactPlaceholder?: string;
  readonly closeAccessibilityLabel?: string;
  readonly trailing?: ReactNode;
  readonly clearAccessibilityLabel?: string;
  /** Controlled open state. The owner then also handles back and the keyboard shortcut. */
  readonly active?: boolean;
  readonly onOpen?: () => void;
  readonly onClose?: () => void;
}

export interface AppBarProps {
  readonly title: string;
  readonly titleMenu?: {
    readonly items: ReadonlyArray<AppBarMenuItem>;
    readonly paneWidth: number;
  };
  /** Android: replaces the title text, such as the brand title. iOS ignores it. */
  readonly titleContent?: ReactNode;
  /** iOS: compact pill menu rendered before trailing actions in the top bar. Android ignores it. */
  readonly pillMenu?: AppBarPillMenu;
  readonly subtitle?: string | null;
  /** Draws the subtitle in the accent color. */
  readonly subtitleAccent?: boolean;
  readonly actions?: ReadonlyArray<AppBarAction>;
  /**
   * Pull-to-refresh is the gesture on both platforms. Android also lists this in the overflow
   * menu, or shows it as a button in a bottom sheet, where the sheet owns the pull.
   */
  readonly refresh?: Pick<AppBarAction, "accessibilityLabel" | "disabled" | "onPress">;
  readonly menus?: ReadonlyArray<AppBarMenu>;
  readonly search?: AppBarSearch;
  readonly hideBarWithBottomSearch?: boolean;
  readonly onBack?: () => void;
  /** Back runs `onBack` and swipe-back is off, so a `usePreventRemove` guard sees it first. */
  readonly guardBack?: boolean;
  /**
   * Back for a page whose parent is the workspace list. Hidden in split view, where the list is
   * beside the page; shown even when the page opened with nothing beneath it.
   */
  readonly onBackToList?: () => void;
  /**
   * The bar of a sheet or modal: a close button leads the bar in place of Back and the sidebar
   * button, on both platforms.
   */
  readonly onClose?: () => void;
  /** Defaults to "Close". */
  readonly closeAccessibilityLabel?: string;
  /** A sheet's confirm button, last in the bar. */
  readonly confirm?: AppBarConfirm;
  /** Android: replaces the sidebar button at the start of the bar. */
  readonly leading?: ReactNode;
  /**
   * Workspace shell only: a second bar inside a route whose own bar is drawn elsewhere, such as
   * a workspace tab pane. Leaves route options alone; iOS draws nothing. Screens never set it.
   */
  readonly embedded?: boolean;
  /** A bar at the top of a sheet that is not a route (routed sheets are detected). */
  readonly sheet?: boolean;
  readonly backInSplitView?: {
    readonly accessibilityLabel: string;
    readonly icon: string;
    readonly separateBackground?: boolean;
    readonly onPress?: () => void;
  };
  readonly hideBottomBorder?: boolean;
  readonly trailing?: ReactNode;
  readonly matchSearchSurface?: boolean;
  readonly optionsVersion?: unknown;
}
