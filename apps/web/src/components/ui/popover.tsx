import { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import { useRef } from "react";

import { cn } from "~/lib/utils";

import { renderClosingPositioner } from "./closing-positioner";
import { OpenPopupRegistration, PopupActionsProvider, usePopupActionsRef } from "./open-popups";
import { usePortalContainer } from "./portal-container";

const supportsCssAnchor = typeof CSS !== "undefined" && CSS.supports?.("top", "anchor(top)");

const PopoverCreateHandle = PopoverPrimitive.createHandle;

function Popover<Payload = unknown>(props: PopoverPrimitive.Root.Props<Payload>) {
  const actionsRef = usePopupActionsRef(props.actionsRef);
  return (
    <PopupActionsProvider value={actionsRef}>
      <PopoverPrimitive.Root {...props} actionsRef={actionsRef} />
    </PopupActionsProvider>
  );
}

function PopoverTrigger({ className, children, ...props }: PopoverPrimitive.Trigger.Props) {
  return (
    <PopoverPrimitive.Trigger className={className} data-slot="popover-trigger" {...props}>
      {children}
    </PopoverPrimitive.Trigger>
  );
}

const popoverPopupWidthClassName = {
  auto: "",
  sm: "w-64",
  md: "w-80",
  lg: "w-96",
} as const;

const popoverViewportPaddingClassName = {
  default: "py-4 [--viewport-inline-padding:--spacing(4)]",
  compact: "py-2 [--viewport-inline-padding:--spacing(3)]",
  none: "rounded-[calc(var(--radius-lg)-1px)] py-0 [--viewport-inline-padding:0px]",
} as const;

function PopoverPopup({
  children,
  className,
  padding = "default",
  variant = "default",
  width = "auto",
  side = "bottom",
  align = "center",
  sideOffset = 4,
  alignOffset = 0,
  collisionAvoidance,
  tooltipStyle = false,
  layoutWhileClosed = false,
  keepMounted = false,
  container,
  anchor,
  scrollAnchor,
  touchBackdrop = false,
  ...props
}: PopoverPrimitive.Popup.Props & {
  padding?: keyof typeof popoverViewportPaddingClassName;
  variant?: "default" | "panel";
  side?: PopoverPrimitive.Positioner.Props["side"];
  align?: PopoverPrimitive.Positioner.Props["align"];
  sideOffset?: PopoverPrimitive.Positioner.Props["sideOffset"];
  alignOffset?: PopoverPrimitive.Positioner.Props["alignOffset"];
  collisionAvoidance?: PopoverPrimitive.Positioner.Props["collisionAvoidance"];
  tooltipStyle?: boolean;
  /** While `keepMounted` holds a closed popup, lay it out invisibly so opening only reveals it. */
  layoutWhileClosed?: boolean;
  keepMounted?: PopoverPrimitive.Portal.Props["keepMounted"];
  container?: PopoverPrimitive.Portal.Props["container"];
  anchor?: PopoverPrimitive.Positioner.Props["anchor"];
  scrollAnchor?: { element: HTMLElement; name: string } | undefined;
  width?: keyof typeof popoverPopupWidthClassName;
  touchBackdrop?: boolean;
}) {
  const portalContainer = usePortalContainer();
  // Viewport rekeys on close; persistent single-trigger forms need stable containers for drafts and submit
  // guards, and a popup laid out before it opens must not mount its content again.
  const Viewport = keepMounted || layoutWhileClosed ? "div" : PopoverPrimitive.Viewport;
  // Base UI repositions after a scroll has painted. The CSS anchor adds how far scrollAnchor moved since
  // the last measurement, which Base UI takes each time it calls sideOffset.
  const cssAnchor = supportsCssAnchor ? scrollAnchor : undefined;
  const positionerRef = useRef<HTMLDivElement>(null);
  const scrollAnchorTopRef = useRef(0);
  const trackedSideOffset: typeof sideOffset = cssAnchor
    ? (data) => {
        scrollAnchorTopRef.current = cssAnchor.element.getBoundingClientRect().top;
        return typeof sideOffset === "function" ? sideOffset(data) : sideOffset;
      }
    : sideOffset;
  // Written with the new position, because a style write between Base UI's measurements forces a layout.
  const commitScrollAnchor = cssAnchor
    ? () =>
        positionerRef.current?.style.setProperty(
          "--scroll-anchor-top",
          `${scrollAnchorTopRef.current}px`,
        )
    : undefined;
  return (
    <PopoverPrimitive.Portal container={container ?? portalContainer} keepMounted={keepMounted}>
      {/* A kept-mounted portal stays mounted while closed, so it cannot tell when it is open. */}
      {keepMounted ? null : <OpenPopupRegistration />}
      {touchBackdrop ? (
        // On touch, the backdrop consumes outside taps so closing cannot also activate the control beneath.
        <PopoverPrimitive.Backdrop
          className="fixed inset-0 z-[130] hidden pointer-coarse:block"
          data-slot="popover-backdrop"
        />
      ) : null}
      <PopoverPrimitive.Positioner
        ref={positionerRef}
        align={align}
        alignOffset={alignOffset}
        anchor={anchor}
        collisionAvoidance={collisionAvoidance}
        collisionPadding={variant === "panel" ? 0 : undefined}
        className={cn(
          "h-(--positioner-height) max-h-(--available-height) w-(--positioner-width) max-w-(--available-width) data-anchor-hidden:pointer-events-none data-anchor-hidden:opacity-0",
          layoutWhileClosed && "aria-hidden:[&_svg:not([tabindex])]:visible",
          // Kept-mounted positioners first paint at the window origin, so a transform transition slides them in from there.
          !keepMounted && !layoutWhileClosed && "transition-transform data-instant:transition-none",
          // Base UI places it during the popup's starting frame; only later moves may glide.
          layoutWhileClosed &&
            "not-has-[>[data-starting-style]]:transition-transform aria-hidden:transition-none data-instant:transition-none",
          // A panel opened as a popover joins the popover tier (50), so a resized preview
          // mini-player (47–49) never paints over it.
          variant === "panel"
            ? "z-50 w-[min(calc(var(--thread-details-panel-width)+--spacing(4)),calc(var(--anchor-width)---spacing(2)))] transition-[top] duration-150 ease-out data-instant:transition-[top] motion-reduce:transition-none motion-reduce:data-instant:transition-none"
            : "z-[130]",
          cssAnchor &&
            "top-[calc(anchor(top,var(--scroll-anchor-top,0px))-var(--scroll-anchor-top,0px))]!",
        )}
        data-slot="popover-positioner"
        // An absolute positioner cannot resolve an anchor inside a fixed sheet.
        positionMethod={cssAnchor ? "fixed" : undefined}
        style={cssAnchor && { positionAnchor: cssAnchor.name }}
        render={(positionerProps, state) =>
          renderClosingPositioner(
            // Visibility removes tab stops, and the opacity hides SVGs, whose visibility changes
            // force a fresh layout in Chromium.
            layoutWhileClosed && positionerProps.hidden
              ? {
                  ...positionerProps,
                  hidden: false,
                  "aria-hidden": true,
                  style: { ...positionerProps.style, visibility: "hidden", opacity: 0 },
                }
              : positionerProps,
            state,
            commitScrollAnchor,
          )
        }
        side={side}
        sideOffset={trackedSideOffset}
      >
        <PopoverPrimitive.Popup
          className={cn(
            "relative flex h-(--popup-height,auto) w-(--popup-width,auto) origin-(--transform-origin) rounded-lg text-popover-foreground outline-none transition-[width,height,scale,opacity] before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-lg)-1px)] before:shadow-[0_1px_--theme(--color-black/4%)] has-data-[slot=calendar]:rounded-xl has-data-[slot=calendar]:before:rounded-[calc(var(--radius-xl)-1px)] data-ending-style:scale-98 data-starting-style:scale-98 data-ending-style:opacity-0 data-starting-style:opacity-0 dark:before:shadow-[0_-1px_--theme(--color-white/6%)]",
            variant !== "panel" && "dropdown-glass",
            // Without it, Chromium re-snaps text after the scale-in at fractional zoom, so hovered rows jump a pixel.
            "will-change-[scale]",
            // Electron drag hit-testing ignores z-index; popups over a drag region would swallow hover.
            "[-webkit-app-region:no-drag]",
            tooltipStyle &&
              "w-fit rounded-md text-xs shadow-md/5 before:rounded-[calc(var(--radius-md)-1px)]",
            !tooltipStyle &&
              variant !== "panel" &&
              "shadow-[0_16px_40px_-18px_rgb(0_0_0/55%)] dark:shadow-[0_18px_44px_-18px_rgb(0_0_0/80%)]",
            width !== "auto" && ["max-w-[calc(100vw-2rem)]", popoverPopupWidthClassName[width]],
            variant === "panel" &&
              "w-full overflow-visible rounded-none border-0 bg-transparent shadow-none before:hidden [backdrop-filter:none] [-webkit-backdrop-filter:none]",
            className,
          )}
          data-slot="popover-popup"
          {...props}
        >
          <Viewport
            className={cn(
              "relative size-full max-h-(--available-height) overflow-clip px-(--viewport-inline-padding) has-data-[slot=calendar]:p-2 data-instant:transition-none **:data-current:data-ending-style:opacity-0 **:data-current:data-starting-style:opacity-0 **:data-previous:data-ending-style:opacity-0 **:data-previous:data-starting-style:opacity-0 **:data-current:w-[calc(var(--popup-width)-2*var(--viewport-inline-padding)-2px)] **:data-previous:w-[calc(var(--popup-width)-2*var(--viewport-inline-padding)-2px)] **:data-current:opacity-100 **:data-previous:opacity-100 **:data-current:transition-opacity **:data-previous:transition-opacity",
              tooltipStyle && padding === "default"
                ? "py-1 [--viewport-inline-padding:--spacing(2)]"
                : popoverViewportPaddingClassName[padding],
              !tooltipStyle && "not-data-transitioning:overflow-y-auto",
              variant === "panel" &&
                "overflow-visible py-2 [--viewport-inline-padding:--spacing(2)]",
            )}
            data-slot="popover-viewport"
          >
            {children}
          </Viewport>
        </PopoverPrimitive.Popup>
      </PopoverPrimitive.Positioner>
    </PopoverPrimitive.Portal>
  );
}

function PopoverClose({ ...props }: PopoverPrimitive.Close.Props) {
  return <PopoverPrimitive.Close data-slot="popover-close" {...props} />;
}

function PopoverTitle({ className, ...props }: PopoverPrimitive.Title.Props) {
  return (
    <PopoverPrimitive.Title
      className={cn("font-semibold text-sm leading-none", className)}
      data-slot="popover-title"
      {...props}
    />
  );
}

export {
  PopoverCreateHandle,
  Popover,
  PopoverTrigger,
  PopoverPopup,
  PopoverPopup as PopoverContent,
  PopoverTitle,
  PopoverClose,
};
