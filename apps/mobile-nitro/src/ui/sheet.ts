import { T3UIKit } from "app-t3uikit";

let native: T3UIKit | undefined;
let openSheets = 0;

/** Whether a `presentSheet` sheet is up. Plain state read on a key press, so nothing re-renders. */
export const isSheetOpen = () => openSheets > 0;

/** T3UIKit.presentSheet for a sheet over the current route, which stays the active one under it. */
export function presentSheet(...args: Parameters<T3UIKit["presentSheet"]>): void {
  const [content, title, searchPlaceholder, fitsContent, onSearch, onDismiss, onConfirm] = args;
  native ??= new T3UIKit();
  native.presentSheet(
    content,
    title,
    searchPlaceholder,
    fitsContent,
    onSearch,
    () => {
      openSheets -= 1;
      onDismiss();
    },
    onConfirm,
  );
  openSheets += 1;
}
