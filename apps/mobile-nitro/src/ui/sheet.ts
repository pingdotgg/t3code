import { T3UIKit } from "app-t3uikit";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../state/registry.ts";

let native: T3UIKit | undefined;

/** How many sheets are up; iOS stacks them. The command palette tracks its own. */
export const openSheetCountAtom = Atom.make(0).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:open-sheet-count"),
);

/**
 * T3UIKit.presentSheet for a sheet over the current route. The route does not change under it, so
 * this count is how the hardware shortcuts know that the thread is covered.
 */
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
      appAtomRegistry.update(openSheetCountAtom, (count) => count - 1);
      onDismiss();
    },
    onConfirm,
  );
  appAtomRegistry.update(openSheetCountAtom, (count) => count + 1);
}
