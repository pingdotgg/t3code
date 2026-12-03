import { Html } from "effect/ui/html";
import { HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import type { DesktopBridge, DesktopUpdateState } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { DesktopUpdateSettingsRows } from "./components/desktop/updates/DesktopUpdateSettingsRows.ts";
import { SidebarUpdateArchitectureWarning } from "./components/desktop/updates/SidebarUpdateArchitectureWarning.ts";
import * as DesktopHostFixtures from "./services/DesktopHost.test-fixtures.ts";
import { I18n } from "./i18n/I18n.ts";
import * as DesktopHost from "./services/DesktopHost.ts";
import * as Toast from "./ui/Toast.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";

const idle: DesktopUpdateState = {
  enabled: true,
  status: "idle",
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

/** The updater half of the preload bridge: each action pushes its next state, as Electron does. */
function fakeUpdater() {
  const listeners = new Set<(state: DesktopUpdateState) => void>();
  let state = idle;
  const push = (next: DesktopUpdateState) => {
    state = next;
    for (const listener of listeners) listener(next);
  };
  const calls: Array<string> = [];
  const bridge: Pick<
    DesktopBridge,
    "getUpdateState" | "onUpdateState" | "checkForUpdate" | "downloadUpdate"
  > = {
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
    downloadUpdate: async () => {
      calls.push("download");
      push({ ...state, status: "downloaded", downloadedVersion: "1.1.0" });
      return { accepted: true, completed: true, state };
    },
  };
  return { bridge: DesktopHostFixtures.fakeDesktopBridge(bridge), calls };
}

const Harness = Html.component({
  name: "DesktopUpdatesHarness",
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
          children: [DesktopUpdateSettingsRows(h, { props: { fallbackVersion: null } })],
        }),
    }),
});

it.effect("Settings → About checks, then downloads, then offers to install the update", () => {
  const updater = fakeUpdater();
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Harness, {});
    yield* play.expect(Locator.text("Check for Updates")).toExist();

    yield* play.click(Locator.text("Check for Updates"));
    yield* play.expect(Locator.text("Update available.")).toExist();

    yield* play.click(Locator.text("Download"));
    yield* play.expect(Locator.text("Install")).toExist();
    assert.deepStrictEqual(updater.calls, ["check", "download"]);
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith({ url: "/settings/about" }, DesktopHost.layerFor(updater.bridge)),
    ),
  );
});

const WarningHarness = Html.component({
  name: "ArchitectureWarningHarness",
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: {},
  view: (h) => I18n(h, { props: {}, view: () => SidebarUpdateArchitectureWarning(h, {}) }),
});

it.effect("the sidebar warns while the Intel build runs on Apple Silicon, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(WarningHarness, {});
    yield* play.expect(Locator.text("Intel build on Apple Silicon")).toExist();
    yield* play
      .expect(
        Locator.text(
          "This Mac has Apple Silicon, but T3 Code is still running the Intel build under Rosetta. The next app update will replace it with the native Apple Silicon build.",
        ),
      )
      .toExist();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        {},
        DesktopHost.layerFor(
          DesktopHostFixtures.fakeDesktopBridge({
            getUpdateState: async () => ({ ...idle, appArch: "x64" }),
            onUpdateState: () => () => undefined,
          }),
        ),
      ),
    ),
  ),
);
