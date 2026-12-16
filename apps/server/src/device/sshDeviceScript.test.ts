// oxlint-disable effecttsgo/node-builtin-import -- verifies generated remote scripts using real shell and Node processes.
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import { expect, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { DEVICE_HUB_VERSION } from "./DeviceToolchain.ts";
import { quoteRemoteArg, remoteDeviceEnvironment, remoteDeviceScript } from "./sshDeviceScript.ts";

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
      await executable(NodePath.join(home, ".local/bin/npm"), "echo 10.0.0");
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

it.effect("does not offer Android when the SDK adb cannot run", () =>
  Effect.gen(function* () {
    const { android } = yield* probeAndroid(async (home) => {
      const sdk = NodePath.join(home, "sdk");
      await completeSdk(sdk, "exit 1");
      return { ANDROID_HOME: sdk };
    });
    expect(android).toEqual({ platform: "android", available: false, reason: expect.any(String) });
  }),
);

it.effect("does not offer Android when SDK tools are directories", () =>
  Effect.gen(function* () {
    const { android } = yield* probeAndroid(async (home) => {
      const sdk = NodePath.join(home, "sdk");
      await executable(NodePath.join(sdk, "platform-tools/adb"), "echo Android Debug Bridge");
      await NodeFSP.mkdir(NodePath.join(sdk, "emulator/emulator"), { recursive: true });
      await NodeFSP.mkdir(NodePath.join(sdk, "cmdline-tools/latest/bin/avdmanager"), {
        recursive: true,
      });
      return { ANDROID_HOME: sdk };
    });
    expect(android).toEqual({
      platform: "android",
      available: false,
      reason: expect.stringContaining("Android Emulator"),
    });
  }),
);

it.effect("uses the SDK the probe accepted for later SSH commands", () =>
  Effect.gen(function* () {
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
  Effect.promise(async () => {
    const value = "quotes ' \" ; $(echo expanded) $HOME\nnext line";
    const result = await exec("sh", ["-c", `printf %s ${quoteRemoteArg(value)}`]);
    expect(result.stdout).toBe(value);
  }),
);

it.effect("rejects a Node release below the pinned agent-device engine floor", () =>
  Effect.sync(() => {
    const probe = NodeChildProcess.spawnSync(process.execPath, [], {
      input:
        `Object.defineProperty(process.versions, "node", { value: "22.11.0" });\n` +
        remoteDeviceScript("owner", "probe"),
      env: { HOME: NodeOS.tmpdir(), PATH: NodePath.dirname(process.execPath) },
      encoding: "utf8",
    });
    expect(probe.status).not.toBe(0);
    expect(probe.stderr).toContain("Node 22.12 or newer");
  }),
);

it.effect("uses official npm for SSH tool installs without changing host configuration", () =>
  Effect.promise(async () => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ssh-registry-"));
    try {
      const sdk = NodePath.join(home, "sdk");
      const calls = NodePath.join(home, "npm-args");
      const config = NodePath.join(home, ".npmrc");
      const original = "registry=https://mirror.example.test/\n";
      await NodeFSP.writeFile(config, original);
      await completeSdk(sdk);
      await executable(NodePath.join(home, "bin/xcrun"), "exit 1");
      await executable(
        NodePath.join(home, "bin/npm"),
        `printf '%s\\n' "$@" > ${quoteRemoteArg(calls)}\nexit 1`,
      );
      const result = NodeChildProcess.spawnSync(process.execPath, [], {
        input: remoteDeviceScript("owner", "start"),
        env: {
          HOME: home,
          PATH: `${NodePath.join(home, "bin")}:/usr/bin:/bin`,
          ANDROID_HOME: sdk,
        },
        encoding: "utf8",
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Installing expo-device-hub");
      expect((await NodeFSP.readFile(calls, "utf8")).split("\n")).toContain(
        "--registry=https://registry.npmjs.org/",
      );
      expect(await NodeFSP.readFile(config, "utf8")).toBe(original);
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  }),
);

it.effect("stops a daemon left for its owner when starting without agent tools", () =>
  Effect.promise(async () => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ssh-start-"));
    try {
      const state = NodePath.join(home, ".t3/device/hosts/owner");
      const daemonFile = NodePath.join(state, "daemon.json");
      const calls = NodePath.join(home, "calls");
      const failMarker = NodePath.join(home, "fail-stop");
      const entry = NodePath.join(home, "agent-device.mjs");
      await NodeFSP.mkdir(NodePath.join(home, "bin"));
      await NodeFSP.mkdir(state, { recursive: true });
      await NodeFSP.writeFile(
        entry,
        `import * as fs from "node:fs";
fs.appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(" ") + "\\n");
if (fs.existsSync(${JSON.stringify(failMarker)})) process.exitCode = 1;`,
      );
      await NodeFSP.writeFile(
        NodePath.join(state, "agent.json"),
        JSON.stringify({ entryPath: entry }),
      );
      await NodeFSP.writeFile(daemonFile, JSON.stringify({ httpPort: 1, token: "claims" }));
      // An empty PATH leaves no platforms, so the script ends right after the daemon check.
      const start = () =>
        NodeChildProcess.spawnSync(process.execPath, [], {
          input: remoteDeviceScript("owner", "start"),
          env: { HOME: home, PATH: NodePath.join(home, "bin") },
          encoding: "utf8",
        });
      await NodeFSP.writeFile(failMarker, "");
      expect(start().stderr).toContain("Could not stop the agent-device daemon");
      expect(await NodeFSP.readFile(daemonFile, "utf8")).toContain("claims");
      await NodeFSP.rm(failMarker);
      expect(start().stderr).toContain("Android SDK was not found");
      await expect(NodeFSP.access(daemonFile)).rejects.toThrow();
      expect(await NodeFSP.readFile(calls, "utf8")).toBe(
        `daemon stop --state-dir ${state}\ndaemon stop --state-dir ${state}\n`,
      );
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  }),
);

it.effect("keeps a daemon record its missing agent CLI cannot stop", () =>
  Effect.promise(async () => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ssh-start-"));
    try {
      const state = NodePath.join(home, ".t3/device/hosts/owner");
      const daemonFile = NodePath.join(state, "daemon.json");
      await NodeFSP.mkdir(NodePath.join(home, "bin"));
      await NodeFSP.mkdir(state, { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(state, "agent.json"),
        JSON.stringify({ entryPath: NodePath.join(home, "missing/agent-device.mjs") }),
      );
      const start = async (pid: number) => {
        await NodeFSP.writeFile(daemonFile, JSON.stringify({ pid, httpPort: 1, token: "claims" }));
        return NodeChildProcess.spawnSync(process.execPath, [], {
          input: remoteDeviceScript("owner", "start"),
          env: { HOME: home, PATH: NodePath.join(home, "bin") },
          encoding: "utf8",
        });
      };
      // This test process stands in for a daemon that is still running.
      expect((await start(process.pid)).stderr).toContain("Could not stop the agent-device daemon");
      expect(await NodeFSP.readFile(daemonFile, "utf8")).toContain("claims");
      const exited = NodeChildProcess.spawnSync(process.execPath, ["-e", ""]).pid;
      expect((await start(exited)).stderr).toContain("Android SDK was not found");
      await expect(NodeFSP.access(daemonFile)).rejects.toThrow();
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  }),
);

it.live("releases a recorded remote session without starting the hub or device tools", () =>
  Effect.promise(async () => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ssh-release-"));
    const requests: unknown[] = [];
    const server = NodeHttp.createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      requests.push(JSON.parse(Buffer.concat(chunks).toString()));
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ result: { ok: true } }));
    });
    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing fixture listener");
      const state = NodePath.join(home, ".t3/device/hosts/owner");
      await NodeFSP.mkdir(state, { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(state, "daemon.json"),
        JSON.stringify({ httpPort: address.port, token: "fixture", pid: process.pid }),
      );
      const script = remoteDeviceScript("owner", { releaseSession: "restored-session" });
      await exec(process.execPath, ["-e", script], {
        env: {
          ...process.env,
          HOME: home,
          PATH: NodePath.dirname(process.execPath),
        },
      });
      expect(requests).toEqual([
        {
          jsonrpc: "2.0",
          id: "restored-session",
          method: "agent_device.command",
          params: { command: "close", session: "restored-session", positionals: [], flags: {} },
        },
      ]);
      expect(await NodeFSP.readdir(state)).toEqual(["daemon.json"]);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  }),
);

it.effect("starts the hub requiring a session token and reports the one it printed", () =>
  Effect.promise(async () => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ssh-hub-"));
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
      // Include Chinese UTF-8 lines and an invalid non-UTF-8 byte right before the token line.
      await NodeFSP.mkdir(state, { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(state, "hub.log"),
        "旧版设备管理中心已停止，正在重新启动以生成新的鉴权会话。\n".repeat(10),
      );
      await NodeFSP.writeFile(
        entry,
        `import * as fs from "node:fs";
import * as http from "node:http";
const args = process.argv.slice(2);
const token = args.includes("--require-token") ? "printed-token" : undefined;
http.createServer((_request, response) => response.end("ok")).listen(Number(args[args.indexOf("--port") + 1]), "127.0.0.1", () => {
fs.writeSync(1, Buffer.from([0xff, 0x20]));
console.log("Local: http://localhost/" + (token ? "?token=" + token : "") + "&after=keep");
console.log("state-dir=" + process.env.EXPO_DEVICE_HUB_STATE_DIR);
});`,
      );

      const started = run("start");
      expect(started.stderr).toBe("");
      expect(JSON.parse(started.stdout).hubToken).toBe("printed-token");
      expect(
        JSON.parse(await NodeFSP.readFile(NodePath.join(state, "hub.json"), "utf8")).token,
      ).toBe("printed-token");
      expect((await NodeFSP.stat(NodePath.join(state, "hub.log"))).mode & 0o077).toBe(0);
      const logBytes = await NodeFSP.readFile(NodePath.join(state, "hub.log"));
      const logLatin1 = logBytes.toString("latin1");
      expect(logLatin1).toContain(
        `\xff Local: http://localhost/?token=${"*".repeat("printed-token".length)}&after=keep\n`,
      );
      expect(logBytes.toString("utf8")).toContain(`state-dir=${state}\n`);
      expect(logLatin1).not.toContain("printed-token");
    } finally {
      run("stop");
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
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
