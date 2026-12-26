import {
  type ComponentProps,
  createContext,
  type RefObject,
  use,
  useEffect,
  useEffectEvent,
  useRef,
} from "react";

import { browserClientOs } from "~/connection/clientMetadata";

declare global {
  interface Window {
    CloseWatcher?: new () => { onclose: (() => void) | null; destroy: () => void };
  }
}

type PopupActionsRef = RefObject<{ close: () => void } | null>;

// One entry per mounted popup, submenus included.
const openPopups = new Set<{ actionsRef: PopupActionsRef }>();
const PopupActionsContext = createContext<PopupActionsRef | null>(null);

/**
 * Popups sit above dialogs so they can open inside one. A dialog opened from the keyboard gets no
 * outside press to dismiss popups opened before it, so it closes them here.
 */
export function closeOpenPopups(): void {
  for (const { actionsRef } of Array.from(openPopups)) actionsRef.current?.close();
}

/** Gives a popup root the actions ref its popup registers with while open. */
export function usePopupActionsRef<Actions extends { close: () => void }>(
  actionsRef: RefObject<Actions | null> | undefined,
): RefObject<Actions | null> {
  const localActionsRef = useRef<Actions | null>(null);
  return actionsRef ?? localActionsRef;
}

export const PopupActionsProvider = PopupActionsContext;

/** Rendered inside a popup's portal, so it is mounted exactly while the popup is open. */
export function OpenPopupRegistration(): null {
  const actionsRef = use(PopupActionsContext);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks this popup in the module-level set while it is mounted
  useEffect(() => {
    if (!actionsRef) return;
    const entry = { actionsRef };
    openPopups.add(entry);
    return () => {
      openPopups.delete(entry);
    };
  }, [actionsRef]);
  return null;
}

/**
 * Runs `onBack` instead of a history step on Android's next Back, until the returned cleanup.
 * The browser spends the watcher on that Back, so a layer that stays open cannot trap the user.
 * Android only: on desktop the browser also sends Escape here, which Base UI already handles.
 */
export function watchBack(onBack: () => void): () => void {
  if (!window.CloseWatcher || browserClientOs(navigator) !== "Android") return () => {};
  const watcher = new window.CloseWatcher();
  watcher.onclose = () => onBack();
  return () => watcher.destroy();
}

export function useCloseOnBack(open: boolean, close: () => void): void {
  const onBack = useEffectEvent(close);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds a browser CloseWatcher while the layer is open
  useEffect(() => (open ? watchBack(onBack) : undefined), [open]);
}

/** Rendered inside a dialog or popup. Takes `open` because a closing layer is still mounted. */
export function CloseOnBack({ open }: { open: boolean }): null {
  const actionsRef = use(PopupActionsContext);
  useCloseOnBack(open, () => actionsRef?.current?.close());
  return null;
}

export function renderWithCloseOnBack(props: ComponentProps<"div">, state: { open: boolean }) {
  return (
    <div {...props}>
      <CloseOnBack open={state.open} />
      {props.children}
    </div>
  );
}
