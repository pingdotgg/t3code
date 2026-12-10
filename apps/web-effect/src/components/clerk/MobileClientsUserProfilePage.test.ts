import { assert, it } from "@effect/vitest";
import { mFallback } from "gt-i18n";

import { updatedAtLabel } from "./MobileClientsUserProfilePage.ts";

it("mobile client update times follow the chosen clock format", () => {
  const at = "2026-12-09T15:30:00.000Z";
  assert.notMatch(updatedAtLabel(at, "en-US", "24-hour", mFallback), /PM/);
  assert.match(updatedAtLabel(at, "en-US", "12-hour", mFallback), /PM/);
  assert.strictEqual(
    updatedAtLabel("not a date", "en-US", "locale", mFallback),
    "Update time unavailable",
  );
});
