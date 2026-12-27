// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro

import type { DesktopWindowButtonLayout } from "@t3tools/contracts/ipc";
import { useGT } from "gt-react";
import { CopyIcon, MinusIcon, SquareIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { Button } from "../ui/button";

export function DesktopWindowControls({ popout }: { popout?: string }) {
  const view = useOwnerWindow();
  const [layout] = useState(() => window.desktopBridge?.getWindowChrome?.().buttonLayout);
  const [maximized, setMaximized] = useState(false);
  const [fullscreen, setFullscreen] = useState(() =>
    Boolean(layout && !popout && window.desktopBridge?.getWindowFullscreenState?.()),
  );
  const gt = useGT();
  const control = window.desktopBridge?.runWindowControl;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Hyprland resizes maximized clients without sending Electron maximize events.
  useEffect(() => {
    if (!layout || !control) return;
    let timer: number | undefined;
    let disposed = false;
    const refresh = () => {
      view.clearTimeout(timer);
      timer = view.setTimeout(() => {
        void control("isMaximized", popout).then((value) => {
          if (!disposed && value !== null) setMaximized(value);
        });
      }, 120);
    };
    const unsubscribe = window.desktopBridge?.onWindowFullscreenStateChange?.(
      setFullscreen,
      popout,
    );
    refresh();
    view.addEventListener("resize", refresh);
    view.addEventListener("focus", refresh);
    return () => {
      disposed = true;
      unsubscribe?.();
      view.clearTimeout(timer);
      view.removeEventListener("resize", refresh);
      view.removeEventListener("focus", refresh);
    };
  }, [layout, control, popout, view]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Each pop-out owns its own title bar insets and full-screen state.
  useEffect(() => {
    if (!layout || !control || fullscreen) return;
    const body = view.document.body;
    body.classList.add("linux-window-controls");
    body.style.setProperty("--window-buttons-left", `${layout.left.length * 2}rem`);
    body.style.setProperty("--window-buttons-right", `${layout.right.length * 2}rem`);
    if (popout && layout.left.length) body.toggleAttribute("data-popout-window-buttons", true);
    return () => {
      body.classList.remove("linux-window-controls");
      body.style.removeProperty("--window-buttons-left");
      body.style.removeProperty("--window-buttons-right");
      body.removeAttribute("data-popout-window-buttons");
    };
  }, [layout, control, fullscreen, popout, view]);

  if (!layout || !control || fullscreen) return null;
  const icons = { minimize: MinusIcon, maximize: maximized ? CopyIcon : SquareIcon, close: XIcon };
  const labels = {
    minimize: gt`Minimize window`,
    maximize: maximized ? gt`Restore window` : gt`Maximize window`,
    close: gt`Close window`,
  };
  const buttons = (side: keyof DesktopWindowButtonLayout) => {
    if (!layout[side].length) return null;
    return (
      <div
        dir="ltr"
        className={`fixed top-0 z-[60] flex h-(--workspace-topbar-height) items-center ${side === "left" ? "left-2" : "right-2"}`}
      >
        {layout[side].map((button) => {
          const Icon = icons[button];
          return (
            <div
              key={button}
              className="flex size-8 items-center justify-center [-webkit-app-region:no-drag]"
            >
              <Button
                size="icon-sm-pill"
                variant={button === "close" ? "ghost-destructive" : "ghost"}
                aria-label={labels[button]}
                onClick={() => void control(button, popout)}
              >
                <Icon className="size-3.5" />
              </Button>
            </div>
          );
        })}
      </div>
    );
  };
  return (
    <>
      {buttons("left")}
      {buttons("right")}
    </>
  );
}
