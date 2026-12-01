// @effect-diagnostics nodeBuiltinImport:off -- Runs the relaunch helper as a real child process.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as NodeChildProcess from "node:child_process";
import { beforeEach, vi } from "vite-plus/test";

type Spawn = typeof NodeChildProcess.spawn;

const { getSystemLocaleMock, getUserDefaultMock, relaunchMock, spawnMock } = vi.hoisted(() => ({
  getSystemLocaleMock: vi.fn(() => "en-GB"),
  getUserDefaultMock: vi.fn((_key: string) => false),
  relaunchMock: vi.fn(),
  spawnMock: vi.fn<(command: string, args: ReadonlyArray<string>, options: object) => unknown>(),
}));

vi.mock("electron", () => ({
  app: {
    getSystemLocale: getSystemLocaleMock,
    relaunch: relaunchMock,
  },
  systemPreferences: {
    getUserDefault: getUserDefaultMock,
  },
}));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: spawnMock,
}));

import * as ElectronApp from "./ElectronApp.ts";

describe("ElectronApp", () => {
  beforeEach(() => {
    getSystemLocaleMock.mockReset();
    getUserDefaultMock.mockReset();
    relaunchMock.mockReset();
    spawnMock.mockReset();
  });

  it.effect("relaunches Linux without Electron's relauncher, which sets no_new_privs", () =>
    Effect.gen(function* () {
      const options = { execPath: "/opt/T3 Code/t3code", args: ["--ozone-platform=wayland"] };
      const relaunchOn = (platform: NodeJS.Platform) =>
        ElectronApp.make
          .relaunch(options)
          .pipe(
            Effect.provideService(HostProcess.Platform, platform),
            Effect.provideService(HostProcess.Environment, {}),
          );

      spawnMock.mockReturnValueOnce({ pid: 4242, unref: () => undefined });
      yield* relaunchOn("linux");
      assert.deepStrictEqual(
        spawnMock.mock.calls.map(([command, args]) => [command, ...args.slice(4)]),
        [["bash", options.execPath, ...options.args]],
      );
      assert.strictEqual(relaunchMock.mock.calls.length, 0);

      spawnMock.mockReturnValueOnce({ pid: undefined, on: () => undefined });
      yield* relaunchOn("linux");
      yield* relaunchOn("darwin");
      assert.deepStrictEqual(relaunchMock.mock.calls, [[options], [options]]);
    }),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "starts the app once this process exits, without no_new_privs or leaked fds",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-linux-relaunch-" });
        const exitedMarker = path.join(dir, "parent-exited");
        const reportPath = path.join(dir, "report.txt");
        const appPath = path.join(dir, "t3code");
        yield* fileSystem.writeFileString(
          appPath,
          [
            "#!/bin/sh",
            `{ [ -e '${exitedMarker}' ] && echo after-exit || echo before-exit`,
            '  printf "arg:%s\\n" "$@"',
            "  grep NoNewPrivs /proc/self/status",
            "  ls /proc/self/fd",
            `} > '${reportPath}'`,
            "",
          ].join("\n"),
        );
        yield* fileSystem.chmod(appPath, 0o755);

        // Electron holds files without O_CLOEXEC, which Node cannot, so fd 7 stands in for them.
        const { spawn } = yield* Effect.promise(() =>
          vi.importActual<typeof import("node:child_process")>("node:child_process"),
        );
        const relaunched = yield* Deferred.make<NodeChildProcess.ChildProcess>();
        spawnMock.mockImplementationOnce((command, args, options) => {
          const helper = (spawn as Spawn)(
            "bash",
            ["-c", 'exec 7</dev/null; exec "$@"', "leaky-parent", command, ...args],
            options,
          );
          Deferred.doneUnsafe(relaunched, Effect.succeed(helper));
          return helper;
        });

        const relaunch = yield* ElectronApp.makeRelaunch.pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, {}),
        );
        relaunch({ execPath: appPath, args: ["two words", "--flag"] });
        const helper = yield* Deferred.await(relaunched);
        const exited = yield* Deferred.make<void>();
        helper.once("exit", () => Deferred.doneUnsafe(exited, Effect.void));

        // Closing the pipe is what this process exiting does.
        yield* fileSystem.writeFileString(exitedMarker, "");
        helper.stdin?.end();
        yield* Deferred.await(exited);

        const report = (yield* fileSystem.readFileString(reportPath)).trim().split("\n");
        const ownNoNewPrivs = (yield* fileSystem.readFileString("/proc/self/status"))
          .split("\n")
          .find((line) => line.startsWith("NoNewPrivs:"));
        assert.deepStrictEqual(report.slice(0, 4), [
          "after-exit",
          "arg:two words",
          "arg:--flag",
          ownNoNewPrivs,
        ]);
        assert.notInclude(
          report.slice(4),
          "7",
          `relaunched app inherited fd 7: ${report.join(" ")}`,
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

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
