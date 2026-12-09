import { describe, it } from "vite-plus/test";

import {
  verifyDisableAndEnable,
  verifyOfflineEnablement,
  verifySafeModeRecovery,
} from "./enablement.testkit.ts";

describe("Refresh plugin enablement", () => {
  it(
    "unpublishes and restores routes, with exactly one disposal per activation",
    verifyDisableAndEnable,
  );
  it(
    "keeps a safe-disabled plugin inactive until the repaired package loads",
    verifySafeModeRecovery,
  );
  it(
    "validates an offline enable and preserves the requested state for startup",
    verifyOfflineEnablement,
  );
});
