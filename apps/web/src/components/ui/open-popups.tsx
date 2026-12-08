import { createContext, use, useEffect, useRef, type RefObject } from "react";

type PopupActionsRef = RefObject<{ close: () => void } | null>;

// One entry per mounted popup; a submenu's popup shares its root menu's actions.
const openPopups = new Set<{ actionsRef: PopupActionsRef }>();
const PopupActionsContext = createContext<PopupActionsRef | null>(null);
let openLayers = 0;
const openLayerListeners = new Set<() => void>();

/**
 * Whether any popup or dialog is open. Code that captures input over part of the page yields
 * while one is, because the popup or its backdrop may draw over that part.
 */
export function hasOpenLayers(): boolean {
  return openLayers > 0;
}

export function subscribeOpenLayers(listener: () => void): () => void {
  openLayerListeners.add(listener);
  return () => openLayerListeners.delete(listener);
}

function trackOpenLayer(): () => void {
  openLayers++;
  for (const listener of openLayerListeners) listener();
  return () => {
    openLayers--;
    for (const listener of openLayerListeners) listener();
  };
}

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
    const untrack = trackOpenLayer();
    return () => {
      openPopups.delete(entry);
      untrack();
    };
  }, [actionsRef]);
  return null;
}

/** Rendered inside a dialog's portal, so it is mounted exactly while the dialog is open. */
export function OpenDialogRegistration(): null {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- counts this dialog as an open layer while it is mounted
  useEffect(trackOpenLayer, []);
  return null;
}
