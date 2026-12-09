import { expect, it } from "vite-plus/test";

import incompatible from "../fixtures/incompatible-plugin/package.json" with { type: "json" };
import unknownSlot from "../fixtures/unknown-slot-plugin/package.json" with { type: "json" };
import {
  verifyAcceptedRiskAtBoot,
  verifyCrossOriginClient,
  verifyHostUpgrade,
  verifyManagement,
  verifyPluginIsolation,
  verifyRenderFailure,
  verifySafeMode,
} from "./host.testkit.ts";
import { validateManifest } from "./manifest.ts";

it("S1: confines context to the plugin and authenticates its API routes", verifyPluginIsolation);
it(
  "S4: persists safe mode for thrown, rejected and timed out activations without interrupting core HTTP",
  verifySafeMode,
);
it(
  "loads a paired plugin client across browser origins and rejects an anonymous fetch",
  verifyCrossOriginClient,
);
it(
  "retries disabled plugins, persists validated config, and preserves config when uninstalling",
  verifyManagement,
);
it("S5: marks an enabled plugin incompatible after the host upgrades", verifyHostUpgrade);
it("persists a render failure and ignores reports from before retry", verifyRenderFailure);
it(
  "boots CLI installs with accepted compatibility risk and still isolates activation errors",
  verifyAcceptedRiskAtBoot,
);

it("validates manifest slots and checks the Refresh engine unless risk is accepted", () => {
  expect(validateManifest(incompatible, "0.1.0")).toEqual({
    ok: false,
    incompatible: true,
    reason: expect.stringContaining("^9.0.0"),
  });
  expect(validateManifest(incompatible, "0.1.0", { acceptRisk: true }).ok).toBe(true);
  expect(
    validateManifest(unknownSlot, "0.1.0", {
      acceptRisk: true,
    }),
  ).toEqual({ ok: false, reason: expect.stringContaining('["slots"][0]') });
});
