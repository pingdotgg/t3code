// oxlint-disable effecttsgo/node-builtin-import -- verifies generated remote scripts using real shell and Node processes.
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { SshCommandError } from "@t3tools/ssh/errors";
import { DeviceHostError } from "./DeviceHost.ts";
import { agentStartFailureDetail } from "./SshDeviceHost.ts";
import { AGENT_DEVICE_VERSION, DEVICE_HUB_VERSION } from "./DeviceToolchain.ts";
import {
  agentStartFailure,
  quoteRemoteArg,
  remoteDeviceEnvironment,
  remoteDeviceScript,
} from "./sshDeviceScript.ts";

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

it.effect("starts the hub requiring a session token and reports the one it printed", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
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
        await NodeFSP.writeFile(
          entry,
          `import * as http from "node:http";
const args = process.argv.slice(2);
const token = args.includes("--require-token") ? "printed-token" : undefined;
http.createServer((_request, response) => response.end("ok")).listen(Number(args[args.indexOf("--port") + 1]), "127.0.0.1", () => {
  console.log("  Local:   http://localhost/" + (token ? "?token=" + token : ""));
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
        expect(await NodeFSP.readFile(NodePath.join(state, "hub.log"), "utf8")).toContain(
          `state-dir=${state}\n`,
        );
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

it.effect("agent tools start below T3 folders that group or others could write", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ssh-agent-"));
      const run = (mode: "start" | "agent-start" | "stop") =>
        NodeChildProcess.spawnSync(process.execPath, [], {
          input: remoteDeviceScript("owner", mode),
          env: {
            HOME: home,
            PATH: `${NodePath.join(home, "bin")}:/usr/bin:/bin`,
            ANDROID_HOME: NodePath.join(home, "sdk"),
          },
          encoding: "utf8",
        });
      const mode = async (directory: string) => (await NodeFSP.stat(directory)).mode & 0o777;
      try {
        const t3 = NodePath.join(home, ".t3");
        const device = NodePath.join(t3, "device");
        const state = NodePath.join(device, "hosts/owner");
        // The device folder lives elsewhere, as when device data is moved to shared storage.
        const hosts = NodePath.join(device, "hosts");
        await NodeFSP.mkdir(NodePath.join(home, "elsewhere"));
        await NodeFSP.chmod(NodePath.join(home, "elsewhere"), 0o755);
        await NodeFSP.mkdir(t3);
        await NodeFSP.symlink(NodePath.join(home, "elsewhere"), device);
        const tool = async (name: string, version: string, entry: string, source: string) => {
          const install = NodePath.join(device, "tools", `${name}@${version}`);
          const file = NodePath.join(install, "node_modules", name, entry);
          await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true });
          await NodeFSP.writeFile(NodePath.join(install, ".install-complete"), version);
          await NodeFSP.writeFile(file, source);
        };
        await completeSdk(NodePath.join(home, "sdk"));
        await tool(
          "expo-device-hub",
          DEVICE_HUB_VERSION,
          "dist/server/cli.mjs",
          `import * as http from "node:http";
const args = process.argv.slice(2);
http.createServer((_request, response) => response.end("ok")).listen(Number(args[args.indexOf("--port") + 1]), "127.0.0.1", () => {
  console.log("  Local:   http://localhost/?token=printed-token");
});`,
        );
        // Stands in for agent-device: before starting or stopping its daemon it refuses a state
        // directory below one that group or others can write, following links as the real one does.
        await tool(
          "agent-device",
          AGENT_DEVICE_VERSION,
          "bin/agent-device.mjs",
          `import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
const args = process.argv.slice(2);
const stateDir = args.includes("--state-dir") ? args[args.indexOf("--state-dir") + 1] : process.env.AGENT_DEVICE_STATE_DIR;
const record = path.join(stateDir, "daemon.json");
if (args[0] === "serve") {
  const server = http.createServer((_request, response) => response.end("ok"));
  server.listen(0, "127.0.0.1", () => {
    fs.writeFileSync(record, JSON.stringify({ pid: process.pid, httpPort: server.address().port, token: "daemon-token" }));
    console.log("ready");
  });
} else {
  for (let ancestor = path.dirname(stateDir); ancestor !== path.dirname(process.env.HOME); ancestor = path.dirname(ancestor)) {
    const mode = fs.statSync(ancestor).mode;
    if ((mode & 0o022) === 0 || (mode & 0o1000) !== 0) continue;
    const message = "secret output";
    console.log(JSON.stringify({ success: false, error: { code: "COMMAND_FAILED", message, details: { reason: "daemon_state_root_unsafe", problem: "group-or-other-writable-ancestor", component: ancestor } } }));
    process.exit(1);
  }
  if (fs.statSync(path.join(stateDir, "daemon.lock"), { throwIfNoEntry: false })?.isFile()) {
    console.log(JSON.stringify({ success: false, error: { code: "COMMAND_FAILED", message: "secret output", details: { reason: "daemon_registration_unproven", inspection: { state: "unproven", reason: "non-directory" } } } }));
    process.exit(1);
  }
  if (args[0] === "daemon") {
    process.kill(JSON.parse(fs.readFileSync(record, "utf8")).pid, "SIGKILL");
  } else {
    const daemon = childProcess.spawn(process.execPath, [process.argv[1], "serve", "--state-dir", stateDir], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    daemon.stdout.once("data", () => {
      daemon.stdout.destroy();
      daemon.unref();
      console.log(JSON.stringify({ success: true, data: { devices: [] } }));
    });
  }
}`,
        );
        await NodeFSP.mkdir(state, { recursive: true, mode: 0o700 });
        await NodeFSP.chmod(t3, 0o775);
        await NodeFSP.chmod(hosts, 0o775);

        // Nothing reached through a link is T3's to change, so the user is told what agent-device refused.
        const refused = run("agent-start");
        expect(refused.status).toBe(1);
        expect(await mode(hosts)).toBe(0o775);
        const failure = {
          reason: "state_directory_unsafe",
          stateDir: state,
          exitCode: 1,
          problem: "group-or-other-writable-ancestor",
          component: hosts,
        };
        // Lines the bootstrap did not write, such as a login banner, are passed over.
        const banner = `t3-agent-start-failed ${JSON.stringify({ ...failure, component: "x".repeat(2000) })}`;
        expect(agentStartFailure(`${banner}\n${refused.stderr}`)).toEqual(failure);
        const shown = (stderr: string) =>
          agentStartFailureDetail(
            new DeviceHostError({
              hostId: "host",
              step: "agent-start",
              cause: new SshCommandError({ message: "", command: [], exitCode: 1, stderr }),
            }),
          );
        expect(shown(refused.stderr)).toBe(
          `Agent tools could not start on this host. ${failure.component} is writable by group or others, and agent-device refuses a state directory in ${state} because of it.`,
        );
        expect(agentStartFailure(`${banner}\nnpm error code E401\n`)).toBeUndefined();

        // A lock left by an older CLI is named, not reported as a bare exit.
        await NodeFSP.chmod(hosts, 0o755);
        await NodeFSP.writeFile(NodePath.join(state, "daemon.lock"), "");
        expect(shown(run("agent-start").stderr)).toBe(
          `Agent tools failed to start (exit code 1). Daemon registration ownership could not be verified: daemon.lock is not a directory. Inspect daemon.lock and daemon diagnostics in ${state}. Stop older clients and daemons with their original CLI before manually repairing retained state.`,
        );
        await NodeFSP.rm(NodePath.join(state, "daemon.lock"));

        const started = run("agent-start");
        expect(started.stderr).toBe("");
        expect(JSON.parse(started.stdout).daemonPort).toBeGreaterThan(0);
        expect([await mode(t3), await mode(device), await mode(hosts)]).toEqual([
          0o755, 0o755, 0o755,
        ]);

        // Agent tools turned off: the leftover daemon is stopped, which agent-device checks as well.
        await NodeFSP.chmod(t3, 0o775);
        expect(run("start").stderr).toBe("");
        expect(await mode(t3)).toBe(0o755);
        await expect(NodeFSP.access(NodePath.join(state, "daemon.json"))).rejects.toThrow();
      } finally {
        run("stop");
        await NodeFSP.rm(home, { recursive: true, force: true });
      }
    });
  }),
);
