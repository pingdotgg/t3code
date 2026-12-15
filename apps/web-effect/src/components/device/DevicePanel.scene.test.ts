import { ThreadId } from "@t3tools/contracts";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator, Story } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { I18n } from "../../i18n/I18n.ts";
import * as DeviceApiFixtures from "../../services/DeviceApi.test-fixtures.ts";
import { DevicePanel, DevicePanelEvents, DevicePanelMessage } from "./DevicePanel.ts";
import { deviceKey } from "./deviceLogic.ts";

const props = { threadId: ThreadId.make("thread-1"), theme: "dark" } as const;

it.effect("shows the empty state, and the no-thread state without asking for anything", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(DevicePanel, props);
    s.shared(I18n, { locale: "en" })
      .subscription(
        "device-state:0",
        DevicePanelMessage.ReceivedDeviceState({
          state: { ...DeviceApiFixtures.MEMORY_DEVICE_STATE, devices: [] },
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
    const [iphone, pixel] = DeviceApiFixtures.MEMORY_DEVICE_STATE.devices;
    const s = yield* HtmlScene.make(DevicePanel, props);
    s.shared(I18n, { locale: "en" })
      .subscription(
        "device-state:0",
        DevicePanelMessage.ReceivedDeviceState({
          state: {
            ...DeviceApiFixtures.MEMORY_DEVICE_STATE,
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

it("stopping the device a thread's tab shows closes the tab, as apps/web (#56086)", () => {
  {
    const [iphone, pixel] = DeviceApiFixtures.MEMORY_DEVICE_STATE.devices;
    const key = deviceKey(iphone!);
    const s = Story.start(DevicePanel, props)
      .send(
        DevicePanelMessage.ReceivedDeviceState({ state: DeviceApiFixtures.MEMORY_DEVICE_STATE }),
      )
      .send(DevicePanelMessage.SucceededOpenDevice({ threadId: props.threadId, key }));
    s.send(
      DevicePanelMessage.CompletedStopDevices({
        keys: [deviceKey(pixel!)],
        stopped: [deviceKey(pixel!)],
        error: null,
      }),
    );
    assert.strictEqual(s.model.targets[props.threadId], key);
    s.send(
      DevicePanelMessage.CompletedStopDevices({ keys: [key], stopped: [key], error: null }),
    ).emitted(DevicePanelEvents.RequestedClose());
    assert.isUndefined(s.model.targets[props.threadId]);
  }
});
