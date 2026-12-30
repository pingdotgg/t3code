import { expect } from "e2e";

import { test, WEB } from "./dume.ts";

const KEPT = "a".repeat(46);
// A space follows the kept text, and the emoji's two UTF-16 units straddle unit 48, where the shown search is cut.
const QUERY = `${KEPT} 😀 and the rest of the search`;
const FLAG_KEPT = "b".repeat(46);
// A flag's two regional indicators straddle unit 48, so a cut between them leaves a lone one.
const FLAG_QUERY = `${FLAG_KEPT}🇺🇸 and the rest of the search`;

test(
  "A long pull request search that matches nothing ends without a broken character or a stray space",
  WEB,
  async ({ dume, app, screen }) => {
    await dume.project("demo");
    await dume.open(`/pull-requests?${new URLSearchParams({ q: QUERY })}`);

    const title = screen.getByText(/^Nothing matches/);
    await title.waitFor({ timeout: 60_000 });
    await app.screenshot("no-matches");
    await expect(title).toHaveText(`Nothing matches “${KEPT}…”`);

    await dume.open(`/pull-requests?${new URLSearchParams({ q: FLAG_QUERY })}`);
    const flagTitle = screen.getByText(/^Nothing matches “b/);
    await flagTitle.waitFor({ timeout: 60_000 });
    await app.screenshot("flag");
    await expect(flagTitle).toHaveText(`Nothing matches “${FLAG_KEPT}…”`);
  },
);
