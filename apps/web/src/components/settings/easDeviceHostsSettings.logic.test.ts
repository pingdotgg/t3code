import { describe, expect, it } from "vite-plus/test";

import {
  easDeviceHostRemoved,
  newEasDeviceHost,
  updateEasDeviceHosts,
} from "./easDeviceHostsSettings.logic";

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

  it("reports a host as removed only when every loaded environment dropped it", () => {
    const host = newEasDeviceHost("eas");
    expect(easDeviceHostRemoved([[], [host]], host.id)).toBe(false);
    expect(easDeviceHostRemoved([[], []], host.id)).toBe(true);
    expect(easDeviceHostRemoved([], host.id)).toBe(false);
  });
});
