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
  /** Replaces the sheet's own first focus. Return false after placing focus elsewhere. */
  initialFocus?: (() => boolean) | undefined;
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
        if (eventDetails.reason === "escape-key" && isCodeSearchEscape(eventDetails.event)) {
          return eventDetails.cancel();
        }
        // Some IMEs cancel composition with an Escape that reports keyCode 229.
        if (
          eventDetails.reason === "escape-key" &&
          (eventDetails.event.isComposing || eventDetails.event.keyCode === 229)
        ) {
          return eventDetails.cancel();
        }
        props.onClose();
      }}
    >
      <SheetPopup
        transitionDurationMs={props.animationDurationMs}
        side="right"
        initialFocus={props.initialFocus}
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
