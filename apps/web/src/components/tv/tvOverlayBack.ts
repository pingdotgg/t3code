import { useRouter } from "@tanstack/react-router";
import {
  createContext,
  use,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type RefObject,
} from "react";
import { useStableCallback } from "~/hooks/useStableCallback";

function createTvBackStack() {
  const handlers: Array<() => void> = [];
  return {
    registerTvBackHandler(dismiss: () => void) {
      handlers.push(dismiss);
      return () => {
        const index = handlers.lastIndexOf(dismiss);
        if (index !== -1) handlers.splice(index, 1);
      };
    },
    hasOverlay: () => handlers.length > 0,
    dismissTop() {
      const dismiss = handlers.at(-1);
      if (!dismiss) return false;
      dismiss();
      return true;
    },
  };
}

export const TvBackContext = createContext<ReturnType<typeof createTvBackStack> | null>(null);

declare global {
  interface Window {
    y3TvBack?: () => boolean;
  }
}

export function useTvBackStack() {
  const [stack] = useState(createTvBackStack);
  const { history } = useRouter();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- connect TV overlays to native Back, browser history, and Escape only while the TV shell is mounted
  useLayoutEffect(() => {
    window.y3TvBack = stack.dismissTop;
    // Older ArkWeb shells traverse history directly. The router restores the original entry
    // on a blocked Back without letting the previous route render or adding a history entry.
    const unblock = history.block({
      blockerFn: ({ action }) => action === "BACK" && stack.dismissTop(),
      enableBeforeUnload: false,
    });
    let escapePressed = false;
    function onEscape(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      if (event.type === "keydown") {
        if (event.isComposing || (!escapePressed && !stack.hasOverlay())) return;
        escapePressed = true;
      } else if (!escapePressed) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.type === "keyup") {
        escapePressed = false;
        stack.dismissTop();
      }
    }
    window.addEventListener("keydown", onEscape, true);
    window.addEventListener("keyup", onEscape, true);
    return () => {
      unblock();
      window.removeEventListener("keydown", onEscape, true);
      window.removeEventListener("keyup", onEscape, true);
      if (window.y3TvBack === stack.dismissTop) delete window.y3TvBack;
    };
  }, [history, stack]);
  return stack;
}

export function useTvBackHandler(open: boolean, onDismiss: () => void) {
  const stack = use(TvBackContext);
  const dismiss = useStableCallback(onDismiss);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep the visible overlay registered without reordering it on renders
  useLayoutEffect(() => {
    if (open) return stack?.registerTvBackHandler(dismiss);
  }, [dismiss, open, stack]);
  return stack !== null;
}

export function useTvPrimitiveBack<
  Details extends { isCanceled: boolean },
  Actions extends { close: () => void },
>(props: {
  open?: boolean | undefined;
  defaultOpen?: boolean | undefined;
  onOpenChange?: ((open: boolean, details: Details) => void) | undefined;
  actionsRef?: RefObject<Actions | null> | undefined;
}) {
  const [reportedOpen, setReportedOpen] = useState(props.defaultOpen ?? false);
  const ownActions = useRef<Actions>(null);
  const actionsRef = props.actionsRef ?? ownActions;
  const inTv = useTvBackHandler(props.open ?? reportedOpen, () => actionsRef.current?.close());
  if (!inTv) return null;
  return {
    actionsRef,
    onOpenChange(open: boolean, details: Details) {
      props.onOpenChange?.(open, details);
      if (!details.isCanceled) setReportedOpen(open);
    },
  };
}

export function dismissTvOverlayOnClick(event: MouseEvent, dismiss: () => void) {
  event.preventDefault();
  event.stopPropagation();
  dismiss();
}
