import { T } from "gt-react";
import { type ReactNode, use, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { HiddenThreadContext } from "../components/chat/backgroundThread";
import { Button } from "../components/ui/button";
import { Empty, EmptyContent, EmptyHeader, EmptyTitle } from "../components/ui/empty";
import { useOwnerWindow } from "../lib/ownerWindow";
import { useReturnToMainWindow } from "../threadPopoutActions";

import { connectBrowserSurfaceFocus } from "./browserSurfaceFocus";
import {
  acquireBrowserSurface,
  browserSurfaceElementId,
  useBrowserSurfaceStore,
} from "./browserSurfaceStore";
import { observeResize } from "../lib/observeResize";

interface BrowserSurfaceSlotProps {
  readonly tabId: string;
  readonly visible: boolean;
  readonly cornerRadius?: number;
  readonly zIndex?: number;
  readonly layoutVersion?: string | number;
  readonly className?: string;
  readonly fitSourceContent?: boolean;
  /** Page overlays (find bar, agent cursor) that must paint above the webview. */
  readonly children?: ReactNode;
}

/**
 * Where a desktop-hosted browser page shows. The page is a webview in the main window, and
 * Electron destroys a webview that moves to another document, so a thread pop-out offers the
 * way back to it instead. Only that explicit action moves the thread.
 */
export function BrowserSurfaceSlot(props: BrowserSurfaceSlotProps) {
  return useOwnerWindow() === window ? (
    <MainWindowBrowserSurfaceSlot {...props} />
  ) : (
    <BrowserInMainWindow className={props.className} />
  );
}

function BrowserInMainWindow({ className }: { readonly className?: string | undefined }) {
  const returnToMainWindow = useReturnToMainWindow();
  return (
    <Empty className={className}>
      <EmptyHeader>
        <EmptyTitle>
          <T>This browser tab is in the main window</T>
        </EmptyTitle>
      </EmptyHeader>
      <EmptyContent>
        <Button size="sm" variant="outline" onClick={() => returnToMainWindow?.()}>
          <T>Return to main window to view browser</T>
        </Button>
      </EmptyContent>
    </Empty>
  );
}

/** The page paints outside the workspace card, so it rounds the card corners it fills itself. */
function workspaceCardCornerRadius(slot: Element): number | string {
  const card = slot.closest("[data-workspace-card]");
  if (!card) return 0;
  const cardRect = card.getBoundingClientRect();
  const rect = slot.getBoundingClientRect();
  if (Math.abs(cardRect.bottom - rect.bottom) > 1) return 0;
  const style = getComputedStyle(card);
  const right = Math.abs(cardRect.right - rect.right) <= 1 ? style.borderBottomRightRadius : "0px";
  const left = Math.abs(cardRect.left - rect.left) <= 1 ? style.borderBottomLeftRadius : "0px";
  return right === "0px" && left === "0px" ? 0 : `0px 0px ${right} ${left}`;
}

function MainWindowBrowserSurfaceSlot(props: BrowserSurfaceSlotProps) {
  const {
    tabId,
    visible: visibleInThread,
    cornerRadius = 0,
    zIndex = 30,
    layoutVersion,
    className,
    fitSourceContent = false,
    children,
  } = props;
  // The page paints in its own layer, which hiding the thread does not reach.
  const visible = !use(HiddenThreadContext) && visibleInThread;
  const presentationRef = useRef({ visible, cornerRadius, zIndex });
  const updateRef = useRef<(() => void) | null>(null);
  const [lifted, setLifted] = useState<{ zIndex: number; container: Element } | null>(null);
  const liftedRect = useBrowserSurfaceStore((state) =>
    lifted === null ? null : (state.byTabId[tabId]?.rect ?? null),
  );

  // The lease lives as long as this element for one tab, so the ref callback owns it.
  const attachSurface = (element: HTMLDivElement) => {
    let lease = acquireBrowserSurface(tabId, fitSourceContent);
    // The webview lives in a fixed layer outside the slot, so a sheet's stacking context would cover
    // it. Lift it above the sheet, and its overlays with it, since they cannot leave the sheet's context.
    const sheet = element.closest('[data-slot="sheet-viewport"]');
    const minZIndex = sheet ? Number(getComputedStyle(sheet).zIndex) + 1 || 0 : 0;
    if (sheet?.parentElement && minZIndex > 0) {
      setLifted({ zIndex: minZIndex, container: sheet.parentElement });
    }
    const update = () => {
      const rect = element.getBoundingClientRect();
      const presentation = presentationRef.current;
      const zIndex = Math.max(presentation.zIndex, minZIndex);
      const surfaceCornerRadius = presentation.cornerRadius || workspaceCardCornerRadius(element);
      const presented = lease.present(
        {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.max(1, Math.round(rect.width)),
          height: Math.max(1, Math.round(rect.height)),
        },
        presentation.visible && rect.width > 0 && rect.height > 0,
        surfaceCornerRadius,
        zIndex,
      );
      if (presentation.visible && !presented) {
        lease.release();
        lease = acquireBrowserSurface(tabId, fitSourceContent);
        lease.present(
          {
            x: Math.round(rect.x),
            y: Math.round(rect.y),
            width: Math.max(1, Math.round(rect.width)),
            height: Math.max(1, Math.round(rect.height)),
          },
          rect.width > 0 && rect.height > 0,
          surfaceCornerRadius,
          zIndex,
        );
      }
    };
    updateRef.current = update;
    update();
    const observed: Element[] = [element];
    // Inline shells animate without resizing the slot, so observe the shell too.
    const panel = element.closest('[data-preview-panel-mode="inline"]');
    if (panel) observed.push(panel);
    // Sidebar width changes move the slot without changing its size or column offset.
    observed.push(...document.querySelectorAll('[data-slot="sidebar-gap"]'));
    const stopObserving = observeResize(observed, update);
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    // A sheet slides in with a transform, which moves the slot without resizing anything.
    sheet?.addEventListener("transitionend", update);
    const disconnectFocus = connectBrowserSurfaceFocus(element, tabId);
    return () => {
      stopObserving();
      disconnectFocus();
      sheet?.removeEventListener("transitionend", update);
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
      if (updateRef.current === update) updateRef.current = null;
      lease.release();
    };
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes visibility, radius and stacking to the desktop browser surface after layout
  useLayoutEffect(() => {
    presentationRef.current = { visible, cornerRadius, zIndex };
    updateRef.current?.();
  }, [
    cornerRadius,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A layoutVersion bump means the slot moved without resizing, so it re-presents at the new position.
    layoutVersion,
    visible,
    zIndex,
  ]);

  return (
    <>
      <div
        ref={attachSurface}
        className={className}
        data-browser-surface-slot={tabId}
        data-browser-surface-visible={visible ? "" : undefined}
        // A modal sheet aria-hides the webview's fixed layer, so the slot adopts it in the
        // accessibility tree; the webview cannot move into the sheet without losing its guest.
        aria-owns={lifted !== null && visible ? browserSurfaceElementId(tabId) : undefined}
      />
      {lifted === null
        ? children
        : liftedRect && visible
          ? createPortal(
              // In the sheet's portal and marked as a nested portal, so the dialog keeps treating
              // it as its own content for focus, outside presses and aria-hidden.
              <div
                className="pointer-events-none fixed overflow-hidden"
                style={{
                  left: liftedRect.x,
                  top: liftedRect.y,
                  width: liftedRect.width,
                  height: liftedRect.height,
                  zIndex: Math.max(zIndex, lifted.zIndex) + 1,
                }}
                data-browser-surface-overlay={tabId}
                data-base-ui-portal=""
              >
                {children}
              </div>,
              lifted.container,
            )
          : null}
    </>
  );
}
