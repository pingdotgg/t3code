import { readSearchQueryHistory } from "@t3tools/client-runtime/search-query-history";
import * as UiAtom from "effect/ui/UiAtom";
import * as Schema from "effect/Schema";

import { readTabProjectScopeKeys, readUiState } from "../../lib/appsWebUiState.ts";
import { storedAtom } from "../../lib/storage.ts";
import {
  MAIN_COLUMN_MIN_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MIN_WIDTH,
} from "./sidebarSchema.ts";

// The sidebar's saved layout, kept in localStorage. The sidebar reads them and writes them with
// their `set` Commands, so neither `init` nor `update` touches storage.

// apps/web's SidebarProvider key and shape, so both apps open the sidebar as wide.
export const StoredSidebarWidth = UiAtom.share(
  storedAtom("chat_thread_sidebar_width", Schema.Number, () => SIDEBAR_DEFAULT_WIDTH),
  { name: "StoredSidebarWidth", schema: Schema.Number },
);

const shelf = (name: string, key: string) =>
  UiAtom.share(
    storedAtom(key, Schema.Boolean, () => false),
    { name, schema: Schema.Boolean },
  );

export const StoredSettledShelf = shelf("StoredSettledShelf", "t3code:sidebar:settled-expanded");
export const StoredSnoozedShelf = shelf("StoredSnoozedShelf", "t3code:sidebar:snoozed-expanded");
export const StoredWorkingShelf = shelf("StoredWorkingShelf", "t3code:sidebar:working-expanded");

/** apps/web's collapsed thread groups, by collapse key; capped as apps/web caps them. */
export const StoredCollapsedGroups = UiAtom.share(
  storedAtom(
    "t3code:sidebar:collapsed-groups",
    Schema.Array(Schema.String),
    (): ReadonlyArray<string> => [],
  ),
  { name: "StoredCollapsedGroups", schema: Schema.Array(Schema.String) },
);

/** apps/web's recent thread searches, in its persisted store's shape so both apps share them. */
const SearchHistory = Schema.Struct({
  state: Schema.Struct({ queries: Schema.Array(Schema.String) }),
  version: Schema.Number,
});
type SearchHistory = typeof SearchHistory.Type;

export const StoredSearchHistory = UiAtom.share(
  storedAtom("t3code:thread-search-history:v1", SearchHistory, () => searchHistoryFile([])),
  { name: "StoredSearchHistory", schema: SearchHistory },
);

export const searchHistoryFile = (queries: ReadonlyArray<string>): SearchHistory => ({
  state: { queries },
  version: 0,
});

export const searchQueriesOf = (stored: SearchHistory) =>
  readSearchQueryHistory(stored.state.queries);

/**
 * The project filter, the folders closed in the folder view and the manual project order, as
 * apps/web's UI state keeps them for both apps. The filter's rows are found once the projects
 * its keys name have loaded.
 */
export const initialProjectLayout = () => {
  const ui = readUiState();
  return {
    projectScope: [],
    projectScopeKeys: readTabProjectScopeKeys(),
    projectExpandedById: ui.projectExpandedById,
    projectOrder: ui.projectOrder,
  };
};

/**
 * apps/web's `resolveThreadSidebarMinimumWidth`: never narrower than the header's title, and wider
 * at a larger interface font, since the rows and footer are sized in rem.
 */
export const minWidthOf = (titleWidth: number, interfaceFontSize: number) =>
  Math.max(SIDEBAR_MIN_WIDTH, (SIDEBAR_MIN_WIDTH / 16) * interfaceFontSize, Math.ceil(titleWidth));

/** The widest the sidebar may be, as apps/web leaves the main column its own minimum. */
export const maxWidthOf = (minWidth: number, viewportWidth: number) =>
  Math.max(minWidth, Math.floor(viewportWidth) - MAIN_COLUMN_MIN_WIDTH);

/** A width no narrower than `minWidth`; the viewport caps it when the sidebar is drawn. */
export const clampWidth = (width: number, minWidth: number) =>
  Math.round(Math.max(minWidth, width));

/** A saved width as the sidebar draws it: the default when it was never a usable width. */
export const storedWidthOf = (stored: number, minWidth: number = SIDEBAR_MIN_WIDTH) =>
  clampWidth(Number.isFinite(stored) && stored > 0 ? stored : SIDEBAR_DEFAULT_WIDTH, minWidth);
