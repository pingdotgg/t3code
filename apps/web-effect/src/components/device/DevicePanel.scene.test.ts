import { DeviceId, type DeviceServiceState } from "@t3tools/contracts/device";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Story from "effect/ui/testing/Story";
import { assert, it } from "@effect/vitest";

import { hostIdOf, host } from "../../services/DeviceApi.ts";
import { DevicePanel, DevicePanelEvents, DevicePanelMessage } from "./DevicePanel.ts";
import { deviceTabId } from "./deviceTarget.ts";
import { deviceKey } from "./deviceLogic.ts";

const DEVICE_STATE: DeviceServiceState = {
  hosts: [host("local", "This Mac", "local", true)],
  hostStatus: "ready",
  hostStatuses: { [hostIdOf("local")]: { status: "ready" } },
  devices: [
    {
      hostId: hostIdOf("local"),
      id: DeviceId.make("ios-17-pro"),
      platform: "ios",
      name: "iPhone 17 Pro",
      version: "iOS 26.1",
      booted: true,
      physical: false,
    },
    {
      hostId: hostIdOf("local"),
      id: DeviceId.make("pixel-9"),
      platform: "android",
      name: "Pixel 9",
      version: "Android 16",
      booted: false,
      physical: false,
    },
  ],
  sessions: [],
  onboardingCompleted: true,
  agentAccessEnabled: false,
  hubBasePath: "/api/device-hub",
  revision: 1,
  supportsHostRetry: true,
};

const props = { threadId: ThreadId.make("thread-1"), theme: "dark" } as const;

it("stopping a device closes its tab in every thread, as apps/web (#56086)", () => {
  {
    const [iphone, pixel] = DEVICE_STATE.devices;
    const key = deviceKey(iphone!);
    const tab = (device: typeof iphone) =>
      deviceTabId({ hostId: device!.hostId, deviceId: device!.id });
    const s = Story.start(DevicePanel, props)
      .send(DevicePanelMessage.ReceivedDeviceState({ state: DEVICE_STATE }))
      .send(DevicePanelMessage.SucceededOpenDevice({ threadId: props.threadId, key }));
    // Another thread's device closes there too, while this thread keeps showing its own.
    s.send(
      DevicePanelMessage.CompletedStopDevices({
        keys: [deviceKey(pixel!)],
        stopped: [deviceKey(pixel!)],
        stoppedTabs: [tab(pixel)],
        error: null,
      }),
    ).emitted(DevicePanelEvents.StoppedDevices({ ids: [tab(pixel)] }));
    assert.strictEqual(s.model.targets[props.threadId], key);
    s.send(
      DevicePanelMessage.CompletedStopDevices({
        keys: [key],
        stopped: [key],
        stoppedTabs: [tab(iphone)],
        error: null,
      }),
    ).emitted(DevicePanelEvents.StoppedDevices({ ids: [tab(iphone)] }));
    assert.isUndefined(s.model.targets[props.threadId]);
  }
});
