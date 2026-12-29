import { T, useLocaleDirection } from "gt-react";
import { type ReactNode } from "react";

import { useOwnerWindow } from "~/lib/ownerWindow";
import { cn } from "~/lib/utils";

import { isCodeSearchEscape } from "./files/fileEditorDismissal";
import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "./ui/sheet";
import { useCloseMobileSidebarOnOpen } from "./ui/sidebar";

export function RightPanelSheet(props: {
  animationDurationMs: number;
  children: ReactNode;
  open: boolean;
  onClose: () => void;
}) {
  // A thread pop-out's panel leaves the main window's sidebar alone.
  const inMainWindow = useOwnerWindow() === window;
  useCloseMobileSidebarOnOpen(props.open && inMainWindow);
  const direction = useLocaleDirection();
  return (
    <Sheet
      open={props.open}
      onOpenChange={(open, eventDetails) => {
        if (open) return;
        // Base UI's dismiss handler fires on held Esc repeats after a nested popup closes.
        if (
          eventDetails.reason === "escape-key" &&
          (eventDetails.event.repeat || isCodeSearchEscape(eventDetails.event))
        ) {
          return eventDetails.cancel();
        }
        props.onClose();
      }}
    >
      <SheetPopup
        transitionDurationMs={props.animationDurationMs}
        side="right"
        showCloseButton={false}
        keepMounted
        className="w-[min(42vw,28rem)] min-w-80 max-w-[28rem] max-[760px]:w-[min(88vw,24rem)] max-[760px]:min-w-0 wco:mt-(--workspace-topbar-height) wco:h-[calc(100%-var(--workspace-topbar-height))] wco:max-h-[calc(100%-var(--workspace-topbar-height))]"
      >
        <SheetHeader className="sr-only">
          <SheetTitle>
            <T>Workspace panel</T>
          </SheetTitle>
        </SheetHeader>
        {/* The panel is part of the shell, which stays left to right. */}
        <div className={cn("contents [direction:ltr]", direction === "rtl" && "bidi-auto")}>
          {props.children}
        </div>
      </SheetPopup>
    </Sheet>
  );
}
