import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { DeviceId, LOCAL_DEVICE_HOST_ID } from "@t3tools/contracts/device";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { thread } from "../testkit/FakeServer.ts";
import { makePlayApp, PlayServers } from "../testkit/PlayApp.ts";
import type { DevicesOptions } from "../testkit/server/Devices.ts";
import * as SettingsCoreApi from "../src/services/SettingsCoreApi.ts";

const THREAD = ThreadId.make("thread-1");
const mod = () => (isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true });

const devicesApp = (
  onboardingCompleted: boolean,
  floating = false,
  hostStatuses?: DevicesOptions["hostStatuses"],
) =>
  Layer.mergeAll(
    makePlayApp({
      url: "/local/thread-1",
      // Unless floating, an agent's device opens as a panel tab rather than over the chat.
      storage: {
        local: {
          "t3code:client-settings:v1": `{"browserAutoShowFloatingPreview":${floating}}`,
        },
      },
      primary: {
        shell: { threads: [thread({ id: THREAD, projectId: "proj-1", title: "Try Effect UI" })] },
        serverConfig: { settings: { ...DEFAULT_SERVER_SETTINGS, enableDeviceSupport: true } },
        devices: {
          onboardingCompleted,
          ...(hostStatuses === undefined ? {} : { hostStatuses }),
          devices: [
            {
              id: DeviceId.make("ios-17-pro"),
              platform: "ios",
              name: "iPhone 17 Pro",
              version: "iOS 26.1",
              booted: true,
              physical: false,
            },
            {
              id: DeviceId.make("ios-se"),
              platform: "ios",
              name: "iPhone SE",
              version: "iOS 26.1",
              booted: false,
              physical: false,
            },
            {
              id: DeviceId.make("pixel-9"),
              platform: "android",
              name: "Pixel 9",
              version: "Android 16",
              booted: true,
              physical: false,
            },
          ],
        },
      },
    }),
    TestGlobalEvents.layer,
  );

const togglePanel = { ...mod(), alt: true };

it.effect(
  "the device tab walks setup before the first device, then a picked device becomes its own tab with its tools",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.press("b", togglePanel);
      yield* play.click(HtmlLocator.role("button", { name: /^Device/ }));

      yield* play.expect(Locator.text("Set up devices", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Continue" }));
      yield* play.expect(Locator.text("Check simulator support", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Continue" }));
      yield* play.expect(Locator.text("Allow agent control", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Done" }));

      yield* play.expect(Locator.text("iOS Simulators", { exact: false })).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Start iPhone SE" })).toExist();
      // Running devices lead, whatever their platform, as apps/web.
      assert.deepStrictEqual(
        Locator.all(play.root.container, Locator.tag("h3")).map((heading) =>
          Locator.textOf(heading),
        ),
        ["Running", "iOS Simulators"],
      );
      yield* play.click(HtmlLocator.role("button", { name: "Open iPhone 17 Pro" }));
      // The picking tab becomes the device's.
      yield* play.expect(HtmlLocator.role("tab", { name: "iPhone 17 Pro" })).toExist();
      yield* play.expect(HtmlLocator.role("tab", { name: "Device" })).toBeAbsent();
      yield* play
        .expect(HtmlLocator.role("application", { name: "iOS Simulator screen" }))
        .toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Device tools" }));
      yield* play.expect(Locator.text("Overlay element frames", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Close tools" }));
      yield* play.expect(Locator.text("Overlay element frames", { exact: false })).toBeAbsent();

      yield* play.click(HtmlLocator.role("button", { name: "Close iPhone 17 Pro" }));
      yield* play.expect(HtmlLocator.role("tab", { name: "iPhone 17 Pro" })).toBeAbsent();
    }).pipe(Effect.provide(devicesApp(false))),
);

it.effect("a device the agent opens comes up in front in its thread's panel", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const server = (yield* PlayServers).primary;
    yield* play.expect(HtmlLocator.role("complementary", { name: "Sidebar" })).toExist();
    server.devices.agentOpens(THREAD, "ios-17-pro");
    yield* play
      .expect(HtmlLocator.role("tab", { name: "iPhone 17 Pro" }))
      .toHaveAttribute("aria-selected", "true");
  }).pipe(Effect.provide(devicesApp(true))),
);

it.effect(
  "a device the agent opens floats over its thread's chat until moved into the panel or its session ends, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const server = (yield* PlayServers).primary;
      const floating = HtmlLocator.role("region", { name: "Floating device preview" });
      const tab = HtmlLocator.role("tab", { name: "iPhone 17 Pro" });
      yield* play.expect(HtmlLocator.role("complementary", { name: "Sidebar" })).toExist();
      server.devices.agentOpens(THREAD, "ios-17-pro");
      yield* play.expect(floating).toExist();
      yield* play.expect(tab).toBeAbsent();
      // A float whose session ends closes.
      server.devices.agentCloses(THREAD, "ios-17-pro");
      yield* play.expect(floating).toBeAbsent();

      server.devices.agentOpens(THREAD, "ios-17-pro");
      yield* play.expect(floating).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Open preview in right panel" }));
      yield* play.expect(floating).toBeAbsent();
      yield* play.expect(tab).toExist();
    }).pipe(Effect.provide(devicesApp(true, true))),
);

it.effect(
  "a saved setting this build cannot read falls back to its default, and the rest still load, as apps/web",
  () =>
    Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      const settings = yield* Stream.runHead(core.clientSettings);
      assert.isFalse(Option.getOrThrow(settings).browserAutoShowFloatingPreview);
    }).pipe(
      Effect.provide(
        makePlayApp({
          url: "/",
          storage: {
            local: {
              "t3code:client-settings:v1": `{"browserAutoShowFloatingPreview":false,"followUpBehavior":"teleport"}`,
            },
          },
        }),
      ),
    ),
);

it.effect(
  "a host that failed for a platform's missing tools names them without the connection advice, as apps/web (#67829)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.press("b", togglePanel);
      yield* play.click(HtmlLocator.role("button", { name: /^Device/ }));
      yield* play.expect(HtmlLocator.role("alert")).toHaveText(/No Android SDK/);
      yield* play
        .expect(Locator.text("Check the host connection and network access", { exact: false }))
        .toBeAbsent();
    }).pipe(
      Effect.provide(
        devicesApp(true, false, {
          [LOCAL_DEVICE_HOST_ID]: { status: "failed", detail: "No Android SDK" },
        }),
      ),
    ),
);
