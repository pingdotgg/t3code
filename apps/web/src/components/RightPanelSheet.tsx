import { T } from "gt-react";
import { type ReactNode } from "react";

import { isElementOfAnyWindow, useOwnerWindow } from "~/lib/ownerWindow";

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
  return (
    <Sheet
      open={props.open}
      onOpenChange={(open, eventDetails) => {
        if (open) return;
        if (eventDetails.reason === "escape-key") {
          // Base UI's dismiss handler fires on held Esc repeats after a nested popup closes.
          if (eventDetails.event.repeat) return eventDetails.cancel();
          // An Escape used in the code's search box closed the search. The code text marks every
          // Escape as used, even with nothing to close, so that alone must not keep the sheet open.
          const [source = null] = eventDetails.event.composedPath();
          const inSearch = isElementOfAnyWindow(source) && source.closest("[data-search-panel]");
          if (eventDetails.event.defaultPrevented && inSearch) return eventDetails.cancel();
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
        {props.children}
      </SheetPopup>
    </Sheet>
  );
}
