import { Android, iOS, type HybridObject } from "nitro-core";
import type { ViewController } from "react-nitro-renderer/hybrids";

export * from "#nitro/T3UIKit";

/** A toggle in a sheet's filter menu. */
export interface SheetFilter {
  readonly id: string;
  readonly title: string;
  readonly on: boolean;
}

/** A row in {@linkcode T3UIKit.chooseOption}. */
export interface ChoiceOption {
  readonly title: string;
  readonly selected: boolean;
}

/** A button in {@linkcode T3UIKit.alert}: `default`, `cancel` or `destructive`. */
export interface AlertButton {
  readonly title: string;
  readonly style: string;
}

/** UIKit behavior React Nitro alpha.17 does not expose: sheets, keyboard dismissal, scroll edge effects. */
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

  /**
   * Presents `content` (with a React root already rendered into it) as a page sheet inside a
   * navigation controller: medium and large detents, a close button, a native search field and
   * a filter menu of `filters`; an empty placeholder or filter list leaves that control out.
   * One sheet at a time; presenting again replaces the callbacks.
   */
  presentSheet(
    content: ViewController,
    title: string,
    searchPlaceholder: string,
    filters: SheetFilter[],
    onSearchTextChanged: (text: string) => void,
    onFilterChanged: (id: string, on: boolean) => void,
    onDismiss: () => void,
  ): void;

  /** Replaces the open sheet's filter menu. */
  setSheetFilters(filters: SheetFilter[]): void;

  dismissSheet(): void;

  /**
   * Replaces the app's UITabBar with apps/mobile's phone tab bar: a glass capsule of icon tabs
   * (each labelled with its tab title for VoiceOver) and a glass compose circle beside it that
   * calls `onPress`.
   */
  installComposeTab(title: string, systemImage: string, onPress: () => void): void;

  /** Hides the floating tab bar while a tab has a screen pushed, like apps/mobile on a phone. */
  setComposeTabHidden(hidden: boolean): void;

  /** A native action sheet over the top view controller; resolves the chosen index, or -1. */
  chooseOption(title: string, options: ChoiceOption[]): Promise<number>;

  /** A native alert over the top view controller; resolves the tapped button's index. */
  alert(title: string, message: string, buttons: AlertButton[]): Promise<number>;

  /** The camera permission: `granted`, `denied`, `restricted` or `undetermined`. */
  cameraPermission(): string;

  /** Asks for the camera when undetermined; resolves whether it is granted. */
  requestCameraPermission(): Promise<boolean>;

  /**
   * A native alert with Cancel and one action (red when `destructive`); resolves whether the
   * action was chosen. An empty `actionTitle` shows a plain alert with only OK.
   */
  confirm(
    title: string,
    message: string,
    actionTitle: string,
    destructive: boolean,
  ): Promise<boolean>;

  /** The system share sheet for a link. */
  shareURL(url: string): void;

  /** An alert with a text field; resolves the text, or undefined when cancelled. */
  prompt(title: string, initialValue: string, confirmTitle: string): Promise<string | undefined>;

  /**
   * A sheet with an inline date and time picker starting at `initialIso`, no earlier than
   * `minimumIso`; resolves the chosen time as ISO 8601, or undefined when cancelled.
   */
  pickDate(
    title: string,
    confirmTitle: string,
    initialIso: string,
    minimumIso: string,
  ): Promise<string | undefined>;

  /**
   * apps/mobile's undo toast: a glass capsule with a checkmark, `message` and an `actionTitle`
   * button, above the top screen's bottom bars. Swiping it away calls `onDismiss`; one at a
   * time, so showing another replaces it without calling the old `onDismiss`.
   */
  showToast(
    message: string,
    actionTitle: string,
    onAction: () => void,
    onDismiss: () => void,
  ): void;

  /** Removes the toast, if any, without calling its callbacks. */
  hideToast(): void;

  /** A light impact haptic, like apps/mobile's on list actions. */
  impactHaptic(): void;
}
