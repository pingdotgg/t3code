import {
  type DesktopBridge,
  type DesktopSnapShotState,
  type DesktopUpdateState,
  EnvironmentId,
} from "@t3tools/contracts";
import type { FakeHost } from "@t3tools/client-runtime/testkit/FakeHost";
import { Router } from "effect/ui";
import { HtmlLocator, HtmlPlay, TestGlobalEvents } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { TestClock } from "effect/testing";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { DESKTOP_WINDOW, IDLE_UPDATE_STATE } from "../testkit/FakeDesktop.ts";
import { DEFAULT_CAPABILITIES, makePlayApp, PlayServers } from "../testkit/PlayApp.ts";

const NIGHTLY = "9.9.0-nightly.20261130.1";
const REMOTE = EnvironmentId.make("remote-box");

/** A server at `databaseMigration` that updates itself by restarting. */
const selfUpdating = (databaseMigration: number) => (host: FakeHost) => {
  host.serverConfig = {
    ...host.serverConfig,
    environment: {
      ...host.serverConfig.environment,
      serverVersion: "1.0.0",
      databaseMigration,
      platform: { os: "linux", arch: "x64" },
      capabilities: { ...DEFAULT_CAPABILITIES, serverSelfUpdate: "respawn" },
    },
  };
};

const desktopApp = (url: string, desktop: Partial<DesktopBridge>, local = {}) =>
  Layer.mergeAll(
    makePlayApp({ url, desktop: { ...DESKTOP_WINDOW, ...desktop }, ...local }),
    TestGlobalEvents.layer,
  );

/** The updater half of the preload bridge: each action pushes its next state, as Electron does. */
const updater = (
  calls: Array<string>,
  initial: DesktopUpdateState = { ...IDLE_UPDATE_STATE, status: "up-to-date" },
) => {
  const listeners = new Set<(state: DesktopUpdateState) => void>();
  let state = initial;
  const push = (next: DesktopUpdateState) => {
    state = next;
    for (const listener of listeners) listener(next);
  };
  return {
    getUpdateState: async () => state,
    onUpdateState: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    checkForUpdate: async () => {
      calls.push("check");
      push({ ...state, status: "available", availableVersion: "1.1.0" });
      return { checked: true, state };
    },
    setUpdateChannel: async (channel, minimumVersion) => {
      calls.push(`track ${channel} ${minimumVersion}`);
      push({ ...state, channel, status: "available", availableVersion: NIGHTLY });
      return state;
    },
    downloadUpdate: async () => {
      calls.push("download");
      push({ ...state, status: "downloaded", downloadedVersion: state.availableVersion });
      return { accepted: true, completed: true, state };
    },
    installUpdate: async (expectedVersion) => {
      calls.push(`install ${expectedVersion}`);
      return { accepted: true, completed: true, state };
    },
  } satisfies Partial<DesktopBridge>;
};

const trackCalls: Array<string> = [];

it.effect(
  "a track switch moves this app and a connected machine only once their databases pass",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const servers = yield* PlayServers;
      const track = HtmlLocator.label("Update track");
      yield* play.expect(Locator.text("Update track")).toExist();

      // This app's server is at migration 60, the remote one at 65, and Nightly ships 50.
      yield* play.change(track, "nightly");
      yield* play
        .expect(
          Locator.text(
            `This app cannot switch: its database has changes ${NIGHTLY} does not support yet; stay on Stable until Nightly has them.`,
          ),
        )
        .toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Cancel" }));
      assert.deepStrictEqual(trackCalls, []);

      servers.primary.serverUpdates.publish("nightly", {
        version: NIGHTLY,
        databaseMigration: 70,
      });
      yield* play.change(track, "nightly");
      yield* play.expect(Locator.text("Switch to Nightly?")).toExist();
      yield* play.expect(Locator.text("Remote box")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Switch to Nightly" }));
      // The remote machine moves first; this app restarts last, after its countdown.
      yield* play.expect(Locator.text("Later")).toExist();
      assert.deepStrictEqual(trackCalls, [`track nightly ${NIGHTLY}`, "download"]);
      assert.deepStrictEqual(
        servers.get(REMOTE).serverUpdates.updates.map((input) => input.targetDatabaseMigration),
        [70],
      );
      yield* TestClock.adjust("5 seconds");
      yield* play.expect(Locator.text("Restarting…")).toExist();
      assert.strictEqual(trackCalls.at(-1), `install ${NIGHTLY}`);
    }).pipe(
      Effect.provide(
        desktopApp("/settings/about", updater(trackCalls), {
          primary: {
            transport: selfUpdating(60),
            serverUpdates: {
              npmReleases: { nightly: { version: NIGHTLY, databaseMigration: 50 } },
            },
          },
          saved: [{ environmentId: REMOTE, label: "Remote box", transport: selfUpdating(65) }],
        }),
      ),
    ),
);

const updateCalls: Array<string> = [];

it.effect("Settings → About checks, then downloads, then offers to install an update", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(Locator.text("Check for Updates"));
    yield* play.expect(Locator.text("Update available.")).toExist();
    yield* play.click(Locator.text("Download"));
    yield* play.expect(Locator.text("Install")).toExist();
    assert.deepStrictEqual(updateCalls, ["check", "download"]);
  }).pipe(Effect.provide(desktopApp("/settings/about", updater(updateCalls, IDLE_UPDATE_STATE)))),
);

it.effect("the sidebar warns while the Intel build runs on Apple Silicon, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Intel build on Apple Silicon")).toExist();
  }).pipe(
    Effect.provide(
      desktopApp("/", {
        getUpdateState: async () => ({ ...IDLE_UPDATE_STATE, appArch: "x64" }),
      }),
    ),
  ),
);

const snapShotCalls: Array<string> = [];
const snapShotState: DesktopSnapShotState = {
  mode: "direct",
  shortcut: { kind: "both-shift-keys" },
  shortcutRegistered: true,
  shortcutMessage: null,
  message: null,
};

it.effect(
  "the snapshot shortcut recorder hints at a plain key (#58557), stops on a second press, and checks a new shortcut with the desktop before saving it",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const recorder = HtmlLocator.role("button", { name: /^Record snapshot shortcut/ });
      const hint = Locator.text("Try a shortcut such as Ctrl+Shift+2.");
      // Only a recording button takes keys that would otherwise run app shortcuts.
      yield* play.expect(recorder).toExist();
      yield* play.expect(Locator.attr("data-keybinding-capture")).toHaveCount(0);
      yield* play.click(recorder);
      yield* play.keydown(recorder, "a");
      yield* play.expect(hint).toHaveAttribute("role", "status");
      yield* play.click(recorder);
      yield* play.expect(Locator.attr("data-keybinding-capture")).toHaveCount(0);
      yield* play.expect(hint).toBeAbsent();

      yield* play.click(recorder);
      yield* play.expect(Locator.text("Press your shortcut. Esc cancels.")).toExist();
      yield* play.keydown(recorder, "2", { ctrl: true, shift: true });
      yield* play.expect(Locator.text("Ready to save.")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Save" }));
      yield* play.expect(HtmlLocator.role("button", { name: "Save" })).toBeAbsent();
      assert.deepStrictEqual(snapShotCalls, [
        "suppress true",
        "suppress false",
        "suppress true",
        "suppress false",
        "check",
      ]);
    }).pipe(
      Effect.provide(
        desktopApp(
          "/settings/snap-shot",
          {
            getSnapShotState: async () => snapShotState,
            setSnapShotShortcutSuppressed: async (suppressed) => {
              snapShotCalls.push(`suppress ${suppressed}`);
            },
            checkSnapShotShortcut: async () => {
              snapShotCalls.push("check");
              return { available: true, message: null };
            },
          },
          {
            storage: { local: { "t3code:client-settings:v1": `{"snapShotEnabled":true}` } },
          },
        ),
      ),
    ),
);

it.effect(
  "Tailscale HTTPS stays on, and can turn off, while Tailscale is offline, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const tailscale = HtmlLocator.role("switch", { name: "Enable Tailscale HTTPS" });
      yield* play.expect(Locator.text("Not connected")).toExist();
      yield* play.expect(tailscale).toHaveAttribute("aria-checked", "true");
      yield* play.click(tailscale);
      yield* play.expect(Locator.text("Disable Tailscale HTTPS?")).toExist();
    }).pipe(
      Effect.provide(
        desktopApp("/settings/access", {
          getServerExposureState: async () => ({
            mode: "network-accessible",
            endpointUrl: "http://192.168.1.4:3773",
            advertisedHost: "192.168.1.4",
            tailscaleServeEnabled: true,
            tailscaleServePort: 443,
          }),
          getAdvertisedEndpoints: async () => [],
        }),
      ),
    ),
);
