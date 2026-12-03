import { ThreadId } from "@t3tools/contracts";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { DevicePanel, DevicePanelProps } from "./components/device/DevicePanel.ts";
import { I18n } from "./i18n/I18n.ts";
import * as DeviceApiFixtures from "./services/DeviceApi.test-fixtures.ts";

const rect = { x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0 };

// TestHost has no element operations; the setup dialog's focus handling needs one.
const FakeHtmlHost = Layer.succeed(Html.Host, {
  focus: () => {},
  blur: () => {},
  scrollIntoView: () => {},
  measure: () => rect,
  select: () => {},
  requestSubmit: () => true,
  showPicker: () => true,
});

const layerWith = (state = DeviceApiFixtures.MEMORY_DEVICE_STATE) =>
  Layer.mergeAll(DeviceApiFixtures.makeMemory(state), FakeHtmlHost).pipe(
    Layer.provideMerge(TestHost.layer()),
  );

// The panel reads the UI locale from the I18n owner App puts above it.
const HostedDevicePanel = Html.component({
  name: "HostedDevicePanel",
  props: DevicePanelProps,
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => I18n(h, { props: {}, view: () => DevicePanel(h, { props: h.props }) }),
});

it.effect("lists devices by platform and opens one into its workspace", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedDevicePanel, {
      threadId: ThreadId.make("thread-1"),
      theme: "dark",
    });

    yield* play.expect(Locator.text("iOS Simulators")).toExist();
    yield* play.expect(Locator.text("Android Emulators")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Start Pixel 9" })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Stop iPhone 17 Pro" })).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Open iPhone 17 Pro" }));
    yield* play.expect(HtmlLocator.role("application", { name: "iOS Simulator screen" })).toExist();
    yield* play.expect(Locator.text("Connecting video…")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Device tools" })).toExist();
    yield* play.expect(Locator.text("iOS Simulators")).toBeAbsent();

    yield* play.click(HtmlLocator.role("button", { name: "Device tools" }));
    yield* play.expect(Locator.text("Overlay element frames")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Close tools" }));
    yield* play.expect(Locator.text("Overlay element frames")).toBeAbsent();
  }).pipe(Effect.provide(layerWith())),
);

it.effect("walks the setup wizard before the first device", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedDevicePanel, {
      threadId: ThreadId.make("thread-1"),
      theme: "light",
    });

    yield* play.expect(Locator.text("Set up devices")).toExist();
    yield* play.expect(Locator.text("Device hub is ready.")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Continue", hidden: true }));
    yield* play.expect(Locator.text("Check simulator support")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Continue", hidden: true }));
    yield* play.expect(Locator.text("Allow agent control")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Done", hidden: true }));

    yield* play.expect(Locator.text("Set up devices")).toBeAbsent();
    yield* play.expect(Locator.text("iOS Simulators")).toExist();
  }).pipe(
    Effect.provide(
      layerWith({ ...DeviceApiFixtures.MEMORY_DEVICE_STATE, onboardingCompleted: false }),
    ),
  ),
);

it.effect("shows the empty and no-thread states", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedDevicePanel, {
      threadId: ThreadId.make("thread-1"),
      theme: "dark",
    });
    yield* play
      .expect(Locator.text("No simulators or emulators were found on this environment."))
      .toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Refresh devices" })).toExist();

    const none = yield* HtmlPlay.make(HostedDevicePanel, { threadId: null, theme: "dark" });
    yield* none.expect(Locator.text("Devices are only available from a thread.")).toExist();
    assert.deepStrictEqual(none.root.emitted, []);
  }).pipe(Effect.provide(layerWith({ ...DeviceApiFixtures.MEMORY_DEVICE_STATE, devices: [] }))),
);
