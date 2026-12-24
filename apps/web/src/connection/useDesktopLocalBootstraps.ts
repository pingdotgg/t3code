import { useAtomValue } from "@effect/atom-react";
import type { DesktopEnvironmentBootstrap } from "@t3tools/contracts/ipc";
import * as Atom from "effect/reactivity/Atom";

import { readDesktopSecondaryBootstraps } from "./desktopLocal";

const DESKTOP_LOCAL_BOOTSTRAP_POLL_MS = 2_000;

/**
 * The bridge exposes no change event, so this re-reads on an interval while
 * anything reads it; failed reads retain the latest successful snapshot, while
 * a successful empty read clears it. The reader returns the same array while
 * nothing changed, so an unchanged poll notifies no one.
 */
const desktopLocalBootstrapsAtom = Atom.make((get) => {
  const isHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";
  let interval: ReturnType<typeof setInterval> | undefined;
  const start = () => {
    if (interval !== undefined || isHidden()) return;
    interval = setInterval(
      () => get.setSelf(readDesktopSecondaryBootstraps()),
      DESKTOP_LOCAL_BOOTSTRAP_POLL_MS,
    );
  };
  const stop = () => {
    if (interval === undefined) return;
    clearInterval(interval);
    interval = undefined;
  };
  const onVisibilityChange = () => {
    if (isHidden()) {
      stop();
    } else {
      get.setSelf(readDesktopSecondaryBootstraps());
      start();
    }
  };
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }
  start();
  get.addFinalizer(() => {
    stop();
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
  });
  return readDesktopSecondaryBootstraps();
}).pipe(Atom.withLabel("desktop-local-bootstraps"));

export function useDesktopLocalBootstraps(): ReadonlyArray<DesktopEnvironmentBootstrap> {
  return useAtomValue(desktopLocalBootstrapsAtom);
}
