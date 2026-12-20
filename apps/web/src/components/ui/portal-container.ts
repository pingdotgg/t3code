import { createContext, use } from "react";

/**
 * Where popups mount. Unset means this document's body. A thread pop-out sets its own window's
 * body, because a popup left in the main window opens on the wrong screen.
 */
export const PortalContainerContext = createContext<HTMLElement | undefined>(undefined);

export const usePortalContainer = () => use(PortalContainerContext);

export const HiddenPortalContext = createContext(false);

// A detached portal must also release the modal's document scroll lock.
export function usePortalOpen(open: boolean | undefined) {
  return open && use(HiddenPortalContext) ? false : open;
}
