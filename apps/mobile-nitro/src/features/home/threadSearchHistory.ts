import { rememberSearchQuery } from "@t3tools/client-runtime/search-query-history";

import { readPreferences, savePreferences } from "../../state/preferences.ts";

let activeQuery = "";

/** The Chats search as last typed or recalled, for whatever opens one of its results. */
export function setActiveThreadSearch(query: string): void {
  activeQuery = query;
}

export function rememberThreadSearch(query: string): void {
  const history = readPreferences().threadSearchHistory;
  const trimmed = query.trim();
  if (trimmed === "" || history[0] === trimmed) return;
  void savePreferences({ threadSearchHistory: rememberSearchQuery(history, trimmed) });
}

/** apps/mobile remembers a search when one of its results is opened. */
export function rememberActiveThreadSearch(): void {
  rememberThreadSearch(activeQuery);
}
