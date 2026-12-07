import {
  DEFAULT_CLIENT_SETTINGS,
  type DesktopBridge,
  type DesktopSnapShotState,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as DesktopHostFixtures from "../../../services/DesktopHost.test-fixtures.ts";
import * as SnapShots from "../../../services/desktop/SnapShots.ts";
import * as SettingsCoreApi from "../../../services/SettingsCoreApi.ts";
import * as SettingsCoreApiFixtures from "../../../services/SettingsCoreApi.test-fixtures.ts";
import { EnableForSetup, PrepareSetup, SaveSettings } from "./SnapShotDesktopSettings.ts";
import { Message } from "./snapShotModel.ts";

// The setup Commands over a fake desktop bridge: no OS prompt, capture or settings write happens.

const gnomeReady: DesktopSnapShotState = {
  mode: "portal",
  linuxBackend: "gnome-extension",
  shortcut: DEFAULT_CLIENT_SETTINGS.snapShotShortcut,
  shortcutRegistered: true,
  shortcutMessage: null,
  message: null,
  gnomeExtension: { status: "enabled", message: "" },
};

const mac: DesktopSnapShotState = {
  mode: "direct",
  shortcut: DEFAULT_CLIENT_SETTINGS.snapShotShortcut,
  shortcutRegistered: true,
  shortcutMessage: null,
  message: null,
  macPermissions: { screenRecording: true, accessibility: false },
};

const run = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | SettingsCoreApi.SettingsCoreApi
    | SnapShots.SnapShots
    | PrepareSetup
    | EnableForSetup
    | SaveSettings
  >,
  bridge: Partial<DesktopBridge>,
  enabled: boolean,
) =>
  Effect.gen(function* () {
    const result = yield* effect;
    const core = yield* SettingsCoreApi.SettingsCoreApi;
    const settings = yield* Stream.runHead(core.clientSettings);
    return { result, enabled: Option.getOrThrow(settings).snapShotEnabled };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(PrepareSetup.layer, EnableForSetup.layer, SaveSettings.layer).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            SettingsCoreApiFixtures.makeMemory({ client: { snapShotEnabled: enabled } }),
            SnapShots.layerFor(DesktopHostFixtures.fakeDesktopBridge(bridge)),
          ),
        ),
      ),
    ),
  );

it.effect("setup that would skip Access turns capture on first, so Finish later can undo it", () =>
  Effect.gen(function* () {
    const { result, enabled } = yield* run(
      PrepareSetup.make({ requested: "resume", enabled: false }).effect,
      { getSnapShotState: async () => gnomeReady },
      false,
    );
    assert.deepStrictEqual(
      result,
      Message.OpenedSetup({ step: "shortcut", wasEnabled: false, state: gnomeReady, error: null }),
    );
    assert.isTrue(enabled);
  }),
);

it.effect("macOS always opens at Access and leaves capture off until Continue", () =>
  Effect.gen(function* () {
    const { result, enabled } = yield* run(
      PrepareSetup.make({ requested: "shortcut", enabled: false }).effect,
      { getSnapShotState: async () => mac },
      false,
    );
    assert.deepStrictEqual(
      result,
      Message.OpenedSetup({ step: "access", wasEnabled: false, state: mac, error: null }),
    );
    assert.isFalse(enabled);
  }),
);

it.effect("a check that fails after capture turned on still opens setup at Access", () =>
  Effect.gen(function* () {
    let reads = 0;
    const { result, enabled } = yield* run(
      PrepareSetup.make({ requested: "resume", enabled: false }).effect,
      {
        getSnapShotState: async () => {
          reads += 1;
          if (reads > 1) throw new Error("Desktop went away");
          return gnomeReady;
        },
      },
      false,
    );
    assert.deepStrictEqual(
      result,
      Message.OpenedSetup({
        step: "access",
        wasEnabled: false,
        state: null,
        error: "Desktop went away",
      }),
    );
    assert.isTrue(enabled);
  }),
);

it.effect(
  "Continue on macOS takes the test capture, asks for permissions and turns capture on",
  () =>
    Effect.gen(function* () {
      const calls: Array<string> = [];
      const { result, enabled } = yield* run(
        EnableForSetup.make({
          testMacCapture: true,
          resumeWasEnabled: null,
          requestPermissions: true,
          includeAccessibility: false,
          turnOn: true,
        }).effect,
        {
          getSnapShotState: async () => mac,
          setupSnapShot: async (action) => {
            calls.push(action);
          },
          requestSnapShotPermissions: async (includeAccessibility) => {
            calls.push(`permissions ${includeAccessibility}`);
          },
        },
        false,
      );
      assert.deepStrictEqual(calls, ["test-mac-capture", "permissions false"]);
      assert.deepStrictEqual(result, Message.EnabledForSetup({ state: mac, verified: true }));
      assert.isTrue(enabled);
    }),
);

it.effect("closing unfinished setup that turned capture on turns it back off", () =>
  Effect.gen(function* () {
    const { result, enabled } = yield* run(
      SaveSettings.make({ enabled: false, requestPermissions: false, after: "close-setup" }).effect,
      { getSnapShotState: async () => mac },
      true,
    );
    assert.deepStrictEqual(result, Message.ClosedSetup({ state: mac }));
    assert.isFalse(enabled);
  }),
);
