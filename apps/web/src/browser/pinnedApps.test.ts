import { describe, it, expect } from "vite-plus/test";
import { ClientSettingsSchema, DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  DEFAULT_BROWSER_PROFILE_ID,
  INCOGNITO_BROWSER_PROFILE_ID,
} from "@t3tools/contracts/browserProfile";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import { changePin, pinAddress, visiblePins } from "./pinnedApps";
const decode = Schema.decodeUnknownSync(ClientSettingsSchema);
const env = EnvironmentId.make("local");
const profileId = DEFAULT_BROWSER_PROFILE_ID;
const app = { environmentId: env, profileId, name: "Reports", url: "https://example.test/reports" };

describe("pinned apps", () => {
  it("trims query and fragment and rejects credentials or non-HTTPS launch URLs", () => {
    expect(pinAddress("example.test/reports?token=temporary#access")?.href).toBe(app.url);
    for (const bad of [
      "https://user:pass@example.test/",
      "javascript:alert(1)",
      "data://example.test",
      "http://example.test/",
      "file:///example.test/test",
      "https://",
    ])
      expect(pinAddress(bad)).toBeNull();
  });
  it("restores pins only in the right profile and environment, renames without duplicating and allows removal", () => {
    const settings = changePin(DEFAULT_CLIENT_SETTINGS, app, true);
    const restored = decode(JSON.parse(JSON.stringify(settings)));
    const renamed = changePin(restored, { ...app, name: "Revised" }, true);
    expect(renamed.browserPinnedApps).toHaveLength(1);
    expect(visiblePins(renamed.browserPinnedApps, env, profileId)[0]?.name).toBe("Revised");
    expect(
      visiblePins(renamed.browserPinnedApps, EnvironmentId.make("remote"), profileId),
    ).toHaveLength(0);
    expect(visiblePins(renamed.browserPinnedApps, env, "work")).toHaveLength(0);
    expect(changePin(renamed, app, false).browserPinnedApps).toHaveLength(0);
    expect(() =>
      changePin(settings, { ...app, profileId: INCOGNITO_BROWSER_PROFILE_ID }, true),
    ).toThrow();
    expect(() => changePin(settings, { ...app, profileId: "deleted" }, true)).toThrow();
    expect(visiblePins([{ ...app, url: "javascript:alert(1)" }], env, profileId)).toEqual([]);
  });
});
