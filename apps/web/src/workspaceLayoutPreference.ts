import * as Schema from "effect/Schema";

import { useLocalStorage } from "./hooks/useLocalStorage";

/** How pages stand in the window: a rounded card on the sidebar's surface, or edge to edge. */
const PageStyle = Schema.Literals(["inset", "flat"]);
export type PageStyle = typeof PageStyle.Type;
export const DEFAULT_PAGE_STYLE: PageStyle = "inset";

/** Where the links to the app's pages stand: a rail left of the sidebar, or a row at its bottom. */
const NavigationPosition = Schema.Literals(["left", "bottom"]);
export type NavigationPosition = typeof NavigationPosition.Type;
export const DEFAULT_NAVIGATION_POSITION: NavigationPosition = "bottom";

export function usePageStyle() {
  return useLocalStorage<PageStyle, PageStyle>("t3code:page-style", DEFAULT_PAGE_STYLE, PageStyle);
}

export function useNavigationPosition() {
  return useLocalStorage<NavigationPosition, NavigationPosition>(
    "t3code:navigation-position",
    DEFAULT_NAVIGATION_POSITION,
    NavigationPosition,
  );
}
