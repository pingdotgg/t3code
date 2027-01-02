import {
  type DesktopBridge,
  type DesktopSnapShotEvent,
  type DesktopSnapShotState,
  type DesktopUpdateState,
} from "@t3tools/contracts/ipc";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FakeHost } from "@t3tools/client-runtime/testkit/FakeHost";
import { WsDefect } from "@t3tools/client-runtime/testkit/Wire";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import * as TestHost from "effect/ui/testing/TestHost";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { playedSounds, storedLocally } from "../testkit/FakeBrowser.ts";
import { DESKTOP_WINDOW, IDLE_UPDATE_STATE } from "../testkit/FakeDesktop.ts";
import { CODEX_ENCODED, provider } from "../testkit/fixtures/ServerData.ts";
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
      yield* play.expect(Locator.text("Update track", { exact: false })).toExist();

      // This app's server is at migration 60, the remote one at 65, and Nightly ships 50.
      yield* play.change(track, "nightly");
      yield* play
        .expect(
          Locator.text(
            `This app cannot switch: its database has changes ${NIGHTLY} does not support yet; stay on Stable until Nightly has them.`,
            { exact: false },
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
      yield* play.expect(Locator.text("Switch to Nightly?", { exact: false })).toExist();
      yield* play.expect(Locator.text("Remote box", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Switch to Nightly" }));
      // The remote machine moves first; this app restarts last, after its countdown.
      yield* play.expect(Locator.text("Later", { exact: false })).toExist();
      assert.deepStrictEqual(trackCalls, [`track nightly ${NIGHTLY}`, "download"]);
      assert.deepStrictEqual(
        servers.get(REMOTE).serverUpdates.updates.map((input) => input.targetDatabaseMigration),
        [70],
      );
      yield* TestClock.adjust("5 seconds");
      yield* play.expect(Locator.text("Restarting…", { exact: false })).toExist();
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

// The build carries the Stable package version, as a custom frontend does.
it.effect(
  "About reports the running Nightly app, not a custom frontend's Stable build (#66152)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const running = "0.1.18-nightly.20261226.6805";
      assert.notStrictEqual(import.meta.env.APP_VERSION, running);
      yield* play.expect(HtmlLocator.label("Update track")).toHaveValue("nightly");
      yield* play.expect(HtmlLocator.role("button", { name: `Copy version ${running}` })).toExist();
      yield* play.expect(Locator.text("still runs", { exact: false })).toHaveCount(0);
    }).pipe(
      Effect.provide(
        desktopApp(
          "/settings/about",
          updater([], {
            ...IDLE_UPDATE_STATE,
            status: "up-to-date",
            channel: "nightly",
            currentVersion: "0.1.18-nightly.20261226.6805",
          }),
        ),
      ),
    ),
);

const updateCalls: Array<string> = [];

it.effect("Settings → About checks, then downloads, then offers to install an update", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(Locator.text("Check for Updates", { exact: false }));
    yield* play.expect(Locator.text("Update available.", { exact: false })).toExist();
    yield* play.click(Locator.text("Download", { exact: false }));
    yield* play.expect(Locator.text("Install", { exact: false })).toExist();
    assert.deepStrictEqual(updateCalls, ["check", "download"]);
  }).pipe(Effect.provide(desktopApp("/settings/about", updater(updateCalls, IDLE_UPDATE_STATE)))),
);

it.effect("the sidebar warns while the Intel build runs on Apple Silicon, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* play.expect(Locator.text("Intel build on Apple Silicon", { exact: false })).toExist();
    // With no snapshot setup cut short, startup stays where it was.
    assert.notMatch(router.location().url, /^\/settings/);
  }).pipe(
    Effect.provide(
      desktopApp("/", {
        getUpdateState: async () => ({ ...IDLE_UPDATE_STATE, appArch: "x64" }),
      }),
    ),
  ),
);

const RESUME_KEY = "t3code:snap-shot-setup-resume:v1";
const macSnapShots: DesktopSnapShotState = {
  mode: "direct",
  shortcut: { kind: "both-shift-keys" },
  shortcutRegistered: false,
  shortcutMessage: null,
  message: null,
  macPermissions: { screenRecording: false, accessibility: false },
};

it.effect(
  "a snapshot setup cut short reopens Settings at Access on startup, and Finish later forgets it",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      const access = HtmlLocator.role("button", { name: "Access, step 1" });
      yield* play.expect(access).toHaveAttribute("aria-current", "step");
      assert.strictEqual(router.location().url, "/settings/snap-shot");
      // Capture was off before setup, so closing is Finish later and leaves it off.
      yield* play.click(HtmlLocator.role("button", { name: "Finish later" }));
      yield* play.expect(HtmlLocator.role("button", { name: "Finish later" })).toBeAbsent();
      assert.isUndefined((yield* storedLocally).local?.[RESUME_KEY]);
    }).pipe(
      Effect.provide(
        desktopApp(
          "/",
          { getSnapShotState: async () => macSnapShots },
          { storage: { local: { [RESUME_KEY]: "disabled" } } },
        ),
      ),
    ),
);

it.effect("a browser never resumes a snapshot setup, which only the desktop app has", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    assert.notMatch(router.location().url, /^\/settings/);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({ url: "/", storage: { local: { [RESUME_KEY]: "enabled" } } }),
        TestGlobalEvents.layer,
      ),
    ),
  ),
);

const setupSeen: Array<string | undefined> = [];
it.effect("snapshot setup notes how to resume before a macOS permission prompt", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(HtmlLocator.role("switch", { name: "Enable snapshots" }));
    yield* play.click(HtmlLocator.role("button", { name: "Allow" }));
    yield* play.expect(HtmlLocator.role("button", { name: "Allow" })).toExist();
    assert.deepStrictEqual(setupSeen, ["disabled"]);
  }).pipe(
    Effect.provide(
      desktopApp("/settings/snap-shot", {
        getSnapShotState: async () => ({
          ...macSnapShots,
          macPermissions: { screenRecording: false, accessibility: true },
        }),
        setupSnapShot: async () => {
          setupSeen.push(
            Reflect.get(globalThis, "window")?.localStorage.getItem(RESUME_KEY) ?? undefined,
          );
        },
      }),
    ),
  ),
);

const captureListeners = new Set<(event: DesktopSnapShotEvent) => void>();
const captureStarts = (id: string) =>
  Effect.sync(() => {
    for (const listener of captureListeners) listener({ type: "started", id });
  });
const captureApp = (playSound: boolean, sound: string) =>
  desktopApp(
    "/",
    {
      onSnapShotEvent: (listener) => {
        captureListeners.add(listener);
        return () => captureListeners.delete(listener);
      },
    },
    {
      storage: {
        local: {
          "t3code:client-settings:v1": `{"snapShotEnabled":true,"snapShotAnimations":false,"snapShotPlaySound":${playSound},"snapShotSound":"${sound}"}`,
        },
      },
    },
  );

it.effect(
  "a snapshot capture that starts plays the chosen sound once, as apps/web's coordinator",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      yield* captureStarts("capture-1");
      yield* captureStarts("capture-1");
      yield* TestHost.settle;
      const played = yield* playedSounds;
      assert.strictEqual(played.length, 1);
      assert.match(played[0] ?? "", /snap-shot-click/);
    }).pipe(Effect.provide(captureApp(true, "camera-shutter"))),
);

it.effect("with the sound off a snapshot capture starts silently", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    yield* captureStarts("capture-1");
    yield* TestHost.settle;
    assert.deepStrictEqual(yield* playedSounds, []);
  }).pipe(Effect.provide(captureApp(false, "soft-pop"))),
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
      const hint = Locator.text("Try a shortcut such as Ctrl+Shift+2.", { exact: false });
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
      yield* play
        .expect(Locator.text("Press your shortcut. Esc cancels.", { exact: false }))
        .toExist();
      yield* play.keydown(recorder, "2", { ctrl: true, shift: true });
      yield* play.expect(Locator.text("Ready to save.", { exact: false })).toExist();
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
      yield* play.expect(Locator.text("Not connected", { exact: false })).toExist();
      yield* play.expect(tailscale).toHaveAttribute("aria-checked", "true");
      yield* play.click(tailscale);
      yield* play.expect(Locator.text("Disable Tailscale HTTPS?", { exact: false })).toExist();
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

it.effect(
  "Tailscale HTTPS on another tailnet says it is paused, and follows a switch back, as apps/web (#64502, #69679)",
  () => {
    const endpoint = (id: string) => ({
      id,
      label: "Tailscale HTTPS",
      provider: {
        id: "tailscale",
        label: "Tailscale",
        kind: "private-network" as const,
        isAddon: true,
      },
      httpBaseUrl: "https://studio.tail-home.ts.net/",
      wsBaseUrl: "wss://studio.tail-home.ts.net/",
      reachability: "private-network" as const,
      compatibility: { hostedHttpsApp: "compatible" as const, desktopApp: "compatible" as const },
      source: "desktop-addon" as const,
      status: id.includes(":paused:") ? ("unavailable" as const) : ("available" as const),
    });
    let current = endpoint("tailscale-magicdns:paused:tail-home.ts.net");
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play
        .expect(
          Locator.text("Paused. Turns back on when Tailscale is on tail-home.ts.net.", {
            exact: false,
          }),
        )
        .toExist();
      current = endpoint("tailscale-magicdns:https://studio.tail-home.ts.net/");
      yield* TestClock.adjust("30 seconds");
      yield* play.expect(Locator.text("https://studio.tail-home.ts.net/")).toExist();
      yield* play.expect(Locator.text("Paused.", { exact: false })).toHaveCount(0);
    }).pipe(
      Effect.provide(
        desktopApp("/settings/access", {
          getServerExposureState: async () => ({
            mode: "local-only",
            endpointUrl: null,
            advertisedHost: null,
            tailscaleServeEnabled: true,
            tailscaleServePort: 443,
          }),
          getAdvertisedEndpoints: async () => [current],
        }),
      ),
    );
  },
);

it.effect(
  "Tailscale HTTPS sets up without Network access, before Tailscale is detected, as apps/web (#64023)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const tailscale = HtmlLocator.role("switch", { name: "Enable Tailscale HTTPS" });
      yield* play.expect(tailscale).toHaveAttribute("aria-checked", "false");
      yield* play.click(tailscale);
      yield* play.expect(Locator.text("Set up Tailscale HTTPS?", { exact: false })).toExist();
      yield* play.expect(Locator.text("Pending MagicDNS endpoint", { exact: false })).toExist();
    }).pipe(
      Effect.provide(
        desktopApp("/settings/access", {
          getServerExposureState: async () => ({
            mode: "local-only",
            endpointUrl: null,
            advertisedHost: null,
            tailscaleServeEnabled: false,
            tailscaleServePort: 443,
          }),
          getAdvertisedEndpoints: async () => [],
        }),
      ),
    ),
);

it.effect(
  "a pairing link with no QR code says to turn on Network access while it is off, as apps/web (#68009)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(HtmlLocator.role("button", { name: "Create link" }));
      yield* play.click(
        Locator.inside(
          Locator.attr("data-slot", "dialog-footer"),
          Locator.text("Create link", { exact: false }),
        ),
      );
      yield* play
        .expect(
          Locator.text(
            "Network access is off, so this link has no QR code. To pair over your local network, turn on Network access in Sharing & access. After T3 Code restarts, create a new link.",
            { exact: false },
          ),
        )
        .toExist();
    }).pipe(
      Effect.provide(
        // The desktop app's own backend serves its page from loopback, which no other device can open.
        desktopApp(
          "/settings/access",
          {
            getServerExposureState: async () => ({
              mode: "local-only",
              endpointUrl: null,
              advertisedHost: null,
              tailscaleServeEnabled: false,
              tailscaleServePort: 443,
            }),
            getAdvertisedEndpoints: async () => [],
          },
          { primary: { origin: "http://127.0.0.1:3773" } },
        ),
      ),
    ),
);

it.effect(
  "the desktop's General settings turn T3 Connect join request notifications off, as apps/web (#61647)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const toggle = HtmlLocator.role("switch", { name: "T3 Connect join requests" });
      yield* play.expect(toggle).toHaveAttribute("aria-checked", "true");
      yield* play.click(toggle);
      // The switch shows the client setting, so it reads back what was saved.
      yield* play.expect(toggle).toHaveAttribute("aria-checked", "false");
    }).pipe(Effect.provide(desktopApp("/settings/general", {}))),
);

/** This app holding 1.1.0 downloaded, with its release notes. */
const downloaded: DesktopUpdateState = {
  ...IDLE_UPDATE_STATE,
  status: "downloaded",
  availableVersion: "1.1.0",
  downloadedVersion: "1.1.0",
  releaseNotes: [{ version: "1.1.0", items: ["Faster thread switching"], totalItems: 1 }],
};
const releaseNotes = Locator.inside(
  HtmlLocator.role("region", { name: "Update release notes" }),
  Locator.text("Faster thread switching", { exact: false }),
);

it.effect(
  "restarting into a downloaded update from the sidebar shows its changelog first, as apps/web (#64226)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(HtmlLocator.role("button", { name: /1\.1\.0/ }));
      yield* play.expect(HtmlLocator.role("button", { name: "Install" })).toExist();
      yield* play.expect(releaseNotes).toExist();
    }).pipe(
      Effect.provide(desktopApp("/threads/thread-1", { getUpdateState: async () => downloaded })),
    ),
);

it.effect(
  "Update everything shows this app's release notes when it installs this app's update, as apps/web (#58161)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(HtmlLocator.role("button", { name: /^Update / }));
      yield* play.expect(Locator.text("Remote box", { exact: false })).toExist();
      yield* play.expect(releaseNotes).toExist();
    }).pipe(
      Effect.provide(
        desktopApp(
          "/threads/thread-1",
          { getUpdateState: async () => downloaded },
          {
            saved: [
              {
                environmentId: REMOTE,
                label: "Remote box",
                transport: selfUpdating(60),
                serverUpdates: {
                  npmReleases: { latest: { version: "1.1.0", databaseMigration: 50 } },
                },
              },
            ],
          },
        ),
      ),
    ),
);

it.effect(
  "Update everything says it is checking until this app's own check ends, as apps/web (#70511)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(HtmlLocator.role("button", { name: /^Update / }));
      yield* play.expect(Locator.text("Remote box", { exact: false })).toExist();
      // The provider check has answered; this app's check still runs.
      yield* play.expect(Locator.text("Checking for more…", { exact: false })).toExist();
    }).pipe(
      Effect.provide(
        desktopApp(
          "/threads/thread-1",
          {
            // This app already runs the version the remote box can move to.
            getUpdateState: async () => ({
              ...IDLE_UPDATE_STATE,
              status: "up-to-date",
              currentVersion: "1.1.0",
            }),
            checkForUpdate: () => new Promise<never>(() => {}),
          },
          {
            saved: [
              {
                environmentId: REMOTE,
                label: "Remote box",
                transport: selfUpdating(60),
                serverUpdates: {
                  npmReleases: { latest: { version: "1.1.0", databaseMigration: 50 } },
                },
              },
            ],
          },
        ),
      ),
    ),
);

/** Codex installed, whose latest version the server could not look up. */
const codexCheckFailed = {
  primary: {
    serverConfig: {
      providers: [
        provider({
          ...CODEX_ENCODED,
          version: "0.50.0",
          versionAdvisory: {
            status: "unknown",
            currentVersion: "0.50.0",
            latestVersion: null,
            updateCommand: "npm install -g @openai/codex@latest",
            canUpdate: true,
            checkFailed: true,
            checkedAt: null,
            message: null,
          },
        }),
      ],
    },
  },
} as const;

it.effect(
  "Settings → About's check names the machines that could not check provider updates, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(Locator.text("Check for Updates", { exact: false }));
      const toast = Locator.attr("data-slot", "toast");
      yield* play.expect(toast).toHaveText(/Could not check provider updates/);
      yield* play.expect(toast).toHaveText(/: Codex/);
    }).pipe(
      Effect.provide(
        desktopApp("/settings/about", updater([], IDLE_UPDATE_STATE), codexCheckFailed),
      ),
    ),
);

it.effect(
  "the sidebar's Check for updates names the machines that could not check provider updates, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(HtmlLocator.role("button", { name: "Check for updates" }));
      const toast = Locator.attr("data-slot", "toast");
      yield* play.expect(toast).toHaveText(/Could not check provider updates/);
      yield* play.expect(toast).toHaveText(/: Codex/);
    }).pipe(
      Effect.provide(
        desktopApp("/threads/thread-1", updater([], IDLE_UPDATE_STATE), codexCheckFailed),
      ),
    ),
);

it.effect(
  "Update everything says it could not check, not up to date, when the provider check fails, as apps/web (#70734)",
  () => {
    const codex = provider({ ...CODEX_ENCODED, version: "0.50.0" });
    const upToDate = { ...IDLE_UPDATE_STATE, status: "up-to-date" as const };
    let host: FakeHost | undefined;
    let failing = false;
    return Effect.gen(function* () {
      host = (yield* PlayServers).primary.host;
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const update = HtmlLocator.role("button", { name: /^Update / });
      yield* play.expect(update).toExist();
      failing = true;
      yield* play.click(update);
      const dialog = HtmlLocator.role("alertdialog");
      yield* play.expect(dialog).toHaveText(/^Could not check for updates/);
      yield* play.expect(Locator.inside(dialog, Locator.text("Up to date"))).toBeAbsent();
    }).pipe(
      Effect.provide(
        desktopApp(
          "/threads/thread-1",
          {
            ...updater([], upToDate),
            checkForUpdate: async () => ({ checked: true, state: upToDate }),
          },
          {
            primary: {
              serverConfig: {
                providers: [
                  provider({
                    ...CODEX_ENCODED,
                    version: "0.50.0",
                    versionAdvisory: {
                      status: "behind_latest",
                      currentVersion: "0.50.0",
                      latestVersion: "0.51.0",
                      checkedAt: null,
                      updateCommand: "npm install -g @openai/codex@latest",
                      canUpdate: true,
                      message: null,
                    },
                  }),
                ],
              },
              answers: {
                // The server drops the cached latest versions, then cannot look them up again.
                [WS_METHODS.serverRefreshProviders]: (input: {
                  readonly refreshModels?: boolean | undefined;
                }) =>
                  !failing || input.refreshModels !== true
                    ? Effect.succeed({ providers: host?.serverConfig.providers ?? [] })
                    : Effect.sync(() =>
                        host?.pushServerConfig({
                          version: 1,
                          type: "providerStatuses",
                          payload: { providers: [codex] },
                        }),
                      ).pipe(
                        Effect.andThen(
                          Effect.die(new WsDefect({ message: "npm registry unreachable" })),
                        ),
                      ),
              },
            },
          },
        ),
      ),
    );
  },
);

// A release build: dev builds have no release to link to.
const releaseBuild = Effect.acquireRelease(
  Effect.sync(() => {
    vi.stubEnv("DEV", false);
    vi.stubEnv("VITE_RELEASE_CHANNEL", "");
  }),
  () => Effect.sync(() => vi.unstubAllEnvs()),
);

const aboutOnDesktop = (currentVersion: string) =>
  desktopApp(
    "/settings/about",
    updater([], { ...IDLE_UPDATE_STATE, status: "up-to-date", currentVersion }),
  );

it.effect("About's released version links to its GitHub release, as apps/web (#63733)", () =>
  Effect.gen(function* () {
    yield* releaseBuild;
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play
      .expect(HtmlLocator.role("link", { name: "0.1.18, View release on GitHub" }))
      .toHaveAttribute("href", "https://github.com/pingdotgg/t3code/releases/tag/v0.1.18");
    // The version still copies, from the button beside it.
    yield* play.expect(HtmlLocator.role("button", { name: "Copy version 0.1.18" })).toExist();
  }).pipe(Effect.provide(aboutOnDesktop("0.1.18"))),
);

it.effect("About's preview version, a draft release, only copies, as apps/web (#63733)", () =>
  Effect.gen(function* () {
    yield* releaseBuild;
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const preview = "0.1.18-pr.63733.1";
    yield* play.expect(HtmlLocator.role("button", { name: `Copy version ${preview}` })).toExist();
    yield* play.expect(HtmlLocator.role("link", { name: /View release on GitHub/ })).toHaveCount(0);
  }).pipe(Effect.provide(aboutOnDesktop("0.1.18-pr.63733.1"))),
);
