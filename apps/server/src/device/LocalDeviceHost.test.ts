import { describe, expect, it } from "@effect/vitest";
import * as NodePath from "@effect/platform-node/NodePath";
import * as HostProcess from "@t2code/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as FileSystem from "effect/FileSystem";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import * as LocalDeviceHost from "./LocalDeviceHost.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as NetService from "@t2code/shared/Net";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import { AGENT_DEVICE_VERSION, DEVICE_HUB_VERSION, agentDeviceStateDir } from "./DeviceToolchain.ts";

const processOutput = (code: number, stdout = "", stderr = "", timedOut = false) => ({
  code: ChildProcessSpawner.ExitCode(code),
  stdout,
  stderr,
  timedOut,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const agentFixture = Effect.fn("agentFixture")(function* (
  startup: (
    stateDir: string,
  ) => Effect.Effect<ProcessRunner.ProcessRunOutput, ProcessRunner.ProcessRunError>,
  previousDaemon?: typeof LocalDeviceHost.__testing.AgentDeviceDaemonFile.Type,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t2-device-agent-start-" });
  const hub = {
    cleanup: Effect.void,
    spawnedEnvironments: [] as Array<ChildProcess.CommandOptions["env"]>,
    spawnedArgs: [] as Array<ReadonlyArray<unknown>>,
  };
  const daemonStopRequested = yield* Deferred.make<ReadonlyArray<string>>();
  const stateDir = agentDeviceStateDir(path, path.join(baseDir, "userdata"));
  const daemonHealthy = yield* Ref.make(true);
  const runs: Array<ProcessRunner.ProcessRunInput> = [];
  for (const [name, version, entry] of [
    ["expo-device-hub", DEVICE_HUB_VERSION, "dist/server/cli.mjs"],
    ["agent-device", AGENT_DEVICE_VERSION, "bin/agent-device.mjs"],
  ]) {
    const installDir = path.join(baseDir, "tools", name!, version!);
    const entryPath = path.join(installDir, "node_modules", name!, entry!);
    yield* fs.makeDirectory(path.dirname(entryPath), { recursive: true });
    yield* fs.writeFileString(entryPath, "");
    yield* fs.writeFileString(path.join(installDir, ".install-complete"), version!);
  }
  if (previousDaemon) {
    yield* fs.makeDirectory(stateDir, { recursive: true });
    yield* fs.writeFileString(path.join(stateDir, "daemon.json"), JSON.stringify(previousDaemon));
  }
  const host = yield* LocalDeviceHost.make().pipe(
    Effect.provide(Layer.mergeAll(ServerConfig.layerTest(baseDir, baseDir), NetService.layer)),
    Effect.provideService(HostProcess.Environment, { HOME: baseDir, PATH: "" }),
    Effect.provideService(HostProcess.IsExecutable, false),
    Effect.provideService(HostProcess.Platform, "darwin"),
    Effect.provideService(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) =>
        Effect.addFinalizer(() => hub.cleanup).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (command._tag !== "StandardCommand") return;
              hub.spawnedArgs.push(command.args);
              hub.spawnedEnvironments.push(command.options.env);
            }),
          ),
          Effect.as(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(123),
              stdout: Stream.empty,
              stderr: Stream.empty,
              all: Stream.encodeText(
                Stream.make("  Local:   http://localhost:1/?token=hub-token\n"),
              ),
              exitCode: Effect.never,
              exitStatus: Effect.never,
              isRunning: Effect.succeed(true),
              kill: () => Effect.void,
              stdin: Sink.drain,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
              unref: Effect.succeed(Effect.void),
            }),
          ),
        ),
      ),
    ),
    Effect.provideService(ProcessRunner.ProcessRunner, {
      run: (input) => {
        runs.push(input);
        return input.args.includes("devices")
          ? startup(stateDir)
          : input.args.includes("daemon")
            ? Deferred.succeed(daemonStopRequested, input.args).pipe(Effect.as(processOutput(0)))
            : Effect.succeed(processOutput(0));
      },
    }),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Ref.get(daemonHealthy).pipe(
          Effect.map((healthy) =>
            HttpClientResponse.fromWeb(
              request,
              new Response("ok", {
                status: request.url.endsWith("/health") && !healthy ? 503 : 200,
              }),
            ),
          ),
        ),
      ),
    ),
  );
  yield* host.ensureReady(() => Effect.void);
  return { host, fs, baseDir, stateDir, hub, daemonHealthy, daemonStopRequested, runs };
});

describe("AgentDevice startup", () => {
  it.effect("restarts a cached daemon that no longer answers its health check", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      let attempts = 0;
      const { host, daemonHealthy } = yield* agentFixture((stateDir) =>
        Effect.gen(function* () {
          attempts++;
          yield* fs
            .writeFileString(
              `${stateDir}/daemon.json`,
              JSON.stringify({ httpPort: 12345 + attempts, token: `token-${attempts}` }),
            )
            .pipe(Effect.orDie);
          return processOutput(0);
        }),
      );
      const first = yield* host.ensureAgentReady(() => Effect.void);
      expect((yield* host.ensureAgentReady(() => Effect.void)).agentDevice).toEqual(
        first.agentDevice,
      );
      expect(attempts).toBe(1);

      yield* Ref.set(daemonHealthy, false);
      const restarted = yield* host.ensureAgentReady(() => Effect.void);
      expect(attempts).toBe(2);
      expect(restarted.agentDevice).toMatchObject({
        baseUrl: "http://127.0.0.1:12347",
        token: "token-2",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // regression: #41190 a daemon left by the previous pin keeps answering /health
  it.effect("hands a daemon recorded at another agent-device version to the pinned client", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const previous = { httpPort: 12345, token: "previous-token", version: "0.21.36" };
      const { host, runs } = yield* agentFixture(
        (stateDir) =>
          fs
            .writeFileString(
              `${stateDir}/daemon.json`,
              JSON.stringify({
                httpPort: 23456,
                token: "next-token",
                version: AGENT_DEVICE_VERSION,
              }),
            )
            .pipe(Effect.orDie, Effect.as(processOutput(0))),
        previous,
      );
      const ready = yield* host.ensureAgentReady(() => Effect.void);
      expect(runs.filter((run) => run.args.includes("devices"))).toHaveLength(1);
      expect(ready.agentDevice).toMatchObject({
        baseUrl: "http://127.0.0.1:23456",
        token: "next-token",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps a busy daemon from another version that the pinned client leaves running", () =>
    Effect.gen(function* () {
      const previous = { httpPort: 12345, token: "previous-token", version: "0.21.36" };
      const { host, runs } = yield* agentFixture(
        () => Effect.succeed(processOutput(1)),
        processOutput(0),
        previous,
      );
      const ready = yield* host.ensureAgentReady(() => Effect.void);
      expect(runs.filter((run) => run.args.includes("devices"))).toHaveLength(1);
      expect(ready.agentDevice).toMatchObject({
        baseUrl: "http://127.0.0.1:12345",
        token: "previous-token",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports a stopped daemon a failed replacement left registered", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      let health: Ref.Ref<boolean> | undefined;
      const previous = {
        httpPort: 12345,
        token: "previous-token",
        pid: process.pid,
        version: "0.21.36",
      };
      const { host, stateDir, runs, daemonHealthy } = yield* agentFixture(
        () => (health ? Ref.set(health, false) : Effect.void).pipe(Effect.as(processOutput(1))),
        processOutput(0),
        previous,
      );
      health = daemonHealthy;
      const error = yield* host.ensureAgentReady(() => Effect.void).pipe(Effect.flip);
      expect(runs.filter((run) => run.args.includes("devices"))).toHaveLength(1);
      expect(error).toMatchObject({
        _tag: "AgentDeviceStartError",
        reason: "command_failed",
        exitCode: 1,
      });
      expect(yield* fs.readFileString(path.join(stateDir, "daemon.json"))).toContain(
        previous.token,
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("uses the SDK a later shell environment selects", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t2-device-sdk-" });
      const standard = `${home}/Library/Android/sdk`;
      const profile = `${home}/profile-sdk`;
      for (const root of [standard, profile]) {
        for (const tool of ["platform-tools/adb", "emulator/emulator"]) {
          yield* fs.makeDirectory(`${root}/${tool.split("/")[0]}`, { recursive: true });
          yield* fs.writeFileString(`${root}/${tool}`, "");
        }
      }
      const environment: NodeJS.ProcessEnv = { HOME: home, PATH: "" };
      const { host, hub, runs } = yield* agentFixture(
        (stateDir) =>
          fs
            .writeFileString(
              `${stateDir}/daemon.json`,
              JSON.stringify({ httpPort: 12345, token: "token" }),
            )
            .pipe(Effect.orDie, Effect.as(processOutput(0))),
        processOutput(0),
        undefined,
        environment,
      );
      // The desktop shell snapshot updates the server's environment after the host exists.
      environment.ANDROID_HOME = profile;
      hub.running = false;
      runs.length = 0;
      const ready = yield* host.ensureAgentReady(() => Effect.void);
      yield* ready.run("emulator", ["-list-avds"]);

      const emulator = `${profile}/emulator/emulator`;
      const sdkRuns = runs.filter(
        (run) => run.command === emulator || run.args.includes("devices"),
      );
      // Two hub camera probes, the agent-device launch, and the emulator command.
      expect(sdkRuns.map((run) => run.args[0])).toEqual([
        "-help-camera-front",
        "-help-camera-back",
        expect.stringContaining("agent-device"),
        "-list-avds",
      ]);
      for (const run of sdkRuns) {
        expect(run.env?.ANDROID_HOME).toBe(profile);
        expect(run.env?.PATH?.split(":")[0]).toBe(`${profile}/platform-tools`);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "drops emulated camera overrides once a running hub's emulator supports image files",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const sdk = yield* fs.makeTempDirectoryScoped({ prefix: "t2-device-camera-sdk-" });
        for (const tool of ["platform-tools/adb", "emulator/emulator"]) {
          yield* fs.makeDirectory(`${sdk}/${tool.split("/")[0]}`, { recursive: true });
          yield* fs.writeFileString(`${sdk}/${tool}`, "");
        }
        const environment: NodeJS.ProcessEnv = { HOME: sdk, PATH: "", ANDROID_HOME: sdk };
        const { host, hub } = yield* agentFixture(
          () => Effect.succeed(processOutput(0)),
          processOutput(0),
          undefined,
          environment,
        );
        // ensureReady is the hub's first start; the probe ran with the fixture's empty help.
        hub.cameraHelp = "emulated none";
        hub.running = false;
        yield* host.ensureReady(() => Effect.void);
        hub.running = true;
        expect(hub.spawnedEnvironments.at(-1)?.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS).toBe(
          "-camera-front emulated -camera-back emulated",
        );

        // A live hub with an unchanged emulator answers without probing it.
        const probes = hub.cameraProbes;
        yield* host.ensureReady(() => Effect.void);
        expect(hub.cameraProbes).toBe(probes);

        // The SDK's emulator is updated to one that renders image files while the hub keeps running.
        yield* fs.writeFileString(`${sdk}/emulator/emulator`, "updated");
        hub.cameraHelp = "emulated imagefile:<filename> none";
        yield* host.ensureReady(() => Effect.void);
        expect(hub.spawnedEnvironments.at(-1)?.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS).toBeUndefined();
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports an incompatible lock immediately and retains it for manual repair", () =>
    Effect.gen(function* () {
      const result = processOutput(
        1,
        JSON.stringify({
          success: false,
          error: {
            message: "private command output",
            details: {
              reason: "daemon_registration_unproven",
              inspection: { state: "unproven", reason: "non-directory" },
            },
          },
        }),
      );
      const { host, fs, stateDir } = yield* agentFixture(() => Effect.succeed(result));
      const lock = `${stateDir}/daemon.lock`;
      const legacyOwner = JSON.stringify({ pid: 85669, processStartTime: "old start time" });
      yield* fs.writeFileString(lock, legacyOwner);
      const error = yield* host.ensureAgentReady(() => Effect.void).pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "AgentDeviceStartError",
        reason: "daemon_lock_not_directory",
        exitCode: 1,
        cause: result,
      });
      expect(error.message).toContain("Daemon registration ownership could not be verified");
      expect(error.message).toContain("daemon.lock is not a directory");
      expect(error.message).toContain(stateDir);
      expect(error.message).toContain("original CLI");
      expect(error.message).not.toContain("private command output");
      expect(yield* fs.readFileString(lock)).toBe(legacyOwner);
      expect(yield* host.current).not.toBeNull();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports unknown nonzero exits without exposing arbitrary command output", () =>
    Effect.gen(function* () {
      const result = processOutput(2, "invalid JSON", "private credentials");
      const { host, stateDir } = yield* agentFixture(() => Effect.succeed(result));
      const error = yield* host.ensureAgentReady(() => Effect.void).pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "AgentDeviceStartError",
        reason: "command_failed",
        exitCode: 2,
        cause: result,
      });
      expect(error.message).toContain("exit code 2");
      expect(error.message).toContain(stateDir);
      expect(error.message).not.toContain("private credentials");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // regression: #51442 a registration without a start time left the client waiting forever
  it.effect("reports an unproven daemon registration when startup times out on it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const result = processOutput(1, "", "", true);
      const { host, daemonHealthy } = yield* agentFixture((stateDir) =>
        fs
          .writeFileString(
            `${stateDir}/daemon.json`,
            JSON.stringify({ httpPort: 12345, token: "test-token", pid: 4321 }),
          )
          .pipe(Effect.orDie, Effect.as(result)),
      );
      yield* Ref.set(daemonHealthy, false);
      expect(yield* host.ensureAgentReady(() => Effect.void).pipe(Effect.flip)).toMatchObject({
        _tag: "AgentDeviceStartError",
        reason: "daemon_registration_unproven",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("starts the hub requiring a session token and keeps the one it prints", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { host, hub, baseDir } = yield* agentFixture(() => Effect.succeed(processOutput(0)));
      expect(hub.spawnedArgs[0]).toContain("--require-token");
      expect(hub.spawnedEnvironments[0]?.EXPO_DEVICE_HUB_STATE_DIR).toBe(
        path.join(baseDir, "userdata", "device", "hub"),
      );
      expect((yield* host.current)?.hub.token).toBe("hub-token");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // regression: #33552 a daemon left by a previous server survived every later graceful quit
  it.effect("stops a previous server's daemon with the current pin when its version is gone", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { host, baseDir, stateDir, runs } = yield* agentFixture(
        () => Effect.die("A session that never readies agent tools must not start the daemon"),
        { httpPort: 12345, token: "previous-token", pid: process.pid, version: "0.0.1" },
      );
      yield* host.stop;
      yield* host.stop;
      const daemonStops = runs.filter((run) => run.args.includes("daemon"));
      expect(daemonStops).toHaveLength(1);
      expect(daemonStops[0]?.args).toEqual([
        path.join(
          baseDir,
          "tools",
          "agent-device",
          AGENT_DEVICE_VERSION,
          "node_modules",
          "agent-device",
          "bin",
          "agent-device.mjs",
        ),
        "daemon",
        "stop",
        "--state-dir",
        stateDir,
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("stops the agent daemon while the hub is still shutting down", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { host, hub, stateDir, daemonStopRequested } = yield* agentFixture((stateDir) =>
        fs
          .writeFileString(
            `${stateDir}/daemon.json`,
            JSON.stringify({ httpPort: 12345, token: "test-token" }),
          )
          .pipe(Effect.orDie, Effect.as(processOutput(0))),
      );
      yield* host.ensureAgentReady(() => Effect.void);
      const hubExited = yield* Deferred.make<void>();
      hub.cleanup = Deferred.await(hubExited);
      const stopping = yield* Effect.forkChild(host.stop);
      expect((yield* Deferred.await(daemonStopRequested)).slice(1)).toEqual([
        "daemon",
        "stop",
        "--state-dir",
        stateDir,
      ]);
      yield* Deferred.succeed(hubExited, undefined);
      yield* Fiber.join(stopping);
      expect(yield* fs.exists(`${stateDir}/hub.json`)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

const diagnose = (
  files: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = "darwin",
) =>
  LocalDeviceHost.__testing.platformReason("android").pipe(
    Effect.provideService(HostProcess.Environment, environment),
    Effect.provideService(HostProcess.Platform, platform),
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        exists: (file) => Effect.succeed(files.includes(file)),
      }),
    ),
    Effect.provide(platform === "win32" ? NodePath.layerWin32 : NodePath.layerPosix),
  );

describe("device host environment", () => {
  // regression: #51442 agent-device runs a bare `powershell.exe` to read its own start time
  it.effect("puts Windows PowerShell ahead of PATH on Windows", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const env = LocalDeviceHost.__testing.deviceHostEnvironment(
        { SystemRoot: "C:\\Windows", Path: "C:\\shim;C:\\Windows\\System32" },
        null,
        "win32",
        path,
      );
      expect(env.PATH).toBe(
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0;C:\\shim;C:\\Windows\\System32",
      );
    }).pipe(Effect.provide(NodePath.layerWin32)),
  );
});

describe("Android SDK availability", () => {
  // regression: #30629 connected phones were hidden on hosts without emulator tooling
  it.effect("supports connected Android devices with only Platform-Tools installed", () =>
    Effect.gen(function* () {
      expect(yield* diagnose(["/sdk/platform-tools/adb"], { ANDROID_HOME: "/sdk" })).toBeNull();
      expect(yield* diagnose(["/sdk/emulator/emulator"], { ANDROID_HOME: "/sdk" })).toContain(
        "Platform-Tools are missing from /sdk",
      );
    }),
  );

  it.effect("discovers the standard macOS SDK when ANDROID_HOME is unset or incomplete", () =>
    Effect.gen(function* () {
      const root = "/test/home/Library/Android/sdk";
      const reason = yield* diagnose(
        [
          `${root}/platform-tools/adb`,
          `${root}/emulator/emulator`,
          `${root}/cmdline-tools/latest/bin/avdmanager`,
        ],
        { HOME: "/test/home" },
      );
      expect(reason).toBeNull();
      expect(
        yield* diagnose(
          [
            "/old-sdk/emulator/emulator",
            `${root}/platform-tools/adb`,
            `${root}/emulator/emulator`,
            `${root}/cmdline-tools/latest/bin/avdmanager`,
          ],
          { HOME: "/test/home", ANDROID_HOME: "/old-sdk" },
        ),
      ).toBeNull();
    }),
  );
});

it.effect.each([
  {
    name: "old SDK on macOS",
    platform: "darwin" as const,
    extra: undefined,
    front: "emulated webcam<N> none",
    back: "emulated virtualscene none",
    expected: "-gpu host -camera-front emulated -camera-back emulated",
  },
  {
    name: "imagefile-capable SDK on Linux",
    platform: "linux" as const,
    extra: undefined,
    front: "emulated imagefile:<path> none",
    back: "emulated imagefile:<path> none",
    expected: undefined,
  },
  {
    name: "explicit GPU override on Windows",
    platform: "win32" as const,
    front: "emulated imagefile:<path> none",
    back: "emulated imagefile:<path> none",
    extra: "-gpu auto",
    expected: "-gpu host -gpu auto",
  },
])("sets emulator flags for $name", ({ platform, front, back, extra, expected }) =>
  Effect.gen(function* () {
    const windows = platform === "win32";
    const result = yield* LocalDeviceHost.__testing
      .hubEnvironment({
        ANDROID_HOME: windows ? "C:\\sdk" : "/sdk",
        EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS: extra,
      })
      .pipe(
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(HostProcess.UserId, 1000),
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: (input) => {
            expect(input.command).toBe(
              windows ? "C:\\sdk\\emulator\\emulator.exe" : "/sdk/emulator/emulator",
            );
            expect(input.args[0]).toMatch(/^-help-camera-(front|back)$/);
            return Effect.succeed(
              processOutput(0, input.args[0] === "-help-camera-front" ? front : back),
            );
          },
        }),
        Effect.provide(
          Layer.merge(NodeServices.layer, windows ? NodePath.layerWin32 : NodePath.layerPosix),
        ),
      );
    expect(result.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS).toBe(expected);
  }),
);

it.effect("keeps local Android and iOS available without ffmpeg", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t2-device-ffmpeg-" });
    yield* fs.makeDirectory(`${baseDir}/bin`);
    yield* fs.writeFileString(`${baseDir}/bin/xcrun`, "#!/bin/sh\nexit 0\n");
    yield* fs.chmod(`${baseDir}/bin/xcrun`, 0o755);
    for (const [directory, tool] of [
      ["platform-tools", "adb"],
      ["emulator", "emulator"],
      ["cmdline-tools/latest/bin", "avdmanager"],
    ]) {
      yield* fs.makeDirectory(`${baseDir}/sdk/${directory}`, { recursive: true });
      yield* fs.writeFileString(`${baseDir}/sdk/${directory}/${tool}`, "");
    }
    const onTestHost = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(HostProcess.Environment, {
          HOME: baseDir,
          PATH: `${baseDir}/bin`,
          ANDROID_HOME: `${baseDir}/sdk`,
        }),
        Effect.provideService(HostProcess.Platform, "darwin"),
      );
    const host = yield* LocalDeviceHost.make().pipe(
      Effect.provide(Layer.mergeAll(ServerConfig.layerTest(baseDir, baseDir), NetService.layer)),
      onTestHost,
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die(new Error("Readiness must not make network requests"))),
      ),
      Effect.provideService(ProcessRunner.ProcessRunner, {
        run: () => Effect.die("Platform availability must not probe emulator video"),
      }),
    );
    expect((yield* onTestHost(host.summary)).platforms).toEqual([
      { platform: "ios", available: true },
      { platform: "android", available: true },
    ]);
    expect(yield* onTestHost(host.platformAvailability("android"))).toEqual({
      platform: "android",
      available: true,
    });
    expect(yield* onTestHost(host.platformAvailability("ios"))).toEqual({
      platform: "ios",
      available: true,
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "constructs and inspects an unconfigured host without installing or starting helpers",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t2-device-consent-" });
      const host = yield* LocalDeviceHost.make().pipe(
        Effect.provide(Layer.mergeAll(ServerConfig.layerTest(baseDir, baseDir), NetService.layer)),
        Effect.provideService(HostProcess.Environment, { HOME: baseDir, PATH: "" }),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.die(new Error("Host construction must not spawn processes")),
          ),
        ),
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: () => Effect.die(new Error("Host construction must not run commands")),
        }),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() =>
            Effect.die(new Error("Host construction must not make network requests")),
          ),
        ),
      );
      expect(yield* host.current).toBeNull();
      const error = yield* host
        .ensureReady(() => Effect.die("Must not install without Node"))
        .pipe(Effect.flip, Effect.provideService(HostProcess.IsExecutable, true));
      expect(error.message).toContain("Local device support requires Node.js");
      expect(error.message).toContain("Install Node.js");
      yield* host.stop;
      expect(yield* fs.exists(`${baseDir}/tools`)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
