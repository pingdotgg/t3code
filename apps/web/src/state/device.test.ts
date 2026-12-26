import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { needsDeviceSetup } from "../components/chat/useRightPanelActions";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { deviceEnvironment, readLoadedDeviceState } from "./device";

describe("device state demand gating", () => {
  it("reads null without mounting device.subscribeState when unloaded", () => {
    const environmentId = EnvironmentId.make("env-device-unloaded-test");
    const atom = deviceEnvironment.state({ environmentId, input: {} });

    expect(appAtomRegistry.getNodes().has(atom)).toBe(false);
    expect(readLoadedDeviceState(environmentId)).toBeNull();
    expect(appAtomRegistry.getNodes().has(atom)).toBe(false);
  });

  it("derives setup requirement from server settings when unloaded and prefers loaded state", () => {
    expect(needsDeviceSetup(null, null)).toBe(true);
    expect(
      needsDeviceSetup(null, {
        enableDeviceSupport: false,
        deviceOnboardingCompleted: true,
      }),
    ).toBe(true);
    expect(
      needsDeviceSetup(null, {
        enableDeviceSupport: true,
        deviceOnboardingCompleted: false,
      }),
    ).toBe(true);
    expect(
      needsDeviceSetup(null, {
        enableDeviceSupport: true,
        deviceOnboardingCompleted: true,
      }),
    ).toBe(false);
    expect(
      needsDeviceSetup(
        { onboardingCompleted: true, hostStatus: "disabled" },
        { enableDeviceSupport: true, deviceOnboardingCompleted: true },
      ),
    ).toBe(true);
    expect(
      needsDeviceSetup(
        { onboardingCompleted: true, hostStatus: "ready" },
        { enableDeviceSupport: false, deviceOnboardingCompleted: false },
      ),
    ).toBe(false);
  });
});
