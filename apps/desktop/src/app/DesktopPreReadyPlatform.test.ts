import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t2code/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { beforeEach, vi } from "vite-plus/test";

const {
  appendSwitchMock,
  getSwitchValueMock,
  hasSwitchMock,
  registerSchemesMock,
  setDesktopNameMock,
  mkdirSyncMock,
  writeFileSyncMock,
  copyFileSyncMock,
  execFileSyncMock,
  readFileSyncMock,
  symlinkSyncMock,
  readlinkSyncMock,
} = vi.hoisted(() => ({
  appendSwitchMock: vi.fn(),
  getSwitchValueMock: vi.fn(),
  hasSwitchMock: vi.fn(),
  registerSchemesMock: vi.fn(),
  setDesktopNameMock: vi.fn(),
  mkdirSyncMock: vi.fn(),
  writeFileSyncMock: vi.fn(),
  copyFileSyncMock: vi.fn(),
  execFileSyncMock: vi.fn(),
  readFileSyncMock: vi.fn(),
  symlinkSyncMock: vi.fn(),
  readlinkSyncMock: vi.fn(),
}));

vi.mock("electron", () => ({
  app: {
    on: vi.fn(),
    setDesktopName: setDesktopNameMock,
    getVersion: () => "0.0.37",
    isPackaged: true,
    getAppPath: () => "/tmp/.mount_T2/resources/app.asar",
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
  copyFileSync: copyFileSyncMock,
  symlinkSync: symlinkSyncMock,
  readlinkSync: readlinkSyncMock,
}));

vi.mock("node:child_process", () => ({
  execFileSync: execFileSyncMock,
}));

import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopPreReadyPlatform from "./DesktopPreReadyPlatform.ts";
import * as Context from "effect/Context";

describe("DesktopPreReadyPlatform", () => {
  beforeEach(() => {
    appendSwitchMock.mockReset();
    getSwitchValueMock.mockReset();
    hasSwitchMock.mockReset();
    registerSchemesMock.mockReset();
    setDesktopNameMock.mockReset();
    mkdirSyncMock.mockReset();
    writeFileSyncMock.mockReset();
    copyFileSyncMock.mockReset();
    execFileSyncMock.mockReset();
    readFileSyncMock.mockReset().mockReturnValue("{}");
    symlinkSyncMock.mockReset();
    readlinkSyncMock.mockReset();
  });

  it.effect.each([
    { previousEntry: undefined, label: "missing" },
    { previousEntry: 'Exec="/Applications/deleted-previous.AppImage" %U', label: "stale" },
  ])("prepares a $label Linux desktop entry before startup yields", ({ previousEntry }) => {
    vi.stubEnv("VITE_DEV_SERVER_URL", "");
    getSwitchValueMock.mockReturnValue("");
    let desktopName = "t2code.desktop";
    let desktopEntry = previousEntry;
    let iconInstalled = false;
    let handler: string | undefined;
    const iconSource = "/tmp/.mount_T2/resources/app.asar/apps/desktop/prod-resources/icon.png";
    const iconPath = "/xdg/icons/t2code.desktop.png";
    const iconBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    readFileSyncMock.mockImplementation((path: string) => {
      if (path === iconSource) return iconBytes;
      return "{}";
    });
    setDesktopNameMock.mockImplementation((name: string) => {
      desktopName = name;
    });
    writeFileSyncMock.mockImplementation((path: string, contents: string | Buffer) => {
      if (path === "/xdg/applications/t2code.desktop") desktopEntry = String(contents);
      if (path === "/xdg/t2code/open-url") handler = String(contents);
      if (path === iconPath) iconInstalled = Buffer.compare(Buffer.from(contents), iconBytes) === 0;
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
          DesktopPreReadyPlatform.layer.pipe(
            Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
            Layer.provide(
              DesktopConfig.layerTest({
                XDG_DATA_HOME: "/xdg",
                APPIMAGE: "/Applications/current.AppImage",
                T2CODE_HOME: " /home/alice/.t2-desktop ",
              }),
            ),
          ),
        );
        const identity = yield* Effect.promise(() => portalIdentity);
        assert.equal(identity.desktopName, "t2code.desktop");
        assert.include(identity.desktopEntry ?? "", "Exec=/xdg/t2code/open-url %U");
        assert.include(identity.handler ?? "", "app='/Applications/current.AppImage'");
        assert.include(identity.handler ?? "", "T2CODE_HOME='/home/alice/.t2-desktop'");
        assert.include(identity.desktopEntry ?? "", "Name=T2 Code (Beta)");
        assert.include(identity.desktopEntry ?? "", "MimeType=x-scheme-handler/t2code;");
        assert.include(identity.desktopEntry ?? "", "Icon=/xdg/icons/t2code.desktop.png");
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
      const entryPath = "/xdg/applications/t2code.desktop";
      const files = new Map([[entryPath, "Exec=/Applications/T2-Code-0.1.8-x86_64.AppImage %U\n"]]);
      readFileSyncMock.mockImplementation((path: string) => files.get(path) ?? "{}");
      writeFileSyncMock.mockImplementation((path: string, contents: string | Buffer) => {
        files.set(path, String(contents));
      });

      return Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(
            DesktopPreReadyPlatform.layer.pipe(
              Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
              Layer.provide(
                DesktopConfig.layerTest({
                  XDG_DATA_HOME: "/xdg",
                  APPIMAGE: "/Applications/T2-Code-x86_64.AppImage",
                  APPIMAGE_SILENT_INSTALL: relaunchedByUpdater,
                }),
              ),
            ),
          );
          assert.deepEqual(
            symlinkSyncMock.mock.calls,
            restored
              ? [["T2-Code-x86_64.AppImage", "/Applications/T2-Code-0.1.8-x86_64.AppImage"]]
              : [],
          );
          assert.include(
            files.get("/xdg/t2code/open-url"),
            "app='/Applications/T2-Code-x86_64.AppImage'",
          );
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
    },
  );

  it.effect("keeps the .deb entry on the link a running instance registered", () => {
    vi.stubEnv("VITE_DEV_SERVER_URL", "");
    getSwitchValueMock.mockReturnValue("");
    const execPath = process.execPath;
    process.execPath = "/opt/T2 Code (Beta)/t2code";
    readlinkSyncMock.mockReturnValue(process.execPath);

    return Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(
          DesktopPreReadyPlatform.layer.pipe(
            Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
            Layer.provide(DesktopConfig.layerTest({ XDG_DATA_HOME: "/xdg" })),
          ),
        );
        const entry = writeFileSyncMock.mock.calls.find(([path]) => path.endsWith(".desktop"))?.[1];
        assert.include(String(entry), "Exec=/xdg/t2code/t2code %U");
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

  it.effect("preserves an explicit Linux password-store switch", () => {
    hasSwitchMock.mockImplementation((switchName) => switchName === "password-store");
    getSwitchValueMock.mockReturnValue(" basic ");

    return Effect.gen(function* () {
      const options = yield* DesktopPreReadyPlatform.DesktopPreReadyElectronOptions;

      assert.equal(options.linuxPasswordStoreCommandLine, "basic");
      assert.isFalse(appendSwitchMock.mock.calls.some(([name]) => name === "password-store"));
    }).pipe(
      Effect.provide(
        DesktopPreReadyPlatform.layer.pipe(
          Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
        ),
      ),
    );
  });

  it.effect("points the early portal entry at a configured distribution launcher", () => {
    vi.stubEnv("VITE_DEV_SERVER_URL", "");
    getSwitchValueMock.mockReturnValue("");

    return Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(
          DesktopPreReadyPlatform.layer.pipe(
            Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
            Layer.provide(
              DesktopConfig.layerTest({
                XDG_DATA_HOME: "/xdg",
                APPIMAGE: "/Applications/current.AppImage",
                T2CODE_DESKTOP_LAUNCHER_PATH: " /opt/T2 Code/t2code ",
              }),
            ),
          ),
        );
        const entry = writeFileSyncMock.mock.calls.find(
          ([path]) => path === "/xdg/applications/t2code.desktop",
        )?.[1];
        assert.include(entry, 'Exec="/opt/T2 Code/t2code" %U');
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
  });

  it.effect(
    "acquires a synchronous pre-ready layer before an asynchronous Clerk-shaped layer",
    () =>
      Effect.gen(function* () {
        class ClerkShaped extends Context.Service<ClerkShaped, { readonly ready: true }>()(
          "@t2code/desktop/app/DesktopPreReadyPlatform.test/ClerkShaped",
        ) {}

        const events: Array<string> = [];
        registerSchemesMock.mockImplementation(() => {
          events.push("pre-ready");
        });

        const layerPreReady = DesktopPreReadyPlatform.layer.pipe(
          Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
        );

        const layerClerkShaped = Layer.effect(
          ClerkShaped,
          Effect.promise(() => Promise.resolve()).pipe(
            Effect.map(() => {
              events.push("clerk");
              return { ready: true as const };
            }),
          ),
        );

        const layerRuntime = layerClerkShaped.pipe(
          Layer.flatMap((clerkContext) => Layer.succeedContext(clerkContext)),
          Layer.provideMerge(layerPreReady),
        );

        const result = yield* Effect.all({
          clerk: ClerkShaped,
          preReady: DesktopPreReadyPlatform.DesktopPreReadyElectronOptions,
        }).pipe(Effect.provide(layerRuntime));

        assert.deepEqual(result, {
          clerk: { ready: true },
          preReady: {
            linux: null,
            linuxPasswordStoreCommandLine: null,
          },
        });
        assert.deepEqual(events, ["pre-ready", "clerk"]);
        assert.equal(registerSchemesMock.mock.calls.length, 1);
        assert.equal(appendSwitchMock.mock.calls.length, 0);
        assert.equal(setDesktopNameMock.mock.calls.length, 0);
      }),
  );
});
