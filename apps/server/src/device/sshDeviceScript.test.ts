// oxlint-disable effecttsgo/node-builtin-import -- verifies generated remote scripts using real shell and Node processes.
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeVM from "node:vm";
import * as NodeModule from "node:module";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { AGENT_DEVICE_VERSION, DEVICE_HUB_VERSION } from "./DeviceToolchain.ts";
import { quoteRemoteArg, remoteDeviceEnvironment, remoteDeviceScript } from "./sshDeviceScript.ts";

const require = NodeModule.createRequire(import.meta.url);

const exec = NodeUtil.promisify(NodeChildProcess.execFile);

// Installed JDKs at these fixed paths would win over the fixtures, so the Java cases run without them.
const hostFreeEnvironment = remoteDeviceEnvironment
  .replace(":/opt/homebrew/bin:/usr/local/bin", "")
  .replace(" /opt/android-studio/jbr", "")
  .replace(" /Applications/Android\\ Studio.app/Contents/jbr/Contents/Home", "");

const executable = async (file: string, body = "exit 0") => {
  await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true });
  await NodeFSP.writeFile(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
};

const completeSdk = async (sdk: string, adb = "echo Android Debug Bridge") => {
  await executable(NodePath.join(sdk, "platform-tools/adb"), adb);
  await executable(NodePath.join(sdk, "emulator/emulator"));
  await executable(NodePath.join(sdk, "cmdline-tools/latest/bin/avdmanager"));
};

/** Runs the probe through the SSH shell setup, then `after` in that same shell. */
const probeAndroid = (setup: (home: string) => Promise<Record<string, string>>, after = "true") =>
  Effect.promise(async () => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ssh-sdk-"));
    try {
      const env = await setup(home);
      await executable(NodePath.join(home, "bin/npm"), "echo 10.0.0");
      const probe = NodePath.join(home, "probe.cjs");
      await NodeFSP.writeFile(probe, remoteDeviceScript("fixture", "probe"));
      const result = await exec(
        "/bin/sh",
        ["-c", `${remoteDeviceEnvironment}\n"$NODE" "$PROBE" && ${after}`],
        {
          env: {
            HOME: home,
            PATH: `${NodePath.join(home, "bin")}:/usr/bin:/bin`,
            NODE: process.execPath,
            PROBE: probe,
            ...env,
          },
        },
      );
      const [inventory = "", ...rest] = result.stdout.trim().split("\n");
      const android = JSON.parse(inventory).platforms.find(
        (entry: { platform: string }) => entry.platform === "android",
      );
      return { android, after: rest.join("\n") };
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  });

it.effect("uses the SDK the probe accepted for later SSH commands", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    let sdk = "";
    const result = yield* probeAndroid(async (home) => {
      // Incomplete default locations must not shadow the configured SDK.
      await NodeFSP.mkdir(NodePath.join(home, "Library/Android/sdk"), { recursive: true });
      await NodeFSP.mkdir(NodePath.join(home, "Android/Sdk"), { recursive: true });
      sdk = NodePath.join(home, "custom-sdk");
      await completeSdk(sdk);
      return { ANDROID_SDK_ROOT: sdk };
    }, "command -v emulator");
    expect(result.android).toEqual({ platform: "android", available: true });
    expect(result.after).toBe(NodePath.join(sdk, "emulator/emulator"));
  }),
);

it.effect("finds Android Studio Java on macOS when the java launcher has no JDK", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ssh-java-"));
      try {
        // The macOS java launcher exits with an error when no JDK is installed.
        await executable(
          NodePath.join(home, "bin/java"),
          "echo 'Unable to locate a Java Runtime.' >&2; exit 1",
        );
        const javaHome = NodePath.join(
          home,
          "Applications/Android Studio.app/Contents/jbr/Contents/Home",
        );
        await executable(NodePath.join(javaHome, "bin/java"));
        const result = await exec("/bin/sh", ["-c", `${hostFreeEnvironment}\necho "$JAVA_HOME"`], {
          env: { HOME: home, PATH: NodePath.join(home, "bin"), JAVA_HOME: "" },
        });
        expect(result.stdout.trim()).toBe(javaHome);
      } finally {
        await NodeFSP.rm(home, { recursive: true, force: true });
      }
    });
  }),
);

it.effect("preserves shell metacharacters and newlines in remote arguments", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const value = "quotes ' \" ; $(echo expanded) $HOME\nnext line";
      const result = await exec("sh", ["-c", `printf %s ${quoteRemoteArg(value)}`]);
      expect(result.stdout).toBe(value);
    });
  }),
);

it.each([
  ["start", "success"],
  ["agent-start", "success"],
  ["agent-start", "worker failure"],
  ["agent-start", "worker exit"],
] as const)(
  "Windows %s relays the isolated worker's %s and cleans up the bootstrap",
  async (mode, scenario) => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ssh-O'Neil-‘O’Brien‚‛-"));
    const execPath = "C:\\Program Files\\nodejs\\node.exe";
    const owner = "test-owner";
    const state = NodePath.join(home, ".t3/device/hosts", owner);
    const tools = NodePath.join(home, ".t3/device/tools");
    const sdk = NodePath.join(home, "sdk");
    const messages: Array<string> = [];
    const errors: Array<string> = [];
    let launches = 0;
    let workers = 0;
    let launcherExitCode = 0;
    let workerExited = scenario === "worker exit";
    const markWorkerExited = () => {
      workerExited = true;
    };
    const psQuote = (value: string) => `'${value.replace(/['\u2018-\u201b]/g, (c) => c + c)}'`;
    const run = (script: string, worker: boolean, directory = state): Promise<void> => {
      if (worker) workers++;
      return NodeVM.runInNewContext(script, {
        __dirname: directory,
        require: (name: string) => {
          if (name === "node:fs")
            return {
              ...NodeFS,
              symlinkSync: (target: string, file: string) =>
                NodeFS.writeFileSync(file, target, { flag: "wx" }),
              readlinkSync: (file: string) => NodeFS.readFileSync(file, "utf8"),
            };
          if (name === "node:os") return { ...NodeOS, homedir: () => home };
          if (name === "node:child_process")
            return {
              spawn: () => {
                throw Error("Unexpected service restart");
              },
              spawnSync: (command: string, args: Array<string>) => {
                if (command === "powershell.exe" && args.includes("-EncodedCommand")) {
                  const launchScript = Buffer.from(
                    args[args.indexOf("-EncodedCommand") + 1]!,
                    "base64",
                  ).toString("utf16le");
                  expect(launchScript).toContain(
                    "EnvironmentVariables = [string[]]@([Environment]::GetEnvironmentVariables()",
                  );
                  expect(launchScript).toContain("ProcessStartupInformation = $startup");
                  expect(launchScript).toContain("t3-ssh-O''Neil-‘‘O’’Brien‚‚‛‛-");
                  expect(launchScript).toContain(`CurrentDirectory = ${psQuote(home)}`);
                  expect([command, ...args].join(" ").length + 1).toBeLessThan(30000);
                  launches++;
                  if (scenario === "worker exit")
                    return {
                      status: 0,
                      stdout: JSON.stringify({ ReturnValue: 0, ProcessId: 1234 }),
                    };
                  const directory = NodeFS.readdirSync(state).find((name) =>
                    name.startsWith(".bootstrap-"),
                  )!;
                  const file = NodePath.join(state, directory, "bootstrap.cjs");
                  const commandLine = `"${execPath}" "${file}"`;
                  expect(launchScript).toContain(`CommandLine = ${psQuote(commandLine)}`);
                  void run(NodeFS.readFileSync(file, "utf8"), true, NodePath.dirname(file)).then(
                    markWorkerExited,
                    markWorkerExited,
                  );
                  return { status: 0, stdout: JSON.stringify({ ReturnValue: 0, ProcessId: 1234 }) };
                }
                return {
                  status:
                    command === "xcrun" ||
                    (worker &&
                      scenario === "worker failure" &&
                      command === NodePath.join(sdk, "platform-tools", "adb"))
                      ? 1
                      : 0,
                  stdout: command === "powershell.exe" ? "[]" : "",
                  stderr: "",
                };
              },
            };
          return require(name);
        },
        process: {
          platform: "win32",
          execPath,
          pid: worker ? 1234 : 5678,
          set exitCode(code: number) {
            if (!worker) launcherExitCode = code;
          },
          versions: process.versions,
          env: { ANDROID_HOME: sdk },
          cwd: () => home,
          kill: (pid: number) => {
            if (pid === 1234 && workerExited)
              throw Object.assign(Error("exited"), { code: "ESRCH" });
          },
        },
        fetch: async () => ({ ok: true }),
        AbortSignal,
        Buffer,
        setTimeout: (callback: () => void) => {
          void Promise.resolve().then(callback);
        },
        console: {
          log: (value: string) => {
            messages.push(value);
          },
          error: (error: string) => {
            errors.push(error);
          },
        },
      });
    };
    try {
      await NodeFSP.mkdir(state, { recursive: true });
      await completeSdk(sdk);
      const abandoned = NodePath.join(state, ".bootstrap-abandoned");
      await NodeFSP.mkdir(abandoned);
      await NodeFSP.utimes(abandoned, 0, 0);
      for (const [name, version, entry] of [
        ["expo-device-hub", DEVICE_HUB_VERSION, "dist/server/cli.mjs"],
        ["agent-device", AGENT_DEVICE_VERSION, "bin/agent-device.mjs"],
      ] as const) {
        const directory = NodePath.join(tools, `${name}@${version}`);
        const entryPath = NodePath.join(directory, "node_modules", name, entry);
        await NodeFSP.mkdir(NodePath.dirname(entryPath), { recursive: true });
        await NodeFSP.writeFile(entryPath, "");
        await NodeFSP.writeFile(NodePath.join(directory, ".install-complete"), version);
        if (name === "expo-device-hub")
          await NodeFSP.writeFile(
            NodePath.join(state, "hub.json"),
            JSON.stringify({
              owner,
              pid: 42,
              token: "test-hub-token",
              port: 12345,
              entryPath,
              platform: "android",
              emulatorExtraArgs: "",
            }),
          );
        else {
          await NodeFSP.writeFile(
            NodePath.join(state, "agent.json"),
            JSON.stringify({ entryPath }),
          );
          await NodeFSP.writeFile(
            NodePath.join(state, "daemon.json"),
            JSON.stringify({ pid: 43, httpPort: 23456, token: "test-token" }),
          );
        }
      }
      await run(remoteDeviceScript(owner, mode), false);
      expect(launches).toBe(1);
      expect(workers).toBe(scenario === "worker exit" ? 0 : 1);
      expect(launcherExitCode).toBe(scenario === "success" ? 0 : 1);
      if (scenario !== "success") {
        expect(messages).toEqual([]);
        expect(errors).toEqual([
          expect.stringContaining(
            scenario === "worker exit" ? "exited without a response" : "failed to run",
          ),
        ]);
      } else {
        expect(errors).toEqual([]);
        expect(messages).toHaveLength(1);
        const result = JSON.parse(messages[0]!);
        expect(result).toMatchObject({ hubPort: 12345, hubToken: "test-hub-token" });
        if (mode === "agent-start") {
          expect(result).toMatchObject({ daemonPort: 23456, token: "test-token" });
        } else {
          expect(result).not.toHaveProperty("daemonPort");
          expect(result).not.toHaveProperty("token");
          expect(result).not.toHaveProperty("entryPath");
          expect(NodeFS.existsSync(NodePath.join(state, "daemon.json"))).toBe(false);
        }
      }
      expect(
        (await NodeFSP.readdir(state)).filter((name) => name.startsWith(".bootstrap-")),
      ).toEqual([]);
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  },
);

it.effect.each([
  { platform: "darwin", expected: "-gpu host -gpu auto" },
  { platform: "linux", expected: "-gpu auto" },
])("starts the hub with token and GPU flags on $platform", ({ platform, expected }) =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ssh-hub-"));
      const run = (mode: "start" | "stop") =>
        NodeChildProcess.spawnSync(process.execPath, [], {
          input:
            `Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });\n` +
            remoteDeviceScript("owner", mode),
          env: {
            HOME: home,
            PATH: `${NodePath.join(home, "bin")}:/usr/bin:/bin`,
            ANDROID_HOME: NodePath.join(home, "sdk"),
            EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS: "-gpu auto",
          },
          encoding: "utf8",
        });
      try {
        const state = NodePath.join(home, ".t3/device/hosts/owner");
        const install = NodePath.join(
          home,
          ".t3/device/tools",
          `expo-device-hub@${DEVICE_HUB_VERSION}`,
        );
        const entry = NodePath.join(install, "node_modules/expo-device-hub/dist/server/cli.mjs");
        await completeSdk(NodePath.join(home, "sdk"));
        await NodeFSP.mkdir(NodePath.dirname(entry), { recursive: true });
        await NodeFSP.writeFile(NodePath.join(install, ".install-complete"), DEVICE_HUB_VERSION);
        // Stands in for the hub: it serves /readyz and prints its startup link.
        await NodeFSP.writeFile(
          entry,
          `import * as http from "node:http";
const args = process.argv.slice(2);
const token = args.includes("--require-token") ? "printed-token" : undefined;
http.createServer((_request, response) => response.end("ok")).listen(Number(args[args.indexOf("--port") + 1]), "127.0.0.1", () => {
  console.log("  Local:   http://localhost/" + (token ? "?token=" + token : ""));
  console.log("gpu-args=" + process.env.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS);
  console.log("state-dir=" + process.env.EXPO_DEVICE_HUB_STATE_DIR);
});`,
        );

        // Earlier hub runs log multibyte text, such as Apple's curly-quoted CoreDevice errors.
        await NodeFSP.mkdir(state, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(state, "hub.log"),
          "“Get Display Info” is not supported\n".repeat(20),
          { mode: 0o600 },
        );

        const started = run("start");
        expect(started.stderr).toBe("");
        expect(JSON.parse(started.stdout).hubToken).toBe("printed-token");
        expect(
          JSON.parse(await NodeFSP.readFile(NodePath.join(state, "hub.json"), "utf8")).token,
        ).toBe("printed-token");
        expect((await NodeFSP.stat(NodePath.join(state, "hub.log"))).mode & 0o077).toBe(0);
        const log = await NodeFSP.readFile(NodePath.join(state, "hub.log"), "utf8");
        expect(log).toContain(`state-dir=${state}\n`);
        expect(log).toContain(`gpu-args=${expected}\n`);
      } finally {
        run("stop");
        await NodeFSP.rm(home, { recursive: true, force: true });
      }
    });
  }),
);

it.effect("stop kills a hub that ignores SIGTERM instead of leaving it running", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ssh-hub-stop-"));
      const run = (mode: "start" | "stop") =>
        NodeChildProcess.spawnSync(process.execPath, [], {
          input: remoteDeviceScript("owner", mode),
          env: {
            HOME: home,
            PATH: `${NodePath.join(home, "bin")}:/usr/bin:/bin`,
            ANDROID_HOME: NodePath.join(home, "sdk"),
          },
          encoding: "utf8",
        });
      let pid: number | undefined;
      try {
        const state = NodePath.join(home, ".t3/device/hosts/owner");
        const install = NodePath.join(
          home,
          ".t3/device/tools",
          `expo-device-hub@${DEVICE_HUB_VERSION}`,
        );
        const entry = NodePath.join(install, "node_modules/expo-device-hub/dist/server/cli.mjs");
        await completeSdk(NodePath.join(home, "sdk"));
        await NodeFSP.mkdir(NodePath.dirname(entry), { recursive: true });
        await NodeFSP.writeFile(NodePath.join(install, ".install-complete"), DEVICE_HUB_VERSION);
        // A hub that keeps running through SIGTERM, as one busy shutting down a device can.
        await NodeFSP.writeFile(
          entry,
          `import * as http from "node:http";
process.on("SIGTERM", () => {});
const args = process.argv.slice(2);
http.createServer((_request, response) => response.end("ok")).listen(Number(args[args.indexOf("--port") + 1]), "127.0.0.1", () => {
  console.log("  Local:   http://localhost/?token=printed-token");
});`,
        );

        expect(run("start").stderr).toBe("");
        pid = JSON.parse(await NodeFSP.readFile(NodePath.join(state, "hub.json"), "utf8")).pid;
        expect(run("stop").status).toBe(0);
        let running = true;
        try {
          process.kill(pid!, 0);
        } catch {
          running = false;
        }
        expect(running).toBe(false);
      } finally {
        if (pid !== undefined) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
        await NodeFSP.rm(home, { recursive: true, force: true });
      }
    });
  }),
);

it.effect("stop keeps the hub record and fails when the hub outlives SIGKILL", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ssh-hub-stuck-"));
      // SIGKILL has no effect on a process stuck in uninterruptible I/O; the preload stands in for that.
      const preload = NodePath.join(home, "unkillable.cjs");
      await NodeFSP.writeFile(
        preload,
        `const kill = process.kill.bind(process);
process.kill = (pid, signal) => (signal === "SIGKILL" ? true : kill(pid, signal));`,
      );
      const run = (mode: "start" | "stop", stuck = false) =>
        NodeChildProcess.spawnSync(process.execPath, [], {
          input: remoteDeviceScript("owner", mode),
          env: {
            HOME: home,
            PATH: `${NodePath.join(home, "bin")}:/usr/bin:/bin`,
            ANDROID_HOME: NodePath.join(home, "sdk"),
            ...(stuck ? { NODE_OPTIONS: `--require ${preload}` } : {}),
          },
          encoding: "utf8",
        });
      let pid: number | undefined;
      try {
        const state = NodePath.join(home, ".t3/device/hosts/owner");
        const install = NodePath.join(
          home,
          ".t3/device/tools",
          `expo-device-hub@${DEVICE_HUB_VERSION}`,
        );
        const entry = NodePath.join(install, "node_modules/expo-device-hub/dist/server/cli.mjs");
        await completeSdk(NodePath.join(home, "sdk"));
        await NodeFSP.mkdir(NodePath.dirname(entry), { recursive: true });
        await NodeFSP.writeFile(NodePath.join(install, ".install-complete"), DEVICE_HUB_VERSION);
        await NodeFSP.writeFile(
          entry,
          `import * as http from "node:http";
process.on("SIGTERM", () => {});
const args = process.argv.slice(2);
http.createServer((_request, response) => response.end("ok")).listen(Number(args[args.indexOf("--port") + 1]), "127.0.0.1", () => {
  console.log("  Local:   http://localhost/?token=printed-token");
});`,
        );

        expect(run("start").stderr).toBe("");
        const hubFile = NodePath.join(state, "hub.json");
        pid = JSON.parse(await NodeFSP.readFile(hubFile, "utf8")).pid;
        const stopped = run("stop", true);
        process.kill(pid!, 0);
        expect(JSON.parse(await NodeFSP.readFile(hubFile, "utf8")).pid).toBe(pid);
        expect(stopped.status).not.toBe(0);
      } finally {
        if (pid !== undefined) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
        await NodeFSP.rm(home, { recursive: true, force: true });
      }
    });
  }),
);
