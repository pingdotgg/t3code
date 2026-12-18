import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts";
import { Component } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AtomRegistry } from "effect/reactivity";
import * as Schema from "effect/Schema";

import { DiffView, DiffViewProps } from "./components/DiffView.ts";
import {
  freshDeviceSessions,
  pendingAgentDevicesAtom,
  QueueAgentDevice,
  trackingUserDeviceOpen,
} from "./components/device/agentOpenedDevices.ts";
import { DevicePanel, DevicePanelProps } from "./components/device/DevicePanel.ts";
import { I18n } from "./i18n/I18n.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";
import * as DeviceApiFixtures from "./services/DeviceApi.test-fixtures.ts";
import { memoryEnvironmentId } from "./services/T3Server.test-fixtures.ts";
import { Confirmations } from "./ui/Confirmations.ts";
import { ImageLightbox } from "./ui/ImageLightbox.ts";
import { Toast } from "./ui/index.ts";

const layerWith = (state = DeviceApiFixtures.MEMORY_DEVICE_STATE) =>
  LayersFixtures.makeTestWith({}, DeviceApiFixtures.makeMemory(state));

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
    yield* play.click(HtmlLocator.role("button", { name: "Continue" }));
    yield* play.expect(Locator.text("Check simulator support")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Continue" }));
    yield* play.expect(Locator.text("Allow agent control")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Done" }));

    yield* play.expect(Locator.text("Set up devices")).toBeAbsent();
    yield* play.expect(Locator.text("iOS Simulators")).toExist();
  }).pipe(
    Effect.provide(
      layerWith({ ...DeviceApiFixtures.MEMORY_DEVICE_STATE, onboardingCompleted: false }),
    ),
  ),
);

const HostedPanel = Html.component({
  name: "HostedPanel",
  props: DiffViewProps,
  model: Schema.Null,
  message: Schema.Never,
})
  .make({
    init: () => null,
    update: ($) => $.model,
    view: (h) =>
      I18n(h, {
        props: {},
        view: () =>
          Toast.Provider(h, {
            children: [
              Toast.ScopedOwner(h, {
                props: { scope: null },
                view: () => DiffView(h, { props: h.props }),
              }),
            ],
          }),
      }),
  })
  .pipe(Component.provide([Confirmations.layer, ImageLightbox.layer]));

it.effect(
  "a device opened from the panel's device tab becomes its own tab, and closing it stays in apps/web's store",
  () => {
    const values = new Map<string, string>();
    return Effect.gen(function* () {
      vi.stubGlobal("window", {
        ...globalThis.window,
        // The spread drops prototype methods; the right panel listens for other tabs' writes.
        addEventListener: () => {},
        removeEventListener: () => {},
        localStorage: {
          get length() {
            return values.size;
          },
          key: (index: number) => [...values.keys()][index] ?? null,
          getItem: (key: string) => values.get(key) ?? null,
          setItem: (key: string, value: string) => void values.set(key, value),
          removeItem: (key: string) => void values.delete(key),
          clear: () => values.clear(),
        },
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
      const threadId = ThreadId.make("thread-device-tab");
      const play = yield* HtmlPlay.make(HostedPanel, {
        cwd: "/repo/acme",
        files: [],
        theme: "dark",
        threadId,
        environmentId: memoryEnvironmentId,
      });
      yield* play.click(HtmlLocator.role("button", { name: /^Device/ }));
      yield* play.click(HtmlLocator.role("button", { name: "Open iPhone 17 Pro" }));
      // The device panel reports the device it opened; the picking tab becomes the device's.
      yield* play.expect(HtmlLocator.role("tab", { name: "iPhone 17 Pro" })).toExist();
      yield* play.expect(HtmlLocator.role("tab", { name: "Device" })).toBeAbsent();

      yield* play.click(HtmlLocator.role("button", { name: "Close iPhone 17 Pro" }));
      yield* play.expect(HtmlLocator.role("tab", { name: "iPhone 17 Pro" })).toBeAbsent();
      // apps/web's dismissedDeviceSurfaceIds: the picking tab it replaced, then the closed tab.
      const key = scopedThreadKey({ environmentId: memoryEnvironmentId, threadId });
      assert.include(
        values.get("t3code:right-panel-state:v2"),
        JSON.stringify({ dismissedDeviceSurfaceIds: ["device", "device:local:ios-17-pro"] }).slice(
          1,
          -1,
        ),
      );
      assert.include(values.get("t3code:right-panel-state:v2"), JSON.stringify(key));
    }).pipe(Effect.scoped, Effect.provide(layerWith()));
  },
);

it.effect("a device the picker is opening is not taken as one the agent opened", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread-1");
    const [device] = DeviceApiFixtures.MEMORY_DEVICE_STATE.devices;
    assert.isDefined(device);
    const started = {
      ...DeviceApiFixtures.MEMORY_DEVICE_STATE,
      sessions: [
        {
          threadId,
          hostId: device.hostId,
          deviceId: device.id,
          platform: device.platform,
          openedAt: "2026-12-09T10:00:00.000Z",
        },
      ],
    };
    const fresh = (tracked: boolean) => {
      const baselines = new Map();
      freshDeviceSessions(baselines, memoryEnvironmentId, DeviceApiFixtures.MEMORY_DEVICE_STATE);
      const read = Effect.sync(() => freshDeviceSessions(baselines, memoryEnvironmentId, started));
      return tracked
        ? trackingUserDeviceOpen({ threadId, hostId: device.hostId, deviceId: device.id }, read)
        : read;
    };
    assert.lengthOf(yield* fresh(false), 1);
    assert.lengthOf(yield* fresh(true), 0);
  }),
);

// apps/web's openDevice saves the tab in its store at once, so a reload keeps it.
it.effect("a device the agent opens is saved in its thread's panel before the panel shows", () => {
  const values = new Map<string, string>([
    [
      "t3code.effect.rightPanel.thread-1",
      JSON.stringify({
        surfaces: [
          { id: "diff", kind: "diff", path: "", revealLine: 0 },
          { id: "device", kind: "device", path: "", revealLine: 0 },
        ],
        activeId: "diff",
      }),
    ],
  ]);
  return Effect.gen(function* () {
    const storage = {
      get length() {
        return values.size;
      },
      key: (index: number) => [...values.keys()][index] ?? null,
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
      removeItem: (key: string) => void values.delete(key),
      clear: () => values.clear(),
    };
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("window", { localStorage: storage });
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
    const target = {
      hostId: "mac",
      deviceId: "sim-1",
      platform: "ios",
      name: "iPhone 17",
    } as const;
    const thread = { environmentId: memoryEnvironmentId, threadId: ThreadId.make("thread-1") };
    yield* QueueAgentDevice.make({ opened: { thread, target } }).effect;
    // The picking tab becomes the device's, in front.
    // The saved panel names its environment, so stopping the device closes only its tabs.
    assert.deepStrictEqual(JSON.parse(values.get("t3code.effect.rightPanel.thread-1") ?? "null"), {
      environmentId: memoryEnvironmentId,
      surfaces: [
        { id: "diff", kind: "diff", path: "", revealLine: 0 },
        { id: "device:mac:sim-1", kind: "device", path: "", revealLine: 0, device: target },
      ],
      activeId: "device:mac:sim-1",
    });
    const registry = yield* AtomRegistry.AtomRegistry;
    assert.deepStrictEqual(registry.get(pendingAgentDevicesAtom(scopedThreadKey(thread))), [
      { target, automatic: true },
    ]);
  }).pipe(
    Effect.scoped,
    Effect.provide(QueueAgentDevice.layer.pipe(Layer.provideMerge(AtomRegistry.layer))),
  );
});
