import { createContext } from "react";

/** A disclosure in a timeline row calls this before it toggles, so the list holds that row in place. */
export const DisclosureToggleContext = createContext<
  ((trigger: HTMLElement, opening: boolean) => void) | null
>(null);
