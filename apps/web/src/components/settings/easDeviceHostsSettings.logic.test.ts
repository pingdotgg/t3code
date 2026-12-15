import { describe, expect, it } from "vite-plus/test";

import { newEasDeviceHost, updateEasDeviceHosts } from "./easDeviceHostsSettings.logic";

describe("Expo device host settings", () => {
  it("keeps each environment's own token when a save leaves the token unchanged", () => {
    const edited = { ...newEasDeviceHost("eas"), label: "Renamed", accessToken: "" };
    const elsewhere = { ...newEasDeviceHost("eas"), accessToken: "••••••" };
    expect(updateEasDeviceHosts([elsewhere], edited, false, true)).toEqual([
      { ...edited, accessToken: "••••••" },
    ]);
    expect(updateEasDeviceHosts([], { ...edited, accessToken: "••••••" }, false, true)).toEqual([
      { ...edited, accessToken: "" },
    ]);
  });
});
