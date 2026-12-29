import { createContext, use, type ReactNode } from "react";

export const PLACES_TITLE = "The Hub";
export const PlacesButtonContext = createContext<ReactNode>(null);

/**
 * The menu button for the header being drawn. The workspace gives each tab pane its own value, the
 * button for the selected tab and nothing for the others, so one button shows at a time. Focus
 * events are not used: a pane frozen under a pushed screen misses them and never got its button back.
 */
export function usePlacesButton() {
  return use(PlacesButtonContext);
}
