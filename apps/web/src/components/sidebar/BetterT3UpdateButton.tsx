import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { installBetterT3Update, useBetterT3Update } from "../../state/betterT3Update";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SidebarMenuItem, useSidebarStatusPopupPlacement } from "../ui/sidebar";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { BetterT3ReleaseNotes } from "./SidebarUpdateReleaseNotes";

const CELLS = [1, 6, 11];

/** The cells of the Better T3 icon in the text color, at the size of the other sidebar icons. */
function BetterT3Glyph() {
  return (
    <svg aria-hidden className="size-4" fill="currentColor" viewBox="0 0 16 16">
      {CELLS.flatMap((y) =>
        CELLS.map((x) => <rect key={`${x} ${y}`} height="4" rx=".8" width="4" x={x} y={y} />),
      )}
    </svg>
  );
}

/** Shown while a Better T3 build waits for the person to step away. Pressing it installs it now. */
export function BetterT3UpdateButton() {
  const gt = useGT();
  const messages = useMessages();
  const placement = useSidebarStatusPopupPlacement();
  const ready = useBetterT3Update(null)?.ready ?? null;
  const [open, setOpen] = useState(false);
  const [isInstalling, setIsInstalling] = useState(false);
  if (!ready && !isInstalling) return null;

  const install = async () => {
    if (isInstalling) return;
    setOpen(false);
    setIsInstalling(true);
    try {
      await installBetterT3Update();
    } catch (error) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update Better T3`,
          description: thrownErrorMessage(error, messages) ?? gt`Install failed.`,
        }),
      );
    }
    setIsInstalling(false);
  };

  return (
    <SidebarMenuItem
      data-sidebar-update=""
      className="ms-auto shrink-0 [[data-sidebar-update]+&]:ms-0"
    >
      <Popover
        open={open && ready !== null && !isInstalling}
        onOpenChange={(next, details) => {
          // A press installs, so it never toggles the popup.
          if (details.reason === "trigger-press") details.cancel();
          else setOpen(next);
        }}
      >
        <PopoverTrigger
          closeDelay={150}
          openOnHover
          render={
            <button
              type="button"
              aria-label={isInstalling ? gt`Updating Better T3…` : gt`Update Better T3`}
              aria-disabled={isInstalling || undefined}
              className={cn(
                "inline-flex size-8 items-center justify-center rounded-full bg-sidebar-control-surface text-sidebar-foreground outline-hidden ring-ring transition-colors focus-visible:ring-2 focus-visible:ring-inset",
                isInstalling ? "cursor-not-allowed" : "cursor-pointer hover:bg-sidebar-row-hover",
              )}
              onClick={() => void install()}
              onFocus={(event) => {
                if (event.currentTarget.matches(":focus-visible")) setOpen(true);
              }}
            />
          }
        >
          {isInstalling ? <Spinner size="md" /> : <BetterT3Glyph />}
        </PopoverTrigger>
        {ready ? (
          <PopoverPopup
            {...placement}
            aria-label={gt`Better T3 update`}
            initialFocus={false}
            tooltipStyle
          >
            <BetterT3ReleaseNotes
              className="max-h-[calc(var(--available-height)-0.5rem)] w-fit max-w-[min(24rem,calc(100vw-2rem))] overflow-y-auto px-1 pb-1"
              description={gt`Click to reload. Your agents keep running.`}
              details={ready}
              shell={window.desktopBridge}
              title={gt`Better T3 update ready`}
            />
          </PopoverPopup>
        ) : null}
      </Popover>
    </SidebarMenuItem>
  );
}
