import { Router } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { HtmlLocator, HtmlPlay } from "@effect/ui/html/testing";
import { Locator, TestHost } from "@effect/ui/testing";
import { assert, it } from "@effect/vitest";
import type { DesktopBridge, DesktopSnapShotState, DesktopUpdateState } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { SnapShotDesktopSettings } from "./components/desktop/snapshot/SnapShotDesktopSettings.ts";
import * as SnapShots from "./components/desktop/snapshot/SnapShots.ts";
import { DesktopUpdateSettingsRows } from "./components/desktop/updates/DesktopUpdateSettingsRows.ts";
import * as UpdateTracks from "./components/desktop/updates/UpdateTracks.ts";
import { I18n } from "./i18n/I18n.ts";
import { AppRoute } from "./routes.ts";
import * as DesktopHost from "./services/DesktopHost.ts";
import * as Layers from "./services/layers.ts";
import * as SettingsCoreApi from "./services/SettingsCoreApi.ts";
import * as T3Server from "./services/T3Server.ts";
import { Confirm } from "./ui/index.ts";
import * as Toast from "./ui/Toast.ts";

const NIGHTLY = "9.9.0-nightly.20261130.1";

const stable: DesktopUpdateState = {
  enabled: true,
  status: "up-to-date",
  channel: "latest",
  currentVersion: "1.0.0",
  hostArch: "arm64",
  appArch: "arm64",
  runningUnderArm64Translation: false,
  availableVersion: null,
  downloadedVersion: null,
  releaseNotes: [],
  omittedReleaseCount: 0,
  downloadPercent: null,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
};

const UpdatesHarness = Html.component({
  name: "UpdatesHarness",
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: {},
  view: (h) =>
    I18n(h, {
      props: {},
      view: () =>
        Toast.Provider(h, {
          children: [
            DesktopUpdateSettingsRows(h, { props: { fallbackVersion: null } }),
            Confirm.Host(h),
          ],
        }),
    }),
});

const SnapShotHarness = Html.component({
  name: "SnapShotHarness",
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: {},
  view: (h) =>
    I18n(h, {
      props: {},
      view: () => Toast.Provider(h, { children: [SnapShotDesktopSettings(h, { props: {} })] }),
    }),
});

it.effect("switching tracks saves the track only once the database check passes", () => {
  const calls: Array<string> = [];
  const listeners = new Set<(state: DesktopUpdateState) => void>();
  let state = stable;
  const push = (next: DesktopUpdateState) => {
    state = next;
    for (const listener of listeners) listener(next);
  };
  const bridge: Partial<DesktopBridge> = {
    getUpdateState: async () => state,
    onUpdateState: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getLocalEnvironmentBootstraps: () => [],
    getLocalEnvironmentEnabled: () => true,
    setUpdateChannel: async (channel, minimumVersion) => {
      calls.push(`track ${channel} ${minimumVersion}`);
      push({ ...state, channel, status: "available", availableVersion: NIGHTLY });
      return state;
    },
    downloadUpdate: async () => {
      calls.push("download");
      push({ ...state, status: "downloaded", downloadedVersion: NIGHTLY });
      return { accepted: true, completed: true, state };
    },
    installUpdate: async (expectedVersion) => {
      calls.push(`install ${expectedVersion}`);
      return { accepted: true, completed: true, state };
    },
  };
  // The hosted server's database is at migration 60; the first release lookup predates it.
  let releaseMigration = 50;
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(UpdatesHarness, {});
    yield* play.expect(Locator.text("Update track")).toExist();

    yield* play.change(HtmlLocator.label("Update track"), "nightly");
    yield* play
      .expect(
        Locator.text(
          `This app cannot switch: its database has changes ${NIGHTLY} does not support yet; stay on Stable until Nightly has them.`,
        ),
      )
      .toExist();
    assert.deepStrictEqual(calls, []);

    releaseMigration = 70;
    yield* play.change(HtmlLocator.label("Update track"), "nightly");
    yield* play.expect(Locator.text("Switch to Nightly?")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Switch to Nightly" }));
    yield* play.expect(Locator.text("Install")).toExist();
    assert.deepStrictEqual(calls, [`track nightly ${NIGHTLY}`, "download", `install ${NIGHTLY}`]);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        T3Server.makeMemory(),
        Layers.layerMemory,
        Router.memory({ routes: AppRoute, url: "/settings/about" }),
        TestHost.layer(),
        DesktopHost.layerFor(bridge as DesktopBridge),
        UpdateTracks.layerFor({
          release: (channel) => ({
            channel,
            version: NIGHTLY,
            databaseMigration: releaseMigration,
          }),
          hosted: [{ connected: true, databaseMigration: 60 }],
        }),
      ),
    ),
  );
});

it.effect("the shortcut recorder checks a new shortcut with the desktop before saving it", () => {
  const calls: Array<string> = [];
  const snapShotState: DesktopSnapShotState = {
    mode: "direct",
    shortcut: { kind: "both-shift-keys" },
    shortcutRegistered: true,
    shortcutMessage: null,
    message: null,
  };
  const bridge: Partial<DesktopBridge> = {
    getSnapShotState: async () => snapShotState,
    onSnapShotEvent: () => () => undefined,
    setSnapShotShortcutSuppressed: async (suppressed) => {
      calls.push(`suppress ${suppressed}`);
    },
    checkSnapShotShortcut: async () => {
      calls.push("check");
      return { available: true, message: null };
    },
  };
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(SnapShotHarness, {});
    const recorder = HtmlLocator.role("button", { name: /^Record snapshot shortcut/ });
    yield* play.expect(recorder).toExist();
    yield* play.click(recorder);
    yield* play.expect(Locator.text("Press your shortcut. Esc cancels.")).toExist();

    yield* play.keydown(recorder, "2", { ctrl: true, shift: true });
    yield* play.expect(Locator.text("Ready to save.")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Save" }));
    yield* play.expect(HtmlLocator.role("button", { name: "Save" })).toBeAbsent();
    assert.deepStrictEqual(calls, ["suppress true", "suppress false", "check"]);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        T3Server.makeMemory(),
        Layers.layerMemory,
        Router.memory({ routes: AppRoute, url: "/settings/snapshots" }),
        TestHost.layer(),
        SettingsCoreApi.makeMemory({ client: { snapShotEnabled: true } }),
        SnapShots.layerFor(bridge as DesktopBridge),
      ),
    ),
  );
});
