import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  RelayDeviceRegistrationRequest,
  RelayManagedEndpointProviderKind,
  RelayManagedEndpointRuntimeConfig,
} from "./relay.ts";

const decodeDevice = Schema.decodeUnknownExit(RelayDeviceRegistrationRequest);
const decodeProvider = Schema.decodeUnknownExit(RelayManagedEndpointProviderKind);
const decodeRuntime = Schema.decodeUnknownExit(RelayManagedEndpointRuntimeConfig);
const device = {
  deviceId: "device",
  label: "Phone",
  pushToken: "token",
  preferences: {
    notificationsEnabled: true,
    liveActivitiesEnabled: true,
    notifyOnApproval: true,
    notifyOnInput: true,
    notifyOnCompletion: true,
    notifyOnFailure: true,
  },
};

describe("mobile device platforms", () => {
  it("rejects missing platform versions and Apple activity tokens on Android", () => {
    expect(decodeDevice({ ...device, platform: "ios" })._tag).toBe("Failure");
    expect(decodeDevice({ ...device, platform: "android" })._tag).toBe("Failure");
    expect(
      decodeDevice({
        ...device,
        platform: "android",
        androidApiLevel: 36,
        pushToStartToken: "apple-token",
      })._tag,
    ).toBe("Failure");
  });
});

describe("managed endpoint providers", () => {
  it("accepts only libp2p managed runtimes and keeps manual endpoints activity-only", () => {
    for (const providerKind of ["libp2p_tunnel", "manual", "cloudflare_tunnel", "t3_relay"]) {
      expect(decodeProvider(providerKind)._tag).toBe(
        providerKind === "libp2p_tunnel" || providerKind === "manual" ? "Success" : "Failure",
      );
      expect(decodeRuntime({ providerKind, connectorToken: "token" })._tag).toBe(
        providerKind === "libp2p_tunnel" ? "Success" : "Failure",
      );
    }
  });
});
