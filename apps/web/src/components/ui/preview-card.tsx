import {
  createHoverCardController,
  HoverCard as HoverCardPrimitive,
  HoverCardContent as HoverCardContentPrimitive,
  HoverCardTrigger as HoverCardTriggerPrimitive,
} from "@ui-sdk/react/hover-card";
import {
  createContext,
  use,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type RefObject,
} from "react";

import {
  composeRefs,
  defaultPortalContainer,
  definedProps,
  isElementClippedByScrollAncestor,
  withDataSlot,
  withPopupTriggerAttrs,
  type UiSdkProps,
} from "~/components/ui/primitive";
import { cn } from "~/lib/utils";

const PreviewCardTriggerElementContext = createContext<RefObject<HTMLElement | null> | null>(null);

interface PreviewCardActions {
  close: () => void;
  unmount: () => void;
}

type PreviewCardProps = UiSdkProps<typeof HoverCardPrimitive> & {
  actionsRef?: RefObject<PreviewCardActions | null> | undefined;
};

function PreviewCard({ actionsRef, controller: controllerProp, ...props }: PreviewCardProps) {
  const [localController] = useState(() => createHoverCardController());
  const controller = controllerProp ?? localController;
  const triggerElRef = useRef<HTMLElement | null>(null);

  useImperativeHandle(
    actionsRef,
    () => ({
      close: () => {
        controller.close();
      },
      unmount: () => {
        controller.close();
      },
    }),
    [controller],
  );

  return (
    <PreviewCardTriggerElementContext value={triggerElRef}>
      <HoverCardPrimitive controller={controller} {...definedProps(props)} />
    </PreviewCardTriggerElementContext>
  );
}

function PreviewCardTrigger({
  delay: _delay,
  closeDelay: _closeDelay,
  ref,
  render,
  ...props
}: UiSdkProps<typeof HoverCardTriggerPrimitive> & {
  delay?: number | undefined;
  closeDelay?: number | undefined;
}) {
  const triggerElRef = use(PreviewCardTriggerElementContext);
  return (
    <HoverCardTriggerPrimitive
      ref={composeRefs(triggerElRef ?? undefined, ref)}
      render={withPopupTriggerAttrs("preview-card-trigger", render)}
      {...definedProps(props)}
    />
  );
}

function PreviewCardAnchorVisibilitySync({
  popupRef,
  anchor,
}: {
  popupRef: RefObject<HTMLDivElement | null>;
  anchor: UiSdkProps<typeof HoverCardContentPrimitive>["anchor"];
}) {
  const triggerRef = use(PreviewCardTriggerElementContext);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- toggles data-anchor-hidden on the open preview card when its anchor scrolls out of a clipping scroll container
  useEffect(() => {
    const resolveAnchorEl = (): Element | null => {
      if (anchor instanceof Element) return anchor;
      if (typeof anchor === "string") return document.querySelector(anchor);
      return anchor == null ? (triggerRef?.current ?? null) : null;
    };
    const update = () => {
      const popup = popupRef.current;
      if (!popup) return;
      const anchorEl = resolveAnchorEl();
      if (!anchorEl) {
        popup.removeAttribute("data-anchor-hidden");
        return;
      }
      popup.toggleAttribute("data-anchor-hidden", isElementClippedByScrollAncestor(anchorEl));
    };
    update();
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [anchor, popupRef, triggerRef]);
  return null;
}

function PreviewCardPopup({
  className,
  align = "start",
  side = "top",
  sideOffset = 6,
  anchor,
  container,
  ref,
  render,
  children,
  ...props
}: UiSdkProps<typeof HoverCardContentPrimitive>) {
  const popupRef = useRef<HTMLDivElement | null>(null);
  return (
    <HoverCardContentPrimitive
      ref={composeRefs(popupRef, ref)}
      align={align}
      className={cn(
        "max-w-(--available-width) origin-(--transform-origin) rounded-lg border bg-popover text-popover-foreground shadow-lg outline-none transition-[scale,opacity] data-anchor-hidden:pointer-events-none data-anchor-hidden:opacity-0 data-ending-style:scale-98 data-starting-style:scale-98 data-ending-style:opacity-0 data-starting-style:opacity-0",
        className,
      )}
      render={withDataSlot("preview-card-popup", render)}
      side={side}
      sideOffset={sideOffset}
      {...definedProps({ ...props, anchor, container: container ?? defaultPortalContainer() })}
    >
      <PreviewCardAnchorVisibilitySync popupRef={popupRef} anchor={anchor} />
      {children}
    </HoverCardContentPrimitive>
  );
}

export { PreviewCard, PreviewCardPopup, PreviewCardTrigger, type PreviewCardActions };
