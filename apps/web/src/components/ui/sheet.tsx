import {
  Dialog as SheetPrimitive,
  DialogBackdrop as SheetBackdropPrimitive,
  DialogClose as SheetClosePrimitive,
  DialogContent as SheetContentPrimitive,
  DialogDescription as SheetDescriptionPrimitive,
  DialogTitle as SheetTitlePrimitive,
  type DialogOpenChangeReason,
} from "@ui-sdk/react/dialog";
import { useGT } from "gt-react";
import { XIcon } from "lucide-react";
import { use, useRef, useState, type CSSProperties, type ReactNode } from "react";

import { Button } from "~/components/ui/button";
import {
  ControlledOpenContext,
  DialogOpenSourceContext,
  renderRetainedPopup,
} from "~/components/ui/dialog";
import {
  CaptureActiveBeforeOpen,
  composeRefs,
  createFinalFocusTracker,
  defaultPortalContainer,
  definedProps,
  FinalFocusTrackerContext,
  toUiSdkInitialFocus,
  useCompatFinalFocus,
  withCompatChangeDetails,
  withDataSlot,
  type CompatChangeDetails,
  type CompatFinalFocus,
  type CompatInitialFocus,
  type UiSdkProps,
} from "~/components/ui/primitive";
import { cn } from "~/lib/utils";

type SheetProps = Omit<UiSdkProps<typeof SheetPrimitive>, "onOpenChange"> & {
  onOpenChange?:
    | ((open: boolean, details: CompatChangeDetails<DialogOpenChangeReason>) => void)
    | undefined;
};

function Sheet({ onOpenChange, container, ...props }: SheetProps) {
  const [finalFocusTracker] = useState(createFinalFocusTracker);
  const openSourceRef = useRef<string>("keyboard");
  return (
    <ControlledOpenContext value={props.open}>
      <DialogOpenSourceContext value={() => openSourceRef.current}>
        <FinalFocusTrackerContext value={finalFocusTracker}>
          <CaptureActiveBeforeOpen
            open={props.open ?? props.defaultOpen}
            tracker={finalFocusTracker}
          />
          <SheetPrimitive
            {...definedProps({
              ...props,
              container:
                container === undefined ? defaultPortalContainer() : (container ?? undefined),
            })}
            onOpenChange={(open, details) => {
              if (open) {
                finalFocusTracker.capture(
                  document.activeElement instanceof HTMLElement ? document.activeElement : null,
                );
                const isTouchEvent =
                  details.event !== undefined &&
                  "pointerType" in details.event &&
                  details.event.pointerType === "touch";
                openSourceRef.current = isTouchEvent ? "touch" : details.source;
              }
              onOpenChange?.(open, withCompatChangeDetails(details));
              if (!open && !details.canceled) {
                if (props.open !== undefined) {
                  finalFocusTracker.recordCloseRequest(details);
                } else {
                  finalFocusTracker.runOnClose(details);
                }
              }
            }}
          />
        </FinalFocusTrackerContext>
      </DialogOpenSourceContext>
    </ControlledOpenContext>
  );
}

function SheetPortal({ children }: { children?: ReactNode; keepMounted?: boolean }) {
  return <>{children}</>;
}

function SheetBackdrop({ className, render, ...props }: UiSdkProps<typeof SheetBackdropPrimitive>) {
  return (
    <SheetBackdropPrimitive
      className={cn(
        "fixed inset-0 z-(--z-sheet) bg-background/60 backdrop-blur-xs transition-all duration-200 data-ending-style:opacity-0 data-starting-style:opacity-0",
        className,
      )}
      render={withDataSlot("sheet-backdrop", render)}
      {...definedProps(props)}
    />
  );
}

type SheetPopupProps = Omit<
  UiSdkProps<typeof SheetContentPrimitive>,
  "initialFocus" | "finalFocus"
> & {
  showCloseButton?: boolean | undefined;
  keepMounted?: boolean | undefined;
  transitionDurationMs?: number | undefined;
  side?: "right" | "left" | "top" | "bottom" | undefined;
  variant?: "default" | "inset" | undefined;
  initialFocus?: CompatInitialFocus;
  finalFocus?: CompatFinalFocus;
};

function SheetPopup({
  className,
  children,
  showCloseButton = true,
  keepMounted = false,
  transitionDurationMs,
  side = "right",
  variant = "default",
  initialFocus,
  finalFocus,
  ref,
  style,
  render,
  "data-slot": dataSlot = "sheet-popup",
  ...props
}: SheetPopupProps & { "data-slot"?: string | undefined }) {
  const gt = useGT();
  const popupRef = useRef<HTMLDivElement | null>(null);
  const getOpenSource = use(DialogOpenSourceContext);
  const finalFocusTracker = use(FinalFocusTrackerContext);
  const transitionStyle =
    transitionDurationMs === undefined
      ? undefined
      : ({ transitionDuration: `${transitionDurationMs}ms` } satisfies CSSProperties);
  const instant = transitionDurationMs === 0;
  const resolvedFinalFocus = useCompatFinalFocus(finalFocus, finalFocusTracker);
  const defaultInitialFocus = () => {
    const popup = popupRef.current;
    const active = typeof document !== "undefined" ? document.activeElement : null;
    if (popup && active instanceof HTMLElement && active !== popup && popup.contains(active)) {
      return active;
    }
    return undefined;
  };
  const resolvedInitialFocus =
    (initialFocus !== undefined ? toUiSdkInitialFocus(initialFocus, getOpenSource) : undefined) ??
    defaultInitialFocus;

  const primitiveProps = definedProps({
    ...props,
    finalFocus: resolvedFinalFocus,
    keepMounted,
    style: transitionStyle || style ? { ...transitionStyle, ...style } : undefined,
  });

  return (
    <>
      <SheetBackdrop
        className={
          instant
            ? "transition-none! data-ending-style:opacity-100! data-starting-style:opacity-100!"
            : undefined
        }
        style={transitionStyle}
      />
      <SheetContentPrimitive
        ref={composeRefs(
          popupRef,
          (node) => {
            finalFocusTracker?.setPopup(node);
          },
          ref,
        )}
        className={cn(
          "fixed z-(--z-sheet) flex max-h-full min-h-0 min-w-0 flex-col bg-popover not-dark:bg-clip-padding text-popover-foreground shadow-lg/5 transition-[opacity,translate] duration-200 ease-in-out will-change-transform before:pointer-events-none before:absolute before:inset-0 before:shadow-[0_1px_--theme(--color-black/4%)] data-ending-style:opacity-0 data-starting-style:opacity-0 max-sm:before:hidden dark:before:shadow-[0_-1px_--theme(--color-white/6%)] [-webkit-app-region:no-drag]",
          side === "bottom" &&
            "inset-x-0 bottom-0 max-h-[calc(100dvh-3rem)] w-full border-t data-ending-style:translate-y-8 data-starting-style:translate-y-8",
          side === "top" &&
            "inset-x-0 top-0 max-h-[calc(100dvh-3rem)] w-full border-b data-ending-style:-translate-y-8 data-starting-style:-translate-y-8",
          side === "left" &&
            "inset-y-0 start-0 h-dvh w-[calc(100%-(--spacing(12)))] max-w-md border-e data-ending-style:-translate-x-8 data-starting-style:-translate-x-8",
          side === "right" &&
            "inset-y-0 end-0 h-dvh w-[calc(100%-(--spacing(12)))] max-w-md border-s data-ending-style:translate-x-8 data-starting-style:translate-x-8",
          variant === "inset" &&
            "before:hidden sm:rounded-2xl sm:border sm:before:rounded-[calc(var(--radius-2xl)-1px)] sm:**:data-[slot=sheet-footer]:rounded-b-[calc(var(--radius-2xl)-1px)]",
          variant === "inset" && (side === "top" || side === "bottom") && "sm:inset-x-4 sm:w-auto",
          variant === "inset" && side === "top" && "sm:top-4",
          variant === "inset" && side === "bottom" && "sm:bottom-4",
          variant === "inset" &&
            (side === "left" || side === "right") &&
            "sm:inset-y-4 sm:h-[calc(100dvh-2rem)]",
          variant === "inset" && side === "left" && "sm:start-4",
          variant === "inset" && side === "right" && "sm:end-4",
          instant &&
            "transition-none! will-change-auto! data-ending-style:translate-x-0! data-starting-style:translate-x-0! data-ending-style:translate-y-0! data-starting-style:translate-y-0! data-ending-style:opacity-100! data-starting-style:opacity-100!",
          className,
        )}
        render={
          keepMounted ? withDataSlot(dataSlot, render) : renderRetainedPopup(dataSlot, render)
        }
        initialFocus={resolvedInitialFocus}
        {...primitiveProps}
      >
        {children}
        {showCloseButton && (
          <SheetClosePrimitive
            aria-label={gt({ context: "button, closes the panel" })`Close`}
            className="absolute end-2 top-2"
            render={<Button size="icon" variant="ghost" />}
          >
            <XIcon />
          </SheetClosePrimitive>
        )}
      </SheetContentPrimitive>
    </>
  );
}

function SheetHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "flex flex-col gap-2 p-6 in-[[data-slot=sheet-popup]:has([data-slot=sheet-panel])]:pb-3 max-sm:pb-4",
        className,
      )}
      data-slot="sheet-header"
      {...props}
    />
  );
}

function SheetTitle({ className, ...props }: UiSdkProps<typeof SheetTitlePrimitive>) {
  return (
    <SheetTitlePrimitive
      className={cn("font-semibold text-xl leading-snug", className)}
      data-slot="sheet-title"
      {...definedProps(props)}
    />
  );
}

function SheetDescription({ className, ...props }: UiSdkProps<typeof SheetDescriptionPrimitive>) {
  return (
    <SheetDescriptionPrimitive
      className={cn("text-muted-foreground text-sm", className)}
      data-slot="sheet-description"
      {...definedProps(props)}
    />
  );
}

export {
  Sheet,
  SheetPortal,
  SheetBackdrop,
  SheetBackdrop as SheetOverlay,
  SheetPopup,
  SheetPopup as SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
};
