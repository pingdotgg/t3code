import { Router } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import {
  type DesktopBridge,
  type DesktopSnapShotState,
  type DesktopUpdateState,
  EnvironmentId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { SnapShotDesktopSettings } from "./components/desktop/snapshot/SnapShotDesktopSettings.ts";
import * as SnapShots from "./services/desktop/SnapShots.ts";
import { DesktopUpdateSettingsRows } from "./components/desktop/updates/DesktopUpdateSettingsRows.ts";
import { SidebarUpdatePill } from "./components/desktop/updates/SidebarUpdatePill.ts";
import * as UpdateEverything from "./services/desktop/UpdateEverything.ts";
import * as UpdateFleet from "./services/desktop/UpdateFleet.ts";
import type { FleetMachine } from "./services/desktop/UpdateFleet.ts";
import * as UpdateTracks from "./services/desktop/UpdateTracks.ts";
import { I18n } from "./i18n/I18n.ts";
import { AppRoute } from "./routes.ts";
import * as DesktopHost from "./services/DesktopHost.ts";
import { Confirm } from "./ui/index.ts";
import * as Toast from "./ui/Toast.ts";
import * as SettingsCoreApiFixtures from "./services/SettingsCoreApi.test-fixtures.ts";
import * as T3ServerFixtures from "./services/T3Server.test-fixtures.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";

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
            SidebarUpdatePill(h, {}),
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

const remoteMachine = (databaseMigration: number): FleetMachine => ({
  environmentId: EnvironmentId.make("remote-box"),
  label: "Remote box",
  connected: true,
  canMaintain: true,
  hostedByThisApp: false,
  updateState: { status: "idle" },
  providerUpdates: [],
  serverConfig: {
    environment: {
      serverVersion: "1.0.0",
      databaseMigration,
      platform: { os: "linux" },
      capabilities: { serverSelfUpdate: "respawn" },
    },
    settings: { continueThreadsAfterServerUpdate: false },
  } as unknown as FleetMachine["serverConfig"],
});

it.effect(
  "a track switch moves this app and a connected machine only once their databases pass",
  () => {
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
    // This app's server is at migration 60 and the remote one at 65; the first lookup predates both.
    let releaseMigration = 50;
    const fleet = UpdateFleet.layerFor({
      machines: [remoteMachine(65)],
      updateServer: (target) =>
        Effect.sync(() => {
          calls.push(`remote ${target.targetVersion} ${target.targetDatabaseMigration}`);
          return { status: "updated" } as const;
        }),
    });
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
      yield* play
        .expect(
          Locator.text(
            `its database has changes ${NIGHTLY} does not support yet; stay on Stable until Nightly has them`,
          ),
        )
        .toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Cancel" }));
      assert.deepStrictEqual(calls, []);

      releaseMigration = 70;
      yield* play.change(HtmlLocator.label("Update track"), "nightly");
      yield* play.expect(Locator.text("Switch to Nightly?")).toExist();
      yield* play.expect(Locator.text("Remote box")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Switch to Nightly" }));
      // The remote machine moves first; this app restarts last, after its countdown.
      yield* play.expect(Locator.text("Later")).toExist();
      assert.deepStrictEqual(calls, [
        `track nightly ${NIGHTLY}`,
        "download",
        `remote ${NIGHTLY} 70`,
      ]);
      yield* TestClock.adjust("5 seconds");
      yield* play.expect(Locator.text("Restarting…")).toExist();
      assert.deepStrictEqual(calls.at(-1), `install ${NIGHTLY}`);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          T3ServerFixtures.makeMemory(),
          LayersFixtures.layerMemory,
          Router.memory({ routes: AppRoute, url: "/settings/about" }),
          // After layerMemory, so these replace its bridgeless host and empty fleet.
          UpdateEverything.layerFor(fleet, DesktopHost.layerFor(bridge as DesktopBridge)),
          UpdateTracks.layerFor({
            release: (channel) => ({
              channel,
              version: NIGHTLY,
              databaseMigration: releaseMigration,
            }),
            hosted: [{ connected: true, databaseMigration: 60 }],
          }),
        ).pipe(Layer.provideMerge(TestHost.layer())),
      ),
    );
  },
);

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
        T3ServerFixtures.makeMemory(),
        LayersFixtures.layerMemory,
        Router.memory({ routes: AppRoute, url: "/settings/snapshots" }),
        SettingsCoreApiFixtures.makeMemory({ client: { snapShotEnabled: true } }),
        SnapShots.layerFor(bridge as DesktopBridge),
      ).pipe(Layer.provideMerge(TestHost.layer())),
    ),
  );
});
