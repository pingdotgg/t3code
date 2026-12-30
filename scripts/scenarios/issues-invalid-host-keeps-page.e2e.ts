import { expect } from "e2e";

import { test, WEB } from "./dume.ts";

test("An invalid host filter keeps the Issues page open", WEB, async ({ dume, app, browser }) => {
  await dume.project("demo");
  await dume.open("/issues?host=true");

  await app.screenshot("issues-invalid-host");
  await expect(browser.locator("h1")).toHaveText("Issues");
});
