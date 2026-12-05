import { expect } from "e2e";

import { test, WEB } from "./l3.ts";

test("An invalid host filter keeps the Issues page open", WEB, async ({ l3, app, browser }) => {
  await l3.project("demo");
  await l3.open("/issues?host=true");

  await app.screenshot("issues-invalid-host");
  await expect(browser.locator("h1")).toHaveText("Issues");
});
