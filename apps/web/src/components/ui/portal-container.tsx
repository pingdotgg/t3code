import { createContext, use } from "react";

const PortalContainerContext = createContext<HTMLElement | undefined>(undefined);

export const PortalContainerProvider = PortalContainerContext;

export function usePortalContainer(): HTMLElement | undefined {
  return use(PortalContainerContext);
}
