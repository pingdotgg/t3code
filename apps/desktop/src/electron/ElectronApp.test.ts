import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import { beforeEach, vi } from "vite-plus/test";

const { getSystemLocaleMock, getUserDefaultMock, getVersionMock, getAppPathMock, appState } =
  vi.hoisted(() => ({
    getSystemLocaleMock: vi.fn(() => "en-GB"),
    getUserDefaultMock: vi.fn((_key: string) => false),
    getVersionMock: vi.fn(() => "44.10.1"),
    getAppPathMock: vi.fn(() => "/workspace/t3code/apps/desktop"),
    appState: { isPackaged: false },
  }));

vi.mock("electron", () => ({
  app: {
    get isPackaged() {
      return appState.isPackaged;
    },
    getVersion: getVersionMock,
    getAppPath: getAppPathMock,
    runningUnderARM64Translation: false,
    getSystemLocale: getSystemLocaleMock,
  },
  systemPreferences: {
    getUserDefault: getUserDefaultMock,
  },
}));

import desktopPackageJson from "../../package.json" with { type: "json" };
import * as ElectronApp from "./ElectronApp.ts";

describe("ElectronApp", () => {
  beforeEach(() => {
    appState.isPackaged = false;
    getSystemLocaleMock.mockReset();
    getUserDefaultMock.mockReset();
    getVersionMock.mockReset();
    getVersionMock.mockReturnValue("44.10.1");
    getAppPathMock.mockReset();
    getAppPathMock.mockReturnValue("/workspace/t3code/apps/desktop");
  });

  it("keeps the macOS region override and hour cycle in the locale tag", () => {
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en_GB"), "en-GB");
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en-US@rg=nlzzzz", "h12"), "en-NL-u-hc-h12");
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en_US@rg=nlzzzz"), "en-NL");
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en-GB", "h23"), "en-GB-u-hc-h23");
  });

  it("drops ICU keywords Intl cannot read instead of losing the whole locale", () => {
    assert.strictEqual(ElectronApp.toSystemLocaleTag("de_DE@calendar=buddhist"), "de-DE");
  });

  it.effect("follows LC_TIME on Linux when it differs from the language", () =>
    Effect.gen(function* () {
      const electronApp = yield* ElectronApp.ElectronApp;
      const systemLocale = yield* electronApp.systemLocale.pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Environment, {
          LANG: "en_US.UTF-8",
          LC_TIME: "de_DE.UTF-8",
        }),
      );

      assert.strictEqual(systemLocale, "de-DE");
    }).pipe(Effect.provide(ElectronApp.layer)),
  );

  it.effect("falls back to Chromium's locale on Linux when the time locale is C", () =>
    Effect.gen(function* () {
      getSystemLocaleMock.mockImplementationOnce(() => "fr-FR");
      const electronApp = yield* ElectronApp.ElectronApp;
      const systemLocale = yield* electronApp.systemLocale.pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Environment, { LANG: "C.UTF-8" }),
      );

      assert.strictEqual(systemLocale, "fr-FR");
    }).pipe(Effect.provide(ElectronApp.layer)),
  );

  it.effect(
    "uses desktop package version instead of Electron runtime version when unpackaged",
    () =>
      Effect.gen(function* () {
        appState.isPackaged = false;
        getVersionMock.mockReturnValue("44.10.1");
        const electronApp = yield* ElectronApp.ElectronApp;
        const metadata = yield* electronApp.metadata;

        assert.strictEqual(metadata.isPackaged, false);
        assert.strictEqual(metadata.appVersion, desktopPackageJson.version);
        assert.strictEqual(getVersionMock.mock.calls.length, 0);
      }).pipe(Effect.provide(ElectronApp.layer)),
  );

  it.effect("reads Electron.app.getVersion() when packaged", () =>
    Effect.gen(function* () {
      appState.isPackaged = true;
      getVersionMock.mockReturnValue("0.1.13");
      const electronApp = yield* ElectronApp.ElectronApp;
      const metadata = yield* electronApp.metadata;

      assert.strictEqual(metadata.isPackaged, true);
      assert.strictEqual(metadata.appVersion, "0.1.13");
      assert.strictEqual(getVersionMock.mock.calls.length, 1);
    }).pipe(Effect.provide(ElectronApp.layer)),
  );
});

it.effect("reads both macOS hour preferences without overriding explicit formats", () =>
  Effect.gen(function* () {
    for (const [preference, expected] of [
      ["AppleICUForce12HourTime", "en-NL-u-hc-h12"],
      ["AppleICUForce24HourTime", "en-NL-u-hc-h23"],
      ["", "en-NL"],
    ]) {
      getSystemLocaleMock.mockReturnValue("en_US@rg=nlzzzz");
      getUserDefaultMock.mockImplementation((key) => key === preference);
      const locale = yield* ElectronApp.make.systemLocale.pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
      );
      assert.strictEqual(locale, expected);
      for (const hour12 of [true, false]) {
        assert.strictEqual(
          new Intl.DateTimeFormat(locale, { hour: "numeric", hour12 }).resolvedOptions().hour12,
          hour12,
        );
      }
    }
  }),
);
