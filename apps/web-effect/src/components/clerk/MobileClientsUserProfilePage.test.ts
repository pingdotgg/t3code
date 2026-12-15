import { assert, it } from "@effect/vitest";
import { mSource } from "gt-i18n";

import { updatedAtLabel } from "./MobileClientsUserProfilePage.ts";

it("mobile client update times follow the chosen clock format", () => {
  const at = new Date(2026, 11, 9, 15, 30).toISOString();
  assert.notMatch(updatedAtLabel(at, "en-US", "24-hour", mSource), /PM/);
  assert.match(updatedAtLabel(at, "en-US", "12-hour", mSource), /PM/);
  assert.strictEqual(
    updatedAtLabel("not a date", "en-US", "locale", mSource),
    "Update time unavailable",
  );
});
