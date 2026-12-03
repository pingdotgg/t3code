import { UiAtom } from "effect/ui";
import * as Schema from "effect/Schema";

import { storedAtom } from "../../lib/storage.ts";
import { SIDEBAR_DEFAULT_WIDTH, SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH } from "./sidebarSchema.ts";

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

export const clampWidth = (width: number) =>
  Math.round(Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, width)));

/** A saved width as the sidebar draws it: the default when it was never a usable width. */
export const storedWidthOf = (stored: number) =>
  Number.isFinite(stored) && stored > 0 ? clampWidth(stored) : SIDEBAR_DEFAULT_WIDTH;
