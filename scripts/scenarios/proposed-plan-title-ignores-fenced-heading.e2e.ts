import { expect } from "e2e";

import { withProposedPlan } from "./proposed-plan-fixture.ts";
import { test, WEB } from "./dume.ts";

const PLAN = "```md\n```\u00a0\n# Sample heading\n```\n\n# Release plan\n\nRun a smoke check.";

test(
  "A proposed plan title skips sample headings inside code fences",
  WEB,
  async ({ dume, app, browser, screen }) => {
    await withProposedPlan(dume, app.baseUrl ?? "", PLAN, async () => {
      await screen.getByRole("button", "Plan actions").waitFor();
      await app.screenshot("proposed-plan-title");
      await expect(browser.locator("h3[data-thread-find-text]")).toHaveText("Release plan");
    });
  },
);
