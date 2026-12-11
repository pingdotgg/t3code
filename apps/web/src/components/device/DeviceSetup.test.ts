import type { DeviceServiceState } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { deviceHubReadiness, platformSetupStatus } from "./DeviceSetup";

const deviceState = (overrides: Partial<DeviceServiceState> = {}): DeviceServiceState => ({
  hosts: [
    {
      id: "local",
      kind: "local",
      label: "This machine",
      hubInstalled: false,
      agentDeviceInstalled: false,
      platforms: [
        { platform: "ios", available: true },
        { platform: "android", available: true },
      ],
    },
  ],
  hostStatus: "ready",
  hostStatuses: {},
  devices: [],
  sessions: [],
  onboardingCompleted: false,
  agentAccessEnabled: false,
  hubBasePath: "/api/device-hub",
  revision: 0,
  ...overrides,
});

describe("device setup guidance", () => {
  it("counts a remote device host when this machine has no simulator tooling", () => {
    const state = deviceState({
      hostStatus: "idle",
      hostStatuses: { macmini: { status: "ready" } },
      hosts: [
        {
          ...deviceState().hosts[0]!,
          platforms: [
            { platform: "ios", available: false, reason: "Xcode was not found." },
            { platform: "android", available: false, reason: "Android SDK was not found." },
          ],
        },
        {
          id: "macmini",
          kind: "ssh",
          label: "Mac Mini",
          hubInstalled: true,
          agentDeviceInstalled: true,
          platforms: [
            { platform: "ios", available: true },
            { platform: "android", available: false, reason: "Android SDK was not found." },
          ],
        },
      ],
      devices: [
        {
          hostId: "macmini",
          id: "iphone",
          platform: "ios",
          name: "iPhone 16 Pro",
          version: "iOS 27.0",
          booted: true,
          physical: false,
        },
      ],
    });
    expect(deviceHubReadiness(state).ready).toBe(true);
    expect(platformSetupStatus(state, "ios")).toEqual({
      ready: true,
      message: "Xcode and iOS Simulator are available on Mac Mini.",
    });
    expect(platformSetupStatus(state, "android").ready).toBe(false);
  });

  it("surfaces a Namespace Mac's missing-simulator diagnostic instead of saying no Mac is running", () => {
    const namespaceHost = {
      id: "namespace",
      kind: "namespace" as const,
      label: "Namespace Macs",
      hubInstalled: true,
      agentDeviceInstalled: false,
      platforms: [
        { platform: "ios" as const, available: true },
        {
          platform: "android" as const,
          available: false,
          reason: "Namespace Macs run iOS Simulators only.",
        },
      ],
    };
    const localHost = {
      ...deviceState().hosts[0]!,
      platforms: [
        { platform: "ios" as const, available: false, reason: "Xcode was not found." },
        { platform: "android" as const, available: false, reason: "Android SDK was not found." },
      ],
    };

    const emptyMacState = deviceState({
      hostStatus: "idle",
      hosts: [localHost, namespaceHost],
      hostStatuses: {
        namespace: {
          status: "ready",
          detail:
            "vios-p22-driver (tkbgdh6fp4seo) has no iOS Simulators. Create one there with Xcode or xcrun simctl create.",
        },
      },
      devices: [],
    });
    expect(platformSetupStatus(emptyMacState, "ios")).toEqual({
      ready: false,
      message:
        "vios-p22-driver (tkbgdh6fp4seo) has no iOS Simulators. Create one there with Xcode or xcrun simctl create.",
    });

    const noMacState = deviceState({
      hostStatus: "idle",
      hosts: [localHost, namespaceHost],
      hostStatuses: { namespace: { status: "ready" } },
      devices: [],
    });
    expect(platformSetupStatus(noMacState, "ios")).toEqual({
      ready: false,
      message:
        "No Mac is running for Namespace Macs. Start one in Namespace, such as with ios-verify, then refresh.",
    });
  });
});
