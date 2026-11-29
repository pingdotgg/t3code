import { createContext, use } from "react";

/** True when an enclosing screen container renders AppAmbientBackground in dark mode. */
export const AmbientBackdropActiveContext = createContext(false);

export function useHasAmbientBackdrop(): boolean {
  return use(AmbientBackdropActiveContext);
}
