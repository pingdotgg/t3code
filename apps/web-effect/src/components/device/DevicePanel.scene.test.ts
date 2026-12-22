import { DeviceId, type DeviceServiceState, ThreadId } from "@t3tools/contracts";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator, Story } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { I18n } from "../../i18n/I18n.ts";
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

it.effect("shows the empty state, and the no-thread state without asking for anything", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(DevicePanel, props);
    s.shared(I18n, { locale: "en" })
      .subscription(
        "device-state:0",
        DevicePanelMessage.ReceivedDeviceState({
          state: { ...DEVICE_STATE, devices: [] },
        }),
      )
      .expect(Locator.text("No simulators or emulators were found on this environment."))
      .toExist()
      .expect(HtmlLocator.role("button", { name: "Refresh devices" }))
      .toExist();

    const none = yield* HtmlScene.make(DevicePanel, { ...props, threadId: null });
    none
      .shared(I18n, { locale: "en" })
      .expect(Locator.text("Devices are only available from a thread."))
      .toExist();
    assert.deepStrictEqual(none.current.emitted, []);
    assert.deepStrictEqual(none.current.pending, []);
  }),
);

it.effect("names a group with a physical device as devices and tags the device", () =>
  Effect.gen(function* () {
    const [iphone, pixel] = DEVICE_STATE.devices;
    const s = yield* HtmlScene.make(DevicePanel, props);
    s.shared(I18n, { locale: "en" })
      .subscription(
        "device-state:0",
        DevicePanelMessage.ReceivedDeviceState({
          state: {
            ...DEVICE_STATE,
            devices: [{ ...iphone!, physical: true }, pixel!],
          },
        }),
      )
      .expect(Locator.text("iOS Devices"))
      .toExist()
      .expect(Locator.text("Android Emulators"))
      .toExist()
      .expect(Locator.text("· iOS 26.1 · Physical · Running"))
      .toExist();
  }),
);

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
