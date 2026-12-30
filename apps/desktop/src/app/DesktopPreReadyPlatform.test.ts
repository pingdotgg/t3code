import * as NodeEvents from "node:events";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { afterEach, beforeEach, vi } from "vite-plus/test";

const {
  appendSwitchMock,
  getSwitchValueMock,
  hasSwitchMock,
  registerSchemesMock,
  setDesktopNameMock,
  mkdirSyncMock,
  writeFileSyncMock,
  writeSyncMock,
  copyFileSyncMock,
  execFileSyncMock,
  spawnMock,
  netConnectMock,
  workerDataState,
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
  writeSyncMock: vi.fn(),
  copyFileSyncMock: vi.fn(),
  execFileSyncMock: vi.fn(),
  spawnMock: vi.fn(),
  netConnectMock: vi.fn(),
  workerDataState: {
    current: { args: ["--ozone-platform=wayland"], canRestart: true } as {
      readonly args: ReadonlyArray<string>;
      readonly canRestart: boolean;
    },
  },
  readFileSyncMock: vi.fn(),
  symlinkSyncMock: vi.fn(),
  readlinkSyncMock: vi.fn(),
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
  writeSync: writeSyncMock,
  copyFileSync: copyFileSyncMock,
  symlinkSync: symlinkSyncMock,
  readlinkSync: readlinkSyncMock,
}));

vi.mock("node:child_process", () => ({
  execFileSync: execFileSyncMock,
  spawn: spawnMock,
}));

vi.mock("node:net", () => ({
  connect: netConnectMock,
}));

vi.mock("node:worker_threads", () => ({
  Worker: vi.fn(),
  get workerData() {
    return workerDataState.current;
  },
}));

import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopPreReadyPlatform from "./DesktopPreReadyPlatform.ts";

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
    let desktopName = "t3code.desktop";
    let desktopEntry = previousEntry;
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
      if (path === "/xdg/applications/com.t3tools.T3Code.desktop") desktopEntry = String(contents);
      if (path === "/xdg/com.t3tools.T3Code/open-url") handler = String(contents);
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
            Layer.provide(Layer.succeed(HostProcess.HomeDirectory, "/home/alice")),
            Layer.provide(
              DesktopConfig.layerTest({
                XDG_DATA_HOME: "/xdg",
                APPIMAGE: "/Applications/current.AppImage",
                T3CODE_HOME: " ~/.t3-desktop ",
              }),
            ),
          ),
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
            DesktopPreReadyPlatform.layer.pipe(
              Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
              Layer.provide(
                DesktopConfig.layerTest({
                  XDG_DATA_HOME: "/xdg",
                  APPIMAGE: "/Applications/T3-Code-x86_64.AppImage",
                  APPIMAGE_SILENT_INSTALL: relaunchedByUpdater,
                }),
              ),
            ),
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
        yield* Layer.build(
          DesktopPreReadyPlatform.layer.pipe(
            Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
            Layer.provide(DesktopConfig.layerTest({ XDG_DATA_HOME: "/xdg" })),
          ),
        );
        const entry = writeFileSyncMock.mock.calls.find(([path]) => path.endsWith(".desktop"))?.[1];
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
        yield* Layer.build(
          DesktopPreReadyPlatform.layer.pipe(
            Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
            Layer.provide(Layer.succeed(HostProcess.HomeDirectory, "/home/alice")),
            Layer.provide(DesktopConfig.layerTest({ XDG_DATA_HOME: "data" })),
          ),
        );
        const entryPath = writeFileSyncMock.mock.calls.find(([path]) =>
          path.endsWith(".desktop"),
        )?.[0];
        assert.equal(entryPath, "/home/alice/.local/share/applications/com.t3tools.T3Code.desktop");
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
  });
});

describe("DesktopWaylandOutputWorker", () => {
  const words = (...values: ReadonlyArray<number>) => Buffer.from(Uint32Array.from(values).buffer);
  const LIST_DONE = words(3, 12 << 16);
  const OUTPUT_GLOBAL = Buffer.concat([words(10), Buffer.from("wl_output\0")]);

  const createMockSocket = () => {
    const emitter = new NodeEvents.EventEmitter();
    let destroyed = false;
    return Object.assign(emitter, {
      write: vi.fn(),
      destroy: vi.fn(() => {
        if (destroyed) return;
        destroyed = true;
        emitter.emit("close");
      }),
    });
  };

  let killSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
    writeSyncMock.mockReset();
    spawnMock.mockReset();
    netConnectMock.mockReset();
    killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
  });

  afterEach(() => {
    killSpy.mockRestore();
    vi.useRealTimers();
  });

  it("restarts on X11 when the Wayland socket errors before advertising an output", async () => {
    const socket = createMockSocket();
    netConnectMock.mockReturnValue(socket);
    workerDataState.current = {
      args: ["--ozone-platform=wayland", "--user-data-dir=/tmp/t3"],
      canRestart: true,
    };

    await import("./DesktopWaylandOutputWorker.ts");
    socket.emit("error", Object.assign(new Error("EPIPE"), { code: "EPIPE" }));
    socket.emit("close");
    vi.advanceTimersByTime(3_000);

    assert.equal(spawnMock.mock.calls.length, 1);
    const spawnArgs = spawnMock.mock.calls[0]?.[1] as ReadonlyArray<string>;
    assert.include(spawnArgs, "--ozone-platform=x11");
    assert.notInclude(spawnArgs, "--ozone-platform=wayland");
    assert.include(spawnArgs, "--user-data-dir=/tmp/t3");
    assert.include(String(writeSyncMock.mock.calls[0]?.[1]), "the display connection failed");
    assert.deepEqual(killSpy.mock.calls, [[process.pid, "SIGKILL"]]);
  });

  it("reports and exits when the Wayland socket closes cleanly without an output", async () => {
    const socket = createMockSocket();
    netConnectMock.mockReturnValue(socket);
    workerDataState.current = { args: ["--ozone-platform=wayland"], canRestart: false };

    await import("./DesktopWaylandOutputWorker.ts");
    socket.emit("connect");
    socket.emit("close");
    vi.advanceTimersByTime(3_000);

    assert.equal(spawnMock.mock.calls.length, 0);
    assert.include(
      String(writeSyncMock.mock.calls[0]?.[1]),
      "the display connection failed. Start with --ozone-platform=x11",
    );
    assert.deepEqual(killSpy.mock.calls, [[process.pid, "SIGKILL"]]);
  });

  it("keeps the grace timer when a socket error happens after sync completes with no outputs", async () => {
    const socket = createMockSocket();
    netConnectMock.mockReturnValue(socket);
    workerDataState.current = { args: ["--ozone-platform=wayland"], canRestart: false };

    await import("./DesktopWaylandOutputWorker.ts");
    socket.emit("data", LIST_DONE);
    vi.advanceTimersByTime(1_000);
    socket.emit("error", Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" }));
    socket.emit("close");
    vi.advanceTimersByTime(2_000);

    assert.include(String(writeSyncMock.mock.calls[0]?.[1]), "no display is connected");
    assert.deepEqual(killSpy.mock.calls, [[process.pid, "SIGKILL"]]);
  });

  it("does not recover when the socket closes after wl_output is advertised", async () => {
    const socket = createMockSocket();
    netConnectMock.mockReturnValue(socket);
    workerDataState.current = { args: ["--ozone-platform=wayland"], canRestart: true };

    await import("./DesktopWaylandOutputWorker.ts");
    socket.emit("data", LIST_DONE);
    socket.emit("data", OUTPUT_GLOBAL);
    vi.advanceTimersByTime(10_000);

    assert.equal(socket.destroy.mock.calls.length, 1);
    assert.equal(spawnMock.mock.calls.length, 0);
    assert.equal(killSpy.mock.calls.length, 0);
  });
});
