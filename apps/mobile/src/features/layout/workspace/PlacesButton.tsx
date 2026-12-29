import { createContext, use, type ReactNode } from "react";

export const PLACES_TITLE = "The Hub";
export const PlacesButtonContext = createContext<ReactNode>(null);

/**
 * The menu button for the header being drawn. Every pane gets the same one: a header that gained it
 * after mounting did not redraw, and focus events miss a pane frozen under a pushed screen.
 */
export function usePlacesButton() {
  return use(PlacesButtonContext);
}
