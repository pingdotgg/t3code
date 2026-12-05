import { T } from "gt-react";
import { type ReactNode } from "react";

import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "./ui/sheet";

export function RightPanelSheet(props: {
  animationDurationMs: number;
  children: ReactNode;
  open: boolean;
  onClose: () => void;
}) {
  return (
    <>
      <div className="contents" data-right-panel-surface-overlays="" />
      <Sheet
        open={props.open}
        container={null}
        persistentElements={["[data-right-panel-surface-overlays]"]}
        onOpenChange={(open, eventDetails) => {
          if (open) return;
          // Held Esc repeats after a nested popup closes should not dismiss the sheet.
          if (
            eventDetails.reason === "escape-key" &&
            "repeat" in eventDetails.event &&
            eventDetails.event.repeat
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
          inline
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
    </>
  );
}
