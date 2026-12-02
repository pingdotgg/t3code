import { useGT } from "gt-react";
import {
  type CSSProperties,
  type FocusEvent,
  type MouseEventHandler,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { returnKeyboardToFocusedPane } from "~/layout/layoutPaneContext";
import {
  type PreviewPanelInlineSize,
  usePreviewPanelInlineSize,
} from "~/hooks/usePreviewPanelInlineSize";
import { RESIZABLE_WIDTH_PROPERTY } from "~/hooks/useResizableWidth";
import { canReturnFocusTo, workspaceAreaProps } from "../../lib/workspaceFocus";
import { cn } from "~/lib/utils";

import { RightPanelResizeHandle } from "./RightPanelResizeHandle";

export type PreviewPanelMode = "inline" | "sheet" | "sidebar" | "embedded";

interface PreviewPanelShellProps {
  workspaceArea?: boolean;
  workspaceFocusKey?: string;
  workspaceLabel?: string;
  mode: PreviewPanelMode;
  maximized?: boolean;
  inlineSize?: PreviewPanelInlineSize;
  open?: boolean;
  /** Resolve the return target after unmount, when controls hidden by the panel are visible again. */
  restoreFocusOnUnmount?: (origin: HTMLElement | null) => HTMLElement | null;
  /** Use a distinct key per surface to keep remembered widths independent. */
  widthStorageKey?: string;
  defaultWidth?: number;
  onMouseDown?: MouseEventHandler<HTMLDivElement>;
  onMouseUp?: MouseEventHandler<HTMLDivElement>;
  /**
   * Inline only: the panel is its own inset pane, 8px of window chrome from the pane beside
   * it (the layout's gap), with the resize handle in that gap. Below md panes are full-bleed.
   */
  pane?: boolean;
  children: ReactNode;
}

function returnPanelFocus(scope: Document | HTMLElement): boolean {
  const target = scope.querySelector<HTMLElement>(
    '[data-right-panel-toggle], button[data-layout-coach="tab"], button[data-layout-coach="new-tab"]',
  );
  if (!target) return returnKeyboardToFocusedPane();
  target.focus({ preventScroll: true });
  return target.ownerDocument.activeElement === target;
}

export function PreviewPanelShell(props: PreviewPanelShellProps) {
  if (props.inlineSize) {
    return <PreviewPanelShellFrame {...props} inlineSize={props.inlineSize} />;
  }

  return <ResizablePreviewPanelShell {...props} />;
}

function ResizablePreviewPanelShell(props: PreviewPanelShellProps) {
  const inlineSize = usePreviewPanelInlineSize({
    enabled: props.mode === "inline" && !props.maximized,
    widthStorageKey: props.widthStorageKey,
    defaultWidth: props.defaultWidth,
  });
  return <PreviewPanelShellFrame {...props} inlineSize={inlineSize} />;
}

// Prefers the element focus entered the panel from, falling back to the panel toggle.
function returnFocus(
  host: HTMLElement,
  origin: HTMLElement | null,
  scope: Document | HTMLElement = host.closest<HTMLElement>("[data-layout-pane-id]") ??
    host.ownerDocument,
) {
  const { ownerDocument } = host;
  // focus() is a no-op on a disabled origin, so activeElement says whether it took.
  if (origin?.isConnected && !host.contains(origin) && canReturnFocusTo(origin)) {
    origin.focus({ preventScroll: true });
    if (ownerDocument.activeElement === origin) return true;
  }
  return returnPanelFocus(scope);
}

// A pointer press on the toggle takes focus from the panel before its click closes it, and
// unmounting the panel moves the toggle, which drops that focus to the body.
function holdsPanelFocus(host: HTMLElement, pressedToggle: HTMLElement | null) {
  const { activeElement, body } = host.ownerDocument;
  return (
    host.contains(activeElement) ||
    (pressedToggle !== null && (activeElement === pressedToggle || activeElement === body))
  );
}

function PreviewPanelShellFrame(
  props: PreviewPanelShellProps & { inlineSize: PreviewPanelInlineSize },
) {
  const gt = useGT();
  const panelArea = workspaceAreaProps("panel", 4, props.workspaceLabel ?? gt("Workspace panel"));
  const isInline = props.mode === "inline";
  const pane = isInline && props.pane === true;
  const collapsible = isInline && props.open !== undefined;
  const restoreFocusOnUnmount = props.restoreFocusOnUnmount ?? collapsible;
  const open = props.open ?? true;
  const maximized = props.maximized ?? false;
  const hostRef = useRef<HTMLDivElement | null>(null);
  const returnedFocus = useRef(false);
  const focusOrigin = useRef<HTMLElement | null>(null);
  // Weak: a panel kept across tab switches would otherwise hold the last tab's content once removed.
  const lastBlurred = useRef<WeakRef<EventTarget> | null>(null);
  const pressedToggle = useRef<HTMLElement | null>(null);
  const { width, handlers, observeRow } = props.inlineSize;
  // Width animates only for an open or close. Any other width change disables
  // the transition in the same commit that changes the width, so the browser
  // never starts one; the next open or close re-enables it in its own commit,
  // so nothing waits for a paint.
  const [widthTransition, setWidthTransition] = useState(() => ({
    open,
    width,
    maximized,
    enabled: true,
  }));
  if (
    widthTransition.open !== open ||
    widthTransition.width !== width ||
    widthTransition.maximized !== maximized
  ) {
    setWidthTransition({
      open,
      width,
      maximized,
      enabled: widthTransition.open !== open,
    });
  }
  const suppressWidthTransition = collapsible && !widthTransition.enabled;
  const attachHost = (host: HTMLDivElement) => {
    hostRef.current = host;
    const stopObservingRow = observeRow(host);
    return () => {
      hostRef.current = null;
      stopObservingRow();
    };
  };
  // React focus events, unlike a listener added in attachHost, also see content that focuses
  // itself while mounting (a terminal does, from a ref that attaches before the host's).
  // Focus moving within the panel, portalled menus included, first blurs an element of it.
  const rememberFocusOrigin = (event: FocusEvent<HTMLDivElement>) => {
    const from = event.relatedTarget;
    if (from === null || from === lastBlurred.current?.deref()) return;
    focusOrigin.current = from instanceof HTMLElement ? from : null;
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- on unmount, returns DOM focus to where it came from if removal dropped it on the body
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host || !restoreFocusOnUnmount) return;
    const focusScope = host.closest<HTMLElement>("[data-layout-pane-id]") ?? host.ownerDocument;
    return () => {
      const heldFocus = holdsPanelFocus(host, pressedToggle.current);
      if (!heldFocus && !returnedFocus.current) return;
      const toggle = heldFocus ? pressedToggle.current : null;
      const origin = focusOrigin.current;
      // Unmount moves the toggle; restore focus at its committed location if removal sent focus to body.
      queueMicrotask(() => {
        const active = host.ownerDocument.activeElement;
        if (active === host.ownerDocument.body || (toggle !== null && active === toggle)) {
          returnFocus(
            host,
            typeof restoreFocusOnUnmount === "function" ? restoreFocusOnUnmount(origin) : origin,
            focusScope,
          );
        }
      });
    };
  }, [restoreFocusOnUnmount, hostRef]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves focus out of the host and sets inert on it before a collapse paints
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const collapsed = collapsible && !open;
    if (!collapsed) returnedFocus.current = false;
    // Move focus before making its current owner inert, using its owning pane.
    if (collapsed && holdsPanelFocus(host, pressedToggle.current)) {
      returnedFocus.current = returnFocus(host, focusOrigin.current);
    }
    // An origin and a press belong to one open; the next one records its own.
    if (collapsed) {
      focusOrigin.current = null;
      pressedToggle.current = null;
    }
    host.toggleAttribute("inert", collapsed);
  }, [collapsible, open, hostRef]);
  return (
    <div
      ref={attachHost}
      onFocus={rememberFocusOrigin}
      onBlur={(event) => {
        lastBlurred.current = new WeakRef(event.target);
        const to = event.relatedTarget;
        // :active is set by the press itself, so keyboard focus on the toggle keeps it.
        pressedToggle.current =
          to instanceof HTMLElement && to.matches("[data-right-panel-toggle]:active") ? to : null;
      }}
      {...(props.workspaceArea ? panelArea : {})}
      data-workspace-focus-key={props.workspaceFocusKey}
      data-workspace-unavailable={collapsible && !open ? "true" : undefined}
      onMouseDown={props.onMouseDown}
      onMouseUp={props.onMouseUp}
      className={cn(
        "relative flex h-full min-h-0 min-w-0 max-w-full flex-col self-stretch",
        pane
          ? cn(
              "[--preview-panel-gap:0px]",
              open && !maximized && "md:ps-2 md:[--preview-panel-gap:0.5rem]",
            )
          : // A sheet shows its popover surface, the lift the narrow sidebar sheet has.
            cn("[--preview-panel-gap:1px]", props.mode !== "sheet" && "bg-background"),
        isInline ? (maximized ? "flex-1" : "shrink-0") : "w-full",
        isInline && !pane && !maximized && "border-l border-border",
        collapsible &&
          "[[data-panel-animations=true]_&]:transition-[width] [[data-panel-animations=true]_&]:duration-(--panel-animation-duration) [[data-panel-animations=true]_&]:ease-out",
        collapsible && open && "[[data-panel-animations=true]_&]:starting:w-0!",
        collapsible && !open && "pointer-events-none",
      )}
      style={
        isInline
          ? ({
              [RESIZABLE_WIDTH_PROPERTY]: `${width}px`,
              width: maximized
                ? "100%"
                : collapsible && !open
                  ? "0px"
                  : `var(${RESIZABLE_WIDTH_PROPERTY})`,
              transitionDuration: suppressWidthTransition ? "0ms" : undefined,
            } as CSSProperties)
          : undefined
      }
      data-preview-panel-mode={props.mode}
      data-preview-panel-maximized={maximized ? "true" : "false"}
    >
      {isInline && !maximized ? (
        <RightPanelResizeHandle handlers={handlers} {...(pane ? { className: "md:left-0" } : {})} />
      ) : null}
      <div
        data-pane-notch-host={pane ? "" : undefined}
        className={cn(
          "h-full min-h-0 w-full",
          collapsible && "overflow-clip",
          collapsible && !maximized && "flex justify-end [--resizable-width:inherit]",
          pane && "overflow-hidden bg-background md:rounded-pane",
        )}
      >
        <div
          className={cn(
            "flex h-full min-h-0 min-w-0 flex-col",
            collapsible && !maximized && "shrink-0 [--resizable-width:inherit]",
          )}
          style={
            collapsible && !maximized
              ? { width: `calc(var(${RESIZABLE_WIDTH_PROPERTY}) - var(--preview-panel-gap))` }
              : undefined
          }
        >
          {props.children}
        </div>
      </div>
    </div>
  );
}
