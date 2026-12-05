import type { Anchor, ChangeDetails } from "@ui-sdk/core";
import type { DialogFinalFocus, DialogInitialFocus } from "@ui-sdk/react/dialog";
import { mergeProps, renderElement, type RenderProp } from "@ui-sdk/react/primitive";
import { createContext, isValidElement, useLayoutEffect, useRef } from "react";
import type * as React from "react";

// Inherit --available-width / --available-height so popup descendants (lists, panels, cards) can
// size against them; @ui-sdk/core otherwise registers them non-inheriting on first popup open.
if (typeof CSS !== "undefined" && typeof CSS.registerProperty === "function") {
  for (const name of ["--available-width", "--available-height"]) {
    try {
      CSS.registerProperty({ name, syntax: "*", inherits: true });
    } catch {
      // Already registered.
    }
  }
}

type AllowUndefinedOptional<T> = {
  [K in keyof T]: {} extends Pick<T, K> ? T[K] | undefined : T[K];
};

type RequiredDefinedKeys<T> = {
  [K in keyof T]-?: undefined extends T[K] ? never : K;
}[keyof T];

type OptionalOrUndefinedKeys<T> = Exclude<keyof T, RequiredDefinedKeys<T>>;

type DefinedOptionalProps<T> = {
  [K in RequiredDefinedKeys<T>]: T[K];
} & {
  [K in OptionalOrUndefinedKeys<T>]?: Exclude<T[K], undefined>;
};

type PartProps<Tag extends keyof React.JSX.IntrinsicElements> = React.ComponentProps<Tag> & {
  render?: RenderProp<{}> | undefined;
};

type UiSdkProps<C extends React.ElementType> = AllowUndefinedOptional<
  Omit<React.ComponentProps<C>, "className" | "style" | "children">
> & {
  className?: string | undefined;
  style?: React.CSSProperties | undefined;
  children?: React.ReactNode;
};

function definedProps<T extends object>(props: T): DefinedOptionalProps<T> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(props)) {
    if (value !== undefined) {
      result[key] = value;
    }
  }
  return result as DefinedOptionalProps<T>;
}

function withDataSlot<State = unknown>(
  slot: string,
  render?: RenderProp<State>,
  tag: keyof React.JSX.IntrinsicElements = "div",
): RenderProp<State> {
  return (props, state) => renderElement(tag, { ...props, "data-slot": slot }, render, state);
}

function composeRefs<T>(...refs: Array<React.Ref<T> | undefined>): React.RefCallback<T> {
  return (node) => {
    const cleanups: Array<() => void> = [];
    let hasCleanup = false;
    for (const ref of refs) {
      if (typeof ref === "function") {
        const cleanup = ref(node);
        if (typeof cleanup === "function") {
          hasCleanup = true;
          cleanups.push(cleanup);
        } else {
          cleanups.push(() => {
            ref(null);
          });
        }
      } else if (ref && typeof ref === "object") {
        (ref as { current: T | null }).current = node;
        cleanups.push(() => {
          (ref as { current: T | null }).current = null;
        });
      }
    }
    if (hasCleanup) {
      return () => {
        for (const cleanup of cleanups) {
          cleanup();
        }
      };
    }
  };
}

function defaultPortalContainer(): HTMLElement | undefined {
  return typeof document !== "undefined" ? document.body : undefined;
}

function withPopupTriggerAttrs<State extends { open: boolean }>(
  slot: string,
  render?: RenderProp<State>,
  tag: keyof React.JSX.IntrinsicElements = "button",
): RenderProp<State> {
  return (props, state) => {
    const stripDefaultButtonType =
      isValidElement(render) && render.type !== "button" && props.type === "button";
    return renderElement(
      tag,
      {
        ...props,
        ...(stripDefaultButtonType ? { type: undefined } : {}),
        "data-slot": slot,
        "data-popup-open": state.open ? "" : undefined,
      },
      render,
      state,
    );
  };
}

type CompatAnchor =
  | string
  | Anchor
  | Element
  | React.RefObject<Element | null>
  | (() => Anchor | Element | null | undefined)
  | null
  | undefined;

function toUiSdkAnchor(anchor: CompatAnchor): string | Anchor | null | undefined {
  if (anchor === undefined || anchor === null || typeof anchor === "string") {
    return anchor;
  }
  if (typeof anchor === "function") {
    return {
      getBoundingClientRect: () => {
        const resolved = anchor();
        if (!resolved) return new DOMRect(0, 0, 0, 0);
        if ("getBoundingClientRect" in resolved) return resolved.getBoundingClientRect();
        return new DOMRect(resolved.x, resolved.y, 0, 0);
      },
    };
  }
  if (typeof anchor === "object" && "current" in anchor) {
    return {
      getBoundingClientRect: () =>
        anchor.current?.getBoundingClientRect() ?? new DOMRect(0, 0, 0, 0),
    };
  }
  if (anchor instanceof HTMLElement) {
    return anchor;
  }
  if ("getBoundingClientRect" in anchor) {
    return anchor;
  }
  return anchor;
}

type CompatInitialFocus =
  | DialogInitialFocus
  | boolean
  | React.RefObject<HTMLElement | null>
  | ((openType: string) => HTMLElement | boolean | null | undefined)
  | undefined;

function toUiSdkInitialFocus(
  focus: CompatInitialFocus,
  getInteractionType?: () => string,
): DialogInitialFocus | undefined {
  if (focus === undefined) return undefined;
  if (focus === false) return "none";
  if (focus === true) return "auto";
  if (typeof focus === "string" || focus instanceof HTMLElement) return focus;
  if (typeof focus === "object" && "current" in focus) {
    return () => focus.current;
  }
  return () => {
    const prevActive = typeof document !== "undefined" ? document.activeElement : null;
    const result = focus(getInteractionType?.() ?? "keyboard");
    if (result === false) {
      const nextActive = typeof document !== "undefined" ? document.activeElement : null;
      if (nextActive instanceof HTMLElement && nextActive !== prevActive) {
        return nextActive;
      }
      return null;
    }
    if (result === true || result === undefined) return undefined;
    return result;
  };
}

type CompatFinalFocus =
  | DialogFinalFocus
  | boolean
  | React.RefObject<HTMLElement | null>
  | ((closeType: string) => HTMLElement | boolean | null | undefined)
  | undefined;

function toUiSdkFinalFocus(
  focus: CompatFinalFocus,
  getInteractionType?: () => string,
): DialogFinalFocus | undefined {
  if (focus === undefined) return undefined;
  if (focus === false) return "none";
  if (focus === true) return "trigger";
  if (typeof focus === "string" || focus instanceof HTMLElement) return focus;
  if (typeof focus === "object" && "current" in focus) {
    return () => focus.current;
  }
  return () => {
    const prevActive = typeof document !== "undefined" ? document.activeElement : null;
    const result = focus(getInteractionType?.() ?? "keyboard");
    if (result === false) {
      const nextActive = typeof document !== "undefined" ? document.activeElement : null;
      if (nextActive instanceof HTMLElement && nextActive !== prevActive) {
        return nextActive;
      }
      return null;
    }
    if (result === true || result === undefined) return undefined;
    return result;
  };
}

type CompatChangeDetails<Reason extends string> = Omit<ChangeDetails<Reason>, "event"> & {
  readonly event: Event;
  readonly isCanceled: boolean;
  readonly allowPropagation: () => void;
};

const EMPTY_COMPAT_EVENT = { type: "" } as Event;

function withCompatChangeDetails<Reason extends string>(
  details: ChangeDetails<Reason>,
): CompatChangeDetails<Reason> {
  return Object.defineProperty(
    { ...details, event: details.event ?? EMPTY_COMPAT_EVENT, allowPropagation: () => {} },
    "isCanceled",
    {
      enumerable: true,
      get: () => details.canceled,
    },
  ) as unknown as CompatChangeDetails<Reason>;
}

type FinalFocusCloseDetails = {
  readonly reason: string;
  readonly source: string;
  readonly event?: Event | undefined;
};

interface FinalFocusTracker {
  capture: (el: HTMLElement | null) => void;
  setPopup: (el: HTMLElement | null) => void;
  setFallbackTarget: (el: HTMLElement | null) => void;
  setCallback: (
    fn: ((closeType: string) => HTMLElement | boolean | null | undefined) | null,
  ) => void;
  recordCloseRequest: (details: FinalFocusCloseDetails) => void;
  consumeCloseRequest: () => FinalFocusCloseDetails | null;
  consumeHandledClose: () => boolean;
  runOnClose: (details: FinalFocusCloseDetails) => void;
}

function createFinalFocusTracker(): FinalFocusTracker {
  let previousActive: HTMLElement | null = null;
  let popupEl: HTMLElement | null = null;
  let fallbackTarget: HTMLElement | null = null;
  let pendingCloseDetails: FinalFocusCloseDetails | null = null;
  let pendingCloseTimer: ReturnType<typeof setTimeout> | null = null;
  let handledClose = false;
  let callback: ((closeType: string) => HTMLElement | boolean | null | undefined) | null = null;
  const clearPendingClose = () => {
    pendingCloseDetails = null;
    if (pendingCloseTimer !== null) {
      clearTimeout(pendingCloseTimer);
      pendingCloseTimer = null;
    }
  };
  const canFocusElement = (el: HTMLElement | null): el is HTMLElement =>
    !!(el && el.isConnected && el !== document.body && !el.closest(":disabled,[inert]")) &&
    (typeof el.checkVisibility !== "function" || el.checkVisibility({ visibilityProperty: true }));
  return {
    capture(el) {
      previousActive = el;
      clearPendingClose();
      handledClose = false;
    },
    setPopup(el) {
      popupEl = el;
    },
    setFallbackTarget(el) {
      fallbackTarget = el;
    },
    setCallback(fn) {
      callback = fn;
    },
    recordCloseRequest(details) {
      clearPendingClose();
      pendingCloseDetails = details;
      pendingCloseTimer = setTimeout(() => {
        if (pendingCloseDetails === details) {
          pendingCloseDetails = null;
        }
        pendingCloseTimer = null;
      }, 0);
    },
    consumeCloseRequest() {
      const details = pendingCloseDetails;
      clearPendingClose();
      return details;
    },
    consumeHandledClose() {
      const handled = handledClose;
      handledClose = false;
      return handled;
    },
    runOnClose(details) {
      clearPendingClose();
      handledClose = true;
      if (!callback) return;
      const isTouch =
        details.event !== undefined &&
        "pointerType" in details.event &&
        details.event.pointerType === "touch";
      const closeType =
        details.reason === "escape-key" ? "keyboard" : isTouch ? "touch" : details.source;
      const result = callback(closeType);
      if (result === false) return;
      if (!(result instanceof HTMLElement) && details.reason === "outside-press" && popupEl) {
        const active = typeof document !== "undefined" ? document.activeElement : null;
        if (
          active instanceof HTMLElement &&
          active !== document.body &&
          !popupEl.contains(active)
        ) {
          return;
        }
      }
      const target =
        result instanceof HTMLElement
          ? canFocusElement(result)
            ? result
            : canFocusElement(fallbackTarget)
              ? fallbackTarget
              : result
          : result === true || result === undefined
            ? canFocusElement(fallbackTarget)
              ? fallbackTarget
              : previousActive
            : null;
      if (target) {
        const focusTarget = () => {
          if (!target.isConnected) return;
          if (target.closest("[inert]")) {
            requestAnimationFrame(() => {
              if (target.isConnected && !target.closest("[inert]")) {
                target.focus({ preventScroll: true });
              }
            });
            return;
          }
          target.focus({ preventScroll: true });
        };
        queueMicrotask(focusTarget);
      }
    },
  };
}

const FinalFocusTrackerContext = createContext<FinalFocusTracker | null>(null);

function CaptureActiveBeforeOpen({
  open,
  tracker,
}: {
  open: boolean | undefined;
  tracker: FinalFocusTracker;
}) {
  const wasOpenRef = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- captures activeElement before a controlled popup opens and runs finalFocus callbacks on prop-driven closes
  useLayoutEffect(() => {
    const isOpen = open === true;
    if (isOpen && !wasOpenRef.current) {
      tracker.capture(
        document.activeElement instanceof HTMLElement ? document.activeElement : null,
      );
    } else if (!isOpen && wasOpenRef.current && !tracker.consumeHandledClose()) {
      tracker.runOnClose(
        tracker.consumeCloseRequest() ?? { reason: "imperative", source: "imperative" },
      );
    }
    wasOpenRef.current = isOpen;
  }, [open, tracker]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- flushes a pending controlled close request if the parent unmounts the popup on close instead of re-rendering with open={false}
  useLayoutEffect(() => {
    return () => {
      const pending = tracker.consumeCloseRequest();
      if (pending) {
        tracker.runOnClose(pending);
      }
    };
  }, [tracker]);
  return null;
}

function useCompatFinalFocus(
  focus: CompatFinalFocus,
  tracker: FinalFocusTracker | null,
): DialogFinalFocus | undefined {
  const isCallback = typeof focus === "function";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers callback finalFocus with the popup root so returning false suppresses @ui-sdk/core fallback focus
  useLayoutEffect(() => {
    if (!tracker) return;
    tracker.setCallback(isCallback ? focus : null);
    return () => {
      tracker.setCallback(null);
    };
  }, [focus, isCallback, tracker]);
  if (isCallback && tracker) return "none";
  return toUiSdkFinalFocus(focus);
}

function isElementClippedByScrollAncestor(el: Element): boolean {
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return false;
  let ancestor = el.parentElement;
  while (ancestor && ancestor !== document.body && ancestor !== document.documentElement) {
    const style = getComputedStyle(ancestor);
    const clipsX =
      /(auto|scroll)/.test(style.overflowX) && ancestor.scrollWidth > ancestor.clientWidth;
    const clipsY =
      /(auto|scroll)/.test(style.overflowY) && ancestor.scrollHeight > ancestor.clientHeight;
    if (clipsX || clipsY) {
      const clip = ancestor.getBoundingClientRect();
      if (clip.width > 0 && clip.height > 0) {
        if (clipsY && (rect.bottom <= clip.top || rect.top >= clip.bottom)) {
          return true;
        }
        if (clipsX && (rect.right <= clip.left || rect.left >= clip.right)) {
          return true;
        }
      }
    }
    ancestor = ancestor.parentElement;
  }
  return false;
}

export {
  CaptureActiveBeforeOpen,
  composeRefs,
  createFinalFocusTracker,
  defaultPortalContainer,
  definedProps,
  FinalFocusTrackerContext,
  isElementClippedByScrollAncestor,
  mergeProps,
  renderElement,
  toUiSdkAnchor,
  toUiSdkFinalFocus,
  toUiSdkInitialFocus,
  useCompatFinalFocus,
  withCompatChangeDetails,
  withDataSlot,
  withPopupTriggerAttrs,
  type AllowUndefinedOptional,
  type CompatAnchor,
  type CompatChangeDetails,
  type CompatFinalFocus,
  type CompatInitialFocus,
  type DefinedOptionalProps,
  type FinalFocusTracker,
  type PartProps,
  type RenderProp,
  type UiSdkProps,
};
