import { ScopedProjectRef } from "@t3tools/contracts";
import { readSearchQueryHistory } from "@t3tools/client-runtime/search-query-history";
import { UiAtom } from "effect/ui";
import * as Schema from "effect/Schema";

import { storedAtom, storedJson } from "../../lib/storage.ts";
import {
  MAIN_COLUMN_MIN_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MIN_WIDTH,
} from "./sidebarSchema.ts";

// The sidebar's saved layout, kept in localStorage. The sidebar reads them and writes them with
// their `set` Commands, so neither `init` nor `update` touches storage.

export const StoredSidebarWidth = UiAtom.share(
  storedAtom("t3code:sidebar:width", Schema.Number, () => SIDEBAR_DEFAULT_WIDTH),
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
 * The project filter and the folders closed in the folder view. Seeded into the
 * Model at mount and saved on each change, like apps/web's `sidebarProjectScopeKeys` and
 * `projectExpandedById`.
 */
export const StoredProjectScope = storedJson(
  "t3code:sidebar:project-scope",
  Schema.Array(ScopedProjectRef),
);
export const StoredCollapsedFolders = storedJson(
  "t3code:sidebar:collapsed-folders",
  Schema.Array(ScopedProjectRef),
);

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
