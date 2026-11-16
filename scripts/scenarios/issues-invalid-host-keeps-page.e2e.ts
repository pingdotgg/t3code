import { expect } from "e2e";

import { test, WEB } from "./t2.ts";

test("An invalid host filter keeps the Issues page open", WEB, async ({ t2, app, browser }) => {
  await t2.project("demo");
  await t2.open("/issues?host=true");

  await app.screenshot("issues-invalid-host");
  await expect(browser.locator("h1")).toHaveText("Issues");
});
