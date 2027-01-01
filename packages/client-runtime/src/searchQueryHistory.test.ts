import { expect, it } from "vite-plus/test";

import { recentSearchesDismissed } from "./searchQueryHistory.ts";

it("keeps recent searches dismissed after a query until search is left", () => {
  const typed = recentSearchesDismissed(false, { active: true, hasQuery: true });
  expect(typed).toBe(true);
  const emptied = recentSearchesDismissed(typed, { active: true, hasQuery: false });
  expect(emptied).toBe(true);
  const closed = recentSearchesDismissed(emptied, { active: false, hasQuery: false });
  expect(closed).toBe(false);
  expect(recentSearchesDismissed(closed, { active: true, hasQuery: false })).toBe(false);
});
