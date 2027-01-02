import { isMacPlatform } from "@t3tools/shared/keybindings";
import { useRouter } from "@tanstack/react-router";
import { lazy, Suspense, useEffect } from "react";
import { flushSync } from "react-dom";

import { registerCommands } from "../../shortcuts/dispatcher";
import { createDoubleHoldGesture } from "./doubleHoldGesture";
import {
  closeShortcutSheet,
  holdShortcutSheet,
  keepShortcutSheet,
  useShortcutSheetStore,
} from "./shortcutSheetStore";

const LazyShortcutSheet = lazy(() =>
  import("./ShortcutSheet").then((module) => ({ default: module.ShortcutSheet })),
);

/** Tap Cmd (Ctrl on Windows and Linux), then press it again and hold, to see every shortcut. */
export function ShortcutSheetHost() {
  const router = useRouter();
  const input = useShortcutSheetStore((state) => state.input);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Listens for a modifier pressed on its own, which no keybinding can express.
  useEffect(() => {
    let releaseKeys: (() => void) | null = null;
    const gesture = createDoubleHoldGesture({
      modifier: isMacPlatform(navigator.platform) ? "metaKey" : "ctrlKey",
      onHold: () => {
        if (!holdShortcutSheet(router)) return false;
        // Focus stays behind the sheet, so Escape must not reach a terminal or stop a turn there.
        // Every other key goes on to run the shortcut it completes.
        releaseKeys = registerCommands(
          {},
          {
            capture: true,
            onKeyDown: (event) => {
              if (event.key !== "Escape") {
                // Closes the sheet first: a scope that takes the key hides it from the listener below.
                gesture.keyDown(event);
                return false;
              }
              event.preventDefault();
              event.stopImmediatePropagation();
              gesture.reset();
            },
          },
        );
        return true;
      },
      onRelease: () => {
        releaseKeys?.();
        releaseKeys = null;
        // On first use the sheet may still be loading. Opening after that would take focus mid-typing.
        if (document.querySelector("[data-shortcut-sheet]")) keepShortcutSheet();
        else closeShortcutSheet();
      },
      onCancel: () => {
        releaseKeys?.();
        releaseKeys = null;
        // Many shortcuts do nothing while a dialog is open, so it is gone before the next listener.
        flushSync(closeShortcutSheet);
      },
    });
    const onKeyDown = (event: KeyboardEvent) => {
      // The scope above takes Escape, whichever listener runs first.
      if (event.key === "Escape" && releaseKeys !== null) return;
      gesture.keyDown(event);
    };
    const onPointerDown = (event: PointerEvent) => {
      // A click in the sheet, such as on its search field, is not a click away from it.
      const inSheet =
        event.target instanceof Element && event.target.closest("[data-shortcut-sheet]") !== null;
      if (inSheet) gesture.release();
      else gesture.reset();
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", gesture.keyUp, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("blur", gesture.reset);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", gesture.keyUp, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("blur", gesture.reset);
      gesture.reset();
      closeShortcutSheet();
    };
  }, [router]);

  if (input === null) return null;
  return (
    <Suspense fallback={null}>
      <LazyShortcutSheet input={input} />
    </Suspense>
  );
}
