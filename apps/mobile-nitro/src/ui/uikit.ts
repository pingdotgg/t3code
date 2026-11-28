import { T3UIKit } from "app-t3uikit";

let native: T3UIKit | undefined;

export function dismissKeyboard(): void {
  native ??= new T3UIKit();
  native.dismiss();
}

/** See T3UIKit.hideFlippedScrollEdgeEffects; call once a flipped list is on screen. */
export function hideFlippedScrollEdgeEffects(): void {
  native ??= new T3UIKit();
  native.hideFlippedScrollEdgeEffects();
}

/** A native action sheet; resolves the chosen index, or -1. */
export function chooseOption(
  title: string,
  options: ReadonlyArray<{ readonly title: string; readonly selected: boolean }>,
): Promise<number> {
  native ??= new T3UIKit();
  return native.chooseOption(title, [...options]);
}

/** See T3UIKit.installComposeTab: the compose button that floats beside the tab bar. */
export function installComposeTab(title: string, systemImage: string, onPress: () => void): void {
  native ??= new T3UIKit();
  native.installComposeTab(title, systemImage, onPress);
}

export interface AlertAction {
  readonly title: string;
  readonly style?: "default" | "cancel" | "destructive";
}

/** A native alert, like apps/mobile's Dialog.alert; resolves the tapped action's index, or -1. */
export function showAlert(
  title: string,
  message: string,
  actions: ReadonlyArray<AlertAction> = [],
): Promise<number> {
  native ??= new T3UIKit();
  return native.alert(
    title,
    message,
    actions.map((action) => ({ title: action.title, style: action.style ?? "default" })),
  );
}

/** A Cancel/confirm alert, like apps/mobile's Dialog.confirm; resolves whether it was confirmed. */
export async function confirmAlert(input: {
  readonly title: string;
  readonly message: string;
  readonly confirmTitle: string;
  readonly destructive?: boolean;
}): Promise<boolean> {
  const index = await showAlert(input.title, input.message, [
    { title: "Cancel", style: "cancel" },
    { title: input.confirmTitle, style: input.destructive === true ? "destructive" : "default" },
  ]);
  return index === 1;
}

/** See T3UIKit.setComposeTabHidden: hides the floating tab bar while a tab has a screen pushed. */
export function setComposeTabHidden(hidden: boolean): void {
  native ??= new T3UIKit();
  native.setComposeTabHidden(hidden);
}

/** A native alert with Cancel and `actionTitle`; resolves whether the action was chosen. */
export function confirmAction(input: {
  readonly title: string;
  readonly message?: string;
  readonly actionTitle: string;
  readonly destructive?: boolean;
}): Promise<boolean> {
  native ??= new T3UIKit();
  return native.confirm(
    input.title,
    input.message ?? "",
    input.actionTitle,
    input.destructive === true,
  );
}

/** A native alert with only OK, for failures the person should read. */
export function showAlert(title: string, message: string): void {
  native ??= new T3UIKit();
  void native.confirm(title, message, "", false);
}

export function copyText(text: string): void {
  native ??= new T3UIKit();
  native.copyText(text);
}

/** The system share sheet for a link. */
export function shareUrl(url: string): void {
  native ??= new T3UIKit();
  native.shareURL(url);
}
