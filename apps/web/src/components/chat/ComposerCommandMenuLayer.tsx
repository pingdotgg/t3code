import { type ReactNode, useDeferredValue, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import { observeResize } from "~/lib/observeResize";
import { usePortalContainer } from "../ui/portal-container";

type ComposerCommandMenuPosition = {
  bottom: number;
  left: number;
  maxHeight: number;
  width: number;
};

function composerCommandMenuPositionsEqual(
  a: ComposerCommandMenuPosition,
  b: ComposerCommandMenuPosition,
): boolean {
  return (
    a.bottom === b.bottom && a.left === b.left && a.maxHeight === b.maxHeight && a.width === b.width
  );
}

// The variable can hold max(...env(...)), which only a laid-out element resolves to pixels.
function workspaceTopBarHeightPx(): number {
  const probe = document.createElement("div");
  probe.style.cssText = "position:fixed;visibility:hidden;height:var(--workspace-topbar-height)";
  document.body.append(probe);
  const height = probe.getBoundingClientRect().height;
  probe.remove();
  return height;
}

/** Mounts the layer one deferred render after `open` turns true, so the keystroke that opened it paints first. */
export function DeferredComposerCommandMenuLayer({
  open,
  ...props
}: Parameters<typeof ComposerCommandMenuLayer>[0] & { open: boolean }) {
  const mounted = useDeferredValue(open, false);
  return open && mounted ? <ComposerCommandMenuLayer {...props} /> : null;
}

export function ComposerCommandMenuLayer(props: {
  anchor: HTMLElement | null;
  children: ReactNode;
  /** Keeps the 96px floor past the window top: the stash then loses its header, not its entries. */
  canOverflowTop?: boolean;
  /** Stops the layer under the workspace top bar instead of 24px from the window top. */
  clearTopBar?: boolean;
  /** A side chat's layer is tagged so its keys stay in its pane. */
  inSideChatPane?: boolean;
}) {
  const { anchor, canOverflowTop = false, clearTopBar = false } = props;
  const [position, setPosition] = useState<ComposerCommandMenuPosition | null>(null);
  const portalContainer = usePortalContainer();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- positions the menu from the composer's DOM rect, tracking window resize, scroll and ancestor resizes
  useLayoutEffect(() => {
    if (!anchor) return;
    // A thread pop-out shows the composer in another window than the one running this code.
    const view = anchor.ownerDocument.defaultView ?? window;

    let topInset = 24;
    const measureTopInset = () => {
      topInset = clearTopBar ? workspaceTopBarHeightPx() : 24;
    };
    measureTopInset();

    const updatePosition = () => {
      const form = anchor.closest<HTMLElement>('[data-chat-composer-form="true"]');
      const mainSurface = form?.querySelector<HTMLElement>(
        '[data-chat-composer-main-surface="true"]',
      );
      const rect = (mainSurface ?? form ?? anchor).getBoundingClientRect();
      const rootFontSizePx =
        Number.parseFloat(view.getComputedStyle(view.document.documentElement).fontSize) || 16;
      const drawerInsetRem = Number.parseFloat(
        view.getComputedStyle(form ?? anchor).getPropertyValue("--chat-composer-drawer-inset"),
      );
      const drawerInset = drawerInsetRem * rootFontSizePx;
      const width = rect.width - drawerInset * 2;
      if (width <= 0) {
        setPosition(null);
        return;
      }
      const composerOverlap = rootFontSizePx + 1;
      const spaceAbove = rect.top + composerOverlap;
<<<<<<< HEAD
      const bottom = window.innerHeight - spaceAbove;
      const floorHeight = Math.max(96, spaceAbove - topInset);
      const maxHeight = canOverflowTop ? floorHeight : Math.min(floorHeight, window.innerHeight);
||||||| 163c174803
      const bottom = window.innerHeight - spaceAbove;
      const floorHeight = Math.max(96, spaceAbove - 24);
      const maxHeight = canOverflowTop ? floorHeight : Math.min(floorHeight, window.innerHeight);
=======
      const bottom = view.innerHeight - spaceAbove;
      const floorHeight = Math.max(96, spaceAbove - 24);
      const maxHeight = canOverflowTop ? floorHeight : Math.min(floorHeight, view.innerHeight);
>>>>>>> 48308f146c
      const next = {
        // With too little room above, the menu slides down over the composer instead of past the window top.
        bottom: canOverflowTop ? bottom : Math.min(bottom, view.innerHeight - maxHeight),
        left: rect.left + drawerInset,
        maxHeight,
        width,
      };
      setPosition((current) =>
        current && composerCommandMenuPositionsEqual(current, next) ? current : next,
      );
    };

    const onResize = () => {
      measureTopInset();
      updatePosition();
    };

    updatePosition();
<<<<<<< HEAD
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", updatePosition, true);
||||||| 163c174803
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
=======
    view.addEventListener("resize", updatePosition);
    view.addEventListener("scroll", updatePosition, true);
>>>>>>> 48308f146c

    const observed: Element[] = [anchor];
    for (let element = anchor.parentElement; element; element = element.parentElement) {
      observed.push(element);
    }
    const stopObserving = observeResize(observed, updatePosition);

    return () => {
      stopObserving();
<<<<<<< HEAD
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", updatePosition, true);
||||||| 163c174803
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
=======
      view.removeEventListener("resize", updatePosition);
      view.removeEventListener("scroll", updatePosition, true);
>>>>>>> 48308f146c
    };
  }, [anchor, canOverflowTop, clearTopBar]);

  if (!anchor || !position) return null;

  return createPortal(
    <div
      className="pointer-events-auto fixed z-50 flex flex-col"
      data-composer-drawer-layer="true"
      data-side-chat-pane-layer={props.inSideChatPane ? "true" : undefined}
      style={{
        bottom: position.bottom,
        left: position.left,
        maxHeight: position.maxHeight,
        width: position.width,
      }}
    >
      {props.children}
    </div>,
    portalContainer ?? document.body,
  );
}
