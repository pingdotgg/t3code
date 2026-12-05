import {
  ScrollArea as ScrollAreaPrimitive,
  ScrollAreaContent as ScrollAreaContentPrimitive,
  ScrollAreaCorner as ScrollAreaCornerPrimitive,
  ScrollAreaScrollbar as ScrollAreaScrollbarPrimitive,
  ScrollAreaThumb as ScrollAreaThumbPrimitive,
  ScrollAreaViewport as ScrollAreaViewportPrimitive,
} from "@ui-sdk/react/scroll-area";

import { definedProps, type UiSdkProps } from "~/components/ui/primitive";
import { cn } from "~/lib/utils";

function getVirtualizedScrollFadeClassName({ top, bottom }: { top: boolean; bottom: boolean }) {
  if (!top && !bottom) return undefined;

  return cn(
    "virtualized-scroll-fade [--fade-size:1.5rem]",
    top &&
      bottom &&
      "[--virtualized-scroll-fade-mask:linear-gradient(to_bottom,transparent,black_var(--fade-size),black_calc(100%-var(--fade-size)),transparent)]",
    top &&
      !bottom &&
      "[--virtualized-scroll-fade-mask:linear-gradient(to_bottom,transparent,black_var(--fade-size))]",
    !top &&
      bottom &&
      "[--virtualized-scroll-fade-mask:linear-gradient(to_bottom,black_calc(100%-var(--fade-size)),transparent)]",
  );
}

function ScrollArea({
  className,
  children,
  scrollFade = false,
  scrollFadePadding = true,
  scrollbarGutter = false,
  hideScrollbars = false,
  chainVerticalScroll = false,
  observeContent = false,
  radius = "inherit",
  viewportTabIndex,
  focusRing = true,
  ...props
}: UiSdkProps<typeof ScrollAreaPrimitive> & {
  scrollFade?: boolean | undefined;
  scrollFadePadding?: boolean | undefined;
  scrollbarGutter?: boolean | undefined;
  hideScrollbars?: boolean | undefined;
  chainVerticalScroll?: boolean | undefined;
  observeContent?: boolean | undefined;
  radius?: "inherit" | "none" | undefined;
  viewportTabIndex?: number | undefined;
  /**
   * Off for a pane whose own contents take the keys, where a ring would only outline the
   * whole pane, clipped at its edges. Such a pane is then no Tab stop either, so Tab never
   * lands on something it cannot show; a click still focuses it.
   */
  focusRing?: boolean | undefined;
}) {
  return (
    <ScrollAreaPrimitive
      className={cn(
        "relative flex flex-col size-full max-h-[inherit] min-h-0 overflow-hidden",
        radius === "none" ? "rounded-none" : "rounded-[inherit]",
        className,
      )}
      {...definedProps(props)}
    >
      <ScrollAreaViewportPrimitive
        {...(viewportTabIndex === undefined
          ? focusRing
            ? { tabIndex: 0 }
            : { tabIndex: -1 }
          : { tabIndex: viewportTabIndex })}
        className={cn(
          "min-h-0 flex-1 h-full max-h-[inherit] overflow-auto overscroll-contain rounded-[inherit] outline-none data-[overflow-x]:overscroll-x-contain",
          focusRing &&
            "transition-shadow focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
          chainVerticalScroll && "overscroll-y-auto",
          scrollFade &&
            "[--scroll-area-overflow-y-start:inherit] [--scroll-area-overflow-y-end:inherit] [--scroll-area-overflow-x-start:inherit] [--scroll-area-overflow-x-end:inherit] mask-t-from-[calc(100%-min(var(--fade-size),var(--scroll-area-overflow-y-start)))] mask-b-from-[calc(100%-min(var(--fade-size),var(--scroll-area-overflow-y-end)))] mask-l-from-[calc(100%-min(var(--fade-size),var(--scroll-area-overflow-x-start)))] mask-r-from-[calc(100%-min(var(--fade-size),var(--scroll-area-overflow-x-end)))] focus-visible:mask-none [--fade-size:1.5rem]",
          scrollFade && scrollFadePadding && "scroll-p-[var(--fade-size)]",
          scrollFade && !scrollFadePadding && "has-focus-visible:mask-none",
          scrollbarGutter && "scrollbar-gutter-stable",
          hideScrollbars &&
            "[-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
        )}
        data-slot="scroll-area-viewport"
      >
        {observeContent ? (
          <ScrollAreaContentPrimitive className="min-w-0!" style={{ minWidth: 0 }}>
            {children}
          </ScrollAreaContentPrimitive>
        ) : (
          children
        )}
      </ScrollAreaViewportPrimitive>
      {!hideScrollbars && (
        <>
          <ScrollBar orientation="vertical" />
          <ScrollBar orientation="horizontal" />
          <ScrollAreaCornerPrimitive data-slot="scroll-area-corner" />
        </>
      )}
    </ScrollAreaPrimitive>
  );
}

function ScrollBar({
  className,
  orientation = "vertical",
  ...props
}: UiSdkProps<typeof ScrollAreaScrollbarPrimitive>) {
  return (
    <ScrollAreaScrollbarPrimitive
      className={cn(
        "m-1 flex opacity-0 transition-opacity delay-300 data-[orientation=horizontal]:h-1.5 data-[orientation=vertical]:w-1.5 data-[orientation=horizontal]:flex-col data-hovering:opacity-100 data-scrolling:opacity-100 data-visible:opacity-100 data-hovering:delay-0 data-scrolling:delay-0 data-visible:delay-0 data-hovering:duration-100 data-scrolling:duration-100 data-visible:duration-100",
        className,
      )}
      data-slot="scroll-area-scrollbar"
      orientation={orientation}
      {...definedProps(props)}
    >
      <ScrollAreaThumbPrimitive
        className="relative flex-1 rounded-full bg-[var(--app-scrollbar-thumb)] transition-colors hover:bg-[var(--app-scrollbar-thumb-hover)]"
        data-slot="scroll-area-thumb"
      />
    </ScrollAreaScrollbarPrimitive>
  );
}

export { ScrollArea, ScrollBar, getVirtualizedScrollFadeClassName };
