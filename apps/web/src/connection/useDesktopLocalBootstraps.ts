import { useAtomValue } from "@effect/atom-react";
import type { DesktopEnvironmentBootstrap } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { readDesktopSecondaryBootstraps } from "./desktopLocal";

/**
 * Reads secondary desktop bootstraps on mount and on window focus/visibility
 * instead of polling; unchanged snapshots return the same array reference.
 */
const desktopLocalBootstrapsAtom = Atom.make((get) => {
  const refresh = () => {
    get.setSelf(readDesktopSecondaryBootstraps());
  };
  const onVisibilityChange = () => {
    if (document.visibilityState === "visible") {
      refresh();
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("focus", refresh);
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }
  get.addFinalizer(() => {
    if (typeof window !== "undefined") {
      window.removeEventListener("focus", refresh);
    }
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
  });
  return readDesktopSecondaryBootstraps();
}).pipe(Atom.withLabel("desktop-local-bootstraps"));

export function useDesktopLocalBootstraps(): ReadonlyArray<DesktopEnvironmentBootstrap> {
  return useAtomValue(desktopLocalBootstrapsAtom);
}
