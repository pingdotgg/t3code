import * as NodePath from "@effect/platform-node/NodePath";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { beforeEach, vi } from "vite-plus/test";

const {
  appendSwitchMock,
  getSwitchValueMock,
  hasSwitchMock,
  registerSchemesMock,
  setDesktopNameMock,
  mkdirSyncMock,
  writeFileSyncMock,
  renameSyncMock,
  copyFileSyncMock,
  execFileSyncMock,
  readFileSyncMock,
  symlinkSyncMock,
  readlinkSyncMock,
  realpathSyncNativeMock,
} = vi.hoisted(() => ({
  appendSwitchMock: vi.fn(),
  getSwitchValueMock: vi.fn(),
  hasSwitchMock: vi.fn(),
  registerSchemesMock: vi.fn(),
  setDesktopNameMock: vi.fn(),
  mkdirSyncMock: vi.fn(),
  writeFileSyncMock: vi.fn(),
  renameSyncMock: vi.fn(),
  copyFileSyncMock: vi.fn(),
  execFileSyncMock: vi.fn(),
  readFileSyncMock: vi.fn(),
  symlinkSyncMock: vi.fn(),
  readlinkSyncMock: vi.fn(),
  realpathSyncNativeMock: vi.fn((path: string) => path),
}));

vi.mock("electron", () => ({
  app: {
    on: vi.fn(),
    once: vi.fn(),
    setDesktopName: setDesktopNameMock,
    getVersion: () => "0.0.37",
    isPackaged: true,
    getAppPath: () => "/tmp/.mount_T3/resources/app.asar",
    commandLine: {
      appendSwitch: appendSwitchMock,
      getSwitchValue: getSwitchValueMock,
      hasSwitch: hasSwitchMock,
    },
  },
  protocol: {
    registerSchemesAsPrivileged: registerSchemesMock,
  },
}));

vi.mock("node:fs", () => ({
  readFileSync: readFileSyncMock,
  existsSync: () => false,
  mkdirSync: mkdirSyncMock,
  writeFileSync: writeFileSyncMock,
  renameSync: renameSyncMock,
  copyFileSync: copyFileSyncMock,
  symlinkSync: symlinkSyncMock,
  readlinkSync: readlinkSyncMock,
  realpathSync: { native: realpathSyncNativeMock },
}));

vi.mock("node:child_process", () => ({
  execFileSync: execFileSyncMock,
}));

import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopPreReadyPlatform from "./DesktopPreReadyPlatform.ts";

const layerPrimaryLinuxStartup = (config: Record<string, string>) =>
  Layer.effectDiscard(DesktopPreReadyPlatform.configureAfterSingleInstanceLock()).pipe(
    Layer.provide(DesktopPreReadyPlatform.layer),
    Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
    Layer.provide(Layer.succeed(HostProcess.HomeDirectory, "/home/alice")),
    Layer.provide(DesktopConfig.layerTest(config)),
  );

describe("DesktopPreReadyPlatform", () => {
  beforeEach(() => {
    appendSwitchMock.mockReset();
    getSwitchValueMock.mockReset();
    hasSwitchMock.mockReset();
    registerSchemesMock.mockReset();
    setDesktopNameMock.mockReset();
    mkdirSyncMock.mockReset();
    writeFileSyncMock.mockReset();
    renameSyncMock.mockReset();
    copyFileSyncMock.mockReset();
    execFileSyncMock.mockReset();
    readFileSyncMock.mockReset().mockReturnValue("{}");
    symlinkSyncMock.mockReset();
    readlinkSyncMock.mockReset();
    realpathSyncNativeMock.mockReset().mockImplementation((path: string) => path);
  });

  it.effect(
    "does not write the Linux desktop entry, icon, URL handler, or scale factor before acquiring the single-instance lock",
    () => {
      vi.stubEnv("VITE_DEV_SERVER_URL", "");
      vi.stubEnv("T3CODE_HOME", "/home/alice/.t3-desktop");
      hasSwitchMock.mockImplementation((name: string) => name === "force-device-scale-factor");
      getSwitchValueMock.mockImplementation((name: string) =>
        name === "force-device-scale-factor" ? "2.5" : "",
      );

      return Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(
            DesktopPreReadyPlatform.layer.pipe(
              Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
              Layer.provide(Layer.succeed(HostProcess.HomeDirectory, "/home/alice")),
              Layer.provide(
                DesktopConfig.layerTest({
                  XDG_DATA_HOME: "/xdg",
                  APPIMAGE: "/Applications/T3-Code-Nightly.AppImage",
                  APPIMAGE_SILENT_INSTALL: "true",
                  T3CODE_HOME: "/home/alice/.t3-desktop",
                }),
              ),
            ),
          );
          assert.equal(mkdirSyncMock.mock.calls.length, 0);
          assert.equal(writeFileSyncMock.mock.calls.length, 0);
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
    },
  );

  it.effect.each([
    { previousEntry: undefined, label: "missing" },
    { previousEntry: 'Exec="/Applications/deleted-previous.AppImage" %U', label: "stale" },
  ])("prepares a $label Linux desktop entry before startup yields", ({ previousEntry }) => {
    vi.stubEnv("VITE_DEV_SERVER_URL", "");
    getSwitchValueMock.mockReturnValue("");
    let desktopName = "t3code.desktop";
    let desktopEntry = previousEntry;
    let stagedEntry: string | undefined;
    let iconInstalled = false;
    let handler: string | undefined;
    const iconSource = "/tmp/.mount_T3/resources/app.asar/apps/desktop/prod-resources/icon.png";
    const iconPath = "/xdg/icons/com.t3tools.T3Code.desktop.png";
    const iconBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    readFileSyncMock.mockImplementation((path: string) => {
      if (path === iconSource) return iconBytes;
      return "{}";
    });
    setDesktopNameMock.mockImplementation((name: string) => {
      desktopName = name;
    });
    writeFileSyncMock.mockImplementation((path: string, contents: string | Buffer) => {
      if (path.endsWith(".tmp")) stagedEntry = String(contents);
      if (path === "/xdg/com.t3tools.T3Code/open-url") handler = String(contents);
      if (path === iconPath) iconInstalled = Buffer.compare(Buffer.from(contents), iconBytes) === 0;
    });
    renameSyncMock.mockImplementation((_from: string, to: string) => {
      if (to === "/xdg/applications/com.t3tools.T3Code.desktop") desktopEntry = stagedEntry;
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const portalIdentity = Promise.resolve().then(() => ({
          desktopName,
          desktopEntry,
          iconInstalled,
          handler,
        }));
        yield* Layer.build(
          layerPrimaryLinuxStartup({
            XDG_DATA_HOME: "/xdg",
            APPIMAGE: "/Applications/current.AppImage",
            T3CODE_HOME: " ~/.t3-desktop ",
          }),
        );
        const identity = yield* Effect.promise(() => portalIdentity);
        assert.equal(identity.desktopName, "com.t3tools.T3Code.desktop");
        assert.include(identity.desktopEntry ?? "", "Exec=/xdg/com.t3tools.T3Code/open-url %U");
        assert.include(identity.handler ?? "", "app='/Applications/current.AppImage'");
        assert.include(identity.handler ?? "", "T3CODE_HOME='/home/alice/.t3-desktop'");
        assert.include(identity.desktopEntry ?? "", "Name=T3 Code (Beta)");
        assert.include(identity.desktopEntry ?? "", "StartupNotify=true");
        assert.include(identity.desktopEntry ?? "", "MimeType=x-scheme-handler/t3code;");
        assert.include(
          identity.desktopEntry ?? "",
          "Icon=/xdg/icons/com.t3tools.T3Code.desktop.png",
        );
        assert.equal(
          copyFileSyncMock.mock.calls.length,
          0,
          "icon must not be copied out of the app bundle",
        );
        assert.isTrue(identity.iconInstalled, "icon must be written from the bundled bytes");
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
  });

  it.effect.each([{ relaunchedByUpdater: "true", restored: true }])(
    "restores the versioned AppImage path an update removed (updater relaunch: $relaunchedByUpdater)",
    ({ relaunchedByUpdater, restored }) => {
      vi.stubEnv("VITE_DEV_SERVER_URL", "");
      getSwitchValueMock.mockReturnValue("");
      const entryPath = "/xdg/applications/com.t3tools.T3Code.desktop";
      const files = new Map([[entryPath, "Exec=/Applications/T3-Code-0.1.8-x86_64.AppImage %U\n"]]);
      readFileSyncMock.mockImplementation((path: string) => files.get(path) ?? "{}");
      writeFileSyncMock.mockImplementation((path: string, contents: string | Buffer) => {
        files.set(path, String(contents));
      });

      return Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(
            layerPrimaryLinuxStartup({
              XDG_DATA_HOME: "/xdg",
              APPIMAGE: "/Applications/T3-Code-x86_64.AppImage",
              APPIMAGE_SILENT_INSTALL: relaunchedByUpdater,
            }),
          );
          assert.deepEqual(
            symlinkSyncMock.mock.calls,
            restored
              ? [["T3-Code-x86_64.AppImage", "/Applications/T3-Code-0.1.8-x86_64.AppImage"]]
              : [],
          );
          assert.include(
            files.get("/xdg/com.t3tools.T3Code/open-url"),
            "app='/Applications/T3-Code-x86_64.AppImage'",
          );
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
    },
  );

  it.effect("keeps the .deb entry on the link a running instance registered", () => {
    vi.stubEnv("VITE_DEV_SERVER_URL", "");
    getSwitchValueMock.mockReturnValue("");
    const execPath = process.execPath;
    process.execPath = "/opt/T3 Code (Beta)/t3code";
    readlinkSyncMock.mockReturnValue(process.execPath);

    return Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(layerPrimaryLinuxStartup({ XDG_DATA_HOME: "/xdg" }));
        const entry = writeFileSyncMock.mock.calls.find(([path]) => path.endsWith(".tmp"))?.[1];
        assert.include(String(entry), "Exec=/xdg/com.t3tools.T3Code/t3code %U");
      }),
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          process.execPath = execPath;
          vi.unstubAllEnvs();
        }),
      ),
    );
  });

  it.effect("ignores a relative XDG_DATA_HOME for the Linux desktop entry", () => {
    vi.stubEnv("VITE_DEV_SERVER_URL", "");
    getSwitchValueMock.mockReturnValue("");

    return Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(layerPrimaryLinuxStartup({ XDG_DATA_HOME: "data" }));
        assert.equal(
          renameSyncMock.mock.calls[0]?.[1],
          "/home/alice/.local/share/applications/com.t3tools.T3Code.desktop",
        );
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
  });

  it.effect(
    "anchors a relative T3CODE_HOME to homeDirectory when packaged and writing the AppImage URL handler",
    () => {
      vi.stubEnv("VITE_DEV_SERVER_URL", "");
      getSwitchValueMock.mockReturnValue("");

      return Effect.scoped(
        Effect.gen(function* () {
          const path = yield* Path.Path.pipe(Effect.provide(NodePath.layerPosix));
          for (const [configured, expected] of [
            ["./work-profile", "/home/alice/work-profile"],
            ["./profile /", "/home/alice/profile /"],
          ] as const) {
            let handler: string | undefined;
            writeFileSyncMock.mockImplementation((filePath: string, contents: string | Buffer) => {
              if (filePath === "/xdg/com.t3tools.T3Code/open-url") handler = String(contents);
            });
            yield* Layer.build(
              layerPrimaryLinuxStartup({
                XDG_DATA_HOME: "/xdg",
                APPIMAGE: "/Applications/current.AppImage",
                T3CODE_HOME: configured,
              }),
            );
            assert.notEqual(expected, path.resolve(configured));
            assert.include(handler ?? "", `T3CODE_HOME='${expected}'`);
          }
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
    },
  );

  it.effect(
    "uses the physical home parent for relative T3CODE_HOME climbing above a symlinked home in pre-ready startup and URL handler",
    () => {
      vi.stubEnv("VITE_DEV_SERVER_URL", "");
      getSwitchValueMock.mockReturnValue("");
      realpathSyncNativeMock.mockImplementation((target: string) =>
        target === "/home/alice" ? "/mnt/people/alice" : target,
      );

      return Effect.scoped(
        Effect.gen(function* () {
          const path = yield* Path.Path.pipe(Effect.provide(NodePath.layerPosix));
          for (const [configured, expected] of [
            ["../work-profile", "/mnt/people/work-profile"],
            ["../profile /", "/mnt/people/profile /"],
          ] as const) {
            const expectedSettingsPath = path.join(expected, "userdata", "desktop-settings.json");
            const expectedScalePath = path.join(expected, "userdata", "linux-device-scale-factor");
            vi.stubEnv("T3CODE_HOME", configured);
            const readPaths: string[] = [];
            readFileSyncMock.mockImplementation((filePath: string) => {
              readPaths.push(filePath);
              if (filePath === expectedSettingsPath) {
                return JSON.stringify({ linuxPasswordStore: "kwallet6" });
              }
              return "{}";
            });
            let handler: string | undefined;
            writeFileSyncMock.mockImplementation((filePath: string, contents: string | Buffer) => {
              if (filePath === "/xdg/com.t3tools.T3Code/open-url") handler = String(contents);
            });
            yield* Layer.build(
              layerPrimaryLinuxStartup({
                XDG_DATA_HOME: "/xdg",
                APPIMAGE: "/Applications/current.AppImage",
                T3CODE_HOME: configured,
              }),
            );
            assert.include(readPaths, expectedSettingsPath);
            assert.include(readPaths, expectedScalePath);
            assert.include(handler ?? "", `T3CODE_HOME='${expected}'`);
            assert.notInclude(handler ?? "", "/home/work-profile");
            assert.notInclude(handler ?? "", "/home/profile /");
          }
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
    },
  );
});
