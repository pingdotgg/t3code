import { createContext, use, useEffect, useRef, type RefObject } from "react";

import { HiddenPortalContext } from "./portal-container";

type PopupActionsRef = RefObject<{ close: () => void } | null>;

// One entry per mounted popup; a submenu's popup shares its root menu's actions.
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
  const hidden = use(HiddenPortalContext);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks this popup in the module-level set while it is mounted
  useEffect(() => {
    if (!actionsRef) return;
    if (hidden) {
      actionsRef.current?.close();
      return;
    }
    const entry = { actionsRef };
    openPopups.add(entry);
    return () => {
      openPopups.delete(entry);
    };
  }, [actionsRef, hidden]);
  return null;
}
