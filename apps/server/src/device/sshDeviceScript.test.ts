// oxlint-disable effecttsgo/node-builtin-import -- verifies generated remote scripts using real shell and Node processes.
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { AGENT_DEVICE_VERSION, DEVICE_HUB_VERSION } from "./DeviceToolchain.ts";
import {
  quoteRemoteArg,
  remoteDeviceEnvironment,
  remoteDeviceScript,
  sshStartFailureMessage,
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
        // A dotfiles-managed ~/.t3 symlink must not stop the hub.
        await NodeFSP.mkdir(NodePath.join(home, "dotfiles-t3"));
        await NodeFSP.symlink(NodePath.join(home, "dotfiles-t3"), NodePath.join(home, ".t3"));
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
        await NodeFSP.chmod(NodePath.join(home, ".t3/device"), 0o775);
        await NodeFSP.chmod(NodePath.join(home, ".t3/device/tools"), 0o775);
        await NodeFSP.writeFile(
          NodePath.join(state, "hub.log"),
          "“Get Display Info” is not supported\n".repeat(20),
          { mode: 0o600 },
        );

        const started = run("start");
        expect(started.stderr).toBe("");
        expect(JSON.parse(started.stdout).hubToken).toBe("printed-token");
        expect((await NodeFSP.stat(NodePath.join(home, ".t3/device"))).mode & 0o777).toBe(0o700);
        expect((await NodeFSP.stat(NodePath.join(home, ".t3/device/tools"))).mode & 0o777).toBe(
          0o700,
        );
        expect(
          JSON.parse(await NodeFSP.readFile(NodePath.join(state, "hub.json"), "utf8")).token,
        ).toBe("printed-token");
        expect((await NodeFSP.stat(NodePath.join(state, "hub.log"))).mode & 0o077).toBe(0);
        expect(await NodeFSP.readFile(NodePath.join(state, "hub.log"), "utf8")).toContain(
          `state-dir=${state}\n`,
        );

        // Hub-only start still refuses a symlinked tool entry instead of executing it.
        run("stop");
        const planted = NodePath.join(home, "planted-hub.mjs");
        await NodeFSP.rename(entry, planted);
        await NodeFSP.symlink(planted, entry);
        const refusedEntry = run("start");
        expect(refusedEntry.status).toBe(1);
        expect(sshStartFailureMessage(refusedEntry.stderr)).toBe(
          `Cannot prepare the device state directory: ${entry} is a symbolic link.`,
        );

        // An installer echoing an earlier diagnostic cannot set the host's failure message.
        await NodeFSP.unlink(entry);
        await executable(
          NodePath.join(home, "bin/npm"),
          `echo "install failed" >&2; printf %s ${quoteRemoteArg(refusedEntry.stderr)} >&2; exit 1`,
        );
        const failedInstall = run("start");
        expect(failedInstall.status).toBe(1);
        expect(failedInstall.stderr).toContain("Installing expo-device-hub failed (exit status 1)");
        expect(sshStartFailureMessage(failedInstall.stderr)).toBeUndefined();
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

it.effect(
  "repairs state directory permissions before agent-start and surfaces daemon startup errors",
  () =>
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
        const t3Dir = NodePath.join(home, ".t3");
        const deviceDir = NodePath.join(t3Dir, "device");
        const hostsDir = NodePath.join(deviceDir, "hosts");
        const state = NodePath.join(hostsDir, "owner");
        let daemonPid: number | undefined;
        try {
          const hubInstall = NodePath.join(
            deviceDir,
            "tools",
            `expo-device-hub@${DEVICE_HUB_VERSION}`,
          );
          const hubEntry = NodePath.join(
            hubInstall,
            "node_modules/expo-device-hub/dist/server/cli.mjs",
          );
          const agentInstall = NodePath.join(
            deviceDir,
            "tools",
            `agent-device@${AGENT_DEVICE_VERSION}`,
          );
          const agentEntry = NodePath.join(
            agentInstall,
            "node_modules/agent-device/bin/agent-device.mjs",
          );
          await completeSdk(NodePath.join(home, "sdk"));
          await NodeFSP.mkdir(NodePath.dirname(hubEntry), { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(hubInstall, ".install-complete"),
            DEVICE_HUB_VERSION,
          );
          await NodeFSP.writeFile(
            hubEntry,
            `import * as http from "node:http";
const args = process.argv.slice(2);
http.createServer((_request, response) => response.end("ok")).listen(Number(args[args.indexOf("--port") + 1]), "127.0.0.1", () => {
  console.log("  Local:   http://localhost/?token=printed-token");
});`,
          );
          await NodeFSP.mkdir(NodePath.dirname(agentEntry), { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(agentInstall, ".install-complete"),
            AGENT_DEVICE_VERSION,
          );
          // Stands in for agent-device@0.22.0: on start and stop, refuses any group/other-writable ancestor
          // (following links) or a non-0700 state dir.
          await NodeFSP.writeFile(
            agentEntry,
            `import * as cp from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
const args = process.argv.slice(2);
const admit = (stateDir) => {
  let ancestor = path.dirname(stateDir);
  while (ancestor !== path.dirname(ancestor)) {
    const mode = fs.statSync(ancestor).mode;
    if ((mode & 0o1000) === 0 && (mode & 0o022) !== 0) {
      console.log(JSON.stringify({ success: false, error: { code: "COMMAND_FAILED", message: "Refusing to use the daemon state directory " + stateDir + ": " + ancestor + " is writable by group or others, so another account can steer the path. Bearer secret123" } }));
      process.exit(1);
    }
    ancestor = path.dirname(ancestor);
  }
  if ((fs.statSync(stateDir).mode & 0o777) !== 0o700) {
    console.log(JSON.stringify({ success: false, error: { code: "COMMAND_FAILED", message: "Refusing to use the daemon state directory " + stateDir + ": not private" } }));
    process.exit(1);
  }
};
if (args[0] === "daemon" && args[1] === "stop") {
  const dir = args[args.indexOf("--state-dir") + 1];
  admit(dir);
  try { process.kill(JSON.parse(fs.readFileSync(path.join(dir, "daemon.json"), "utf8")).pid, "SIGTERM"); } catch {}
  process.exit(0);
}
if (args[0] === "--serve-daemon") {
  const dir = args[1];
  const server = http.createServer((_req, res) => res.end("ok"));
  server.listen(0, "127.0.0.1", () => {
    fs.writeFileSync(path.join(dir, "daemon.json"), JSON.stringify({ pid: process.pid, httpPort: server.address().port, token: "daemon-tok" }), { mode: 0o600 });
    fs.writeSync(3, "ready\\n");
    fs.closeSync(3);
  });
} else {
  const stateDir = process.env.AGENT_DEVICE_STATE_DIR;
  admit(stateDir);
  const child = cp.spawn(process.execPath, [process.argv[1], "--serve-daemon", stateDir], { detached: true, stdio: ["ignore", "ignore", "ignore", "pipe"] });
  child.stdio[3].once("data", () => {
    child.stdio[3].destroy();
    child.unref();
    console.log(JSON.stringify({ success: true, data: { devices: [] } }));
  });
}`,
          );

          // Unrepairable ancestor above ~/.t3: never chmods HOME, and shows only the structured failure, not the daemon's output.
          await NodeFSP.mkdir(state, { recursive: true });
          await NodeFSP.chmod(home, 0o775);
          await NodeFSP.chmod(t3Dir, 0o775);
          await NodeFSP.chmod(deviceDir, 0o775);
          await NodeFSP.chmod(hostsDir, 0o775);
          await NodeFSP.chmod(state, 0o755);

          const refused = run("agent-start");
          expect(refused.status).toBe(1);
          expect((await NodeFSP.lstat(home)).mode & 0o777).toBe(0o775);
          expect((await NodeFSP.lstat(t3Dir)).mode & 0o777).toBe(0o755);
          expect(refused.stderr).not.toContain("secret123");
          expect(sshStartFailureMessage(`ssh warning\n${refused.stderr}`)).toBe(
            `The agent-device daemon did not become ready in ${state} (exit status 1).`,
          );
          expect(sshStartFailureMessage("Config rejected: access_token=EXAMPLE\n")).toBeUndefined();

          // Once HOME is safe, a group-writable ~/.t3 is repaired (go-w only) and the daemon starts.
          await NodeFSP.chmod(home, 0o755);
          await NodeFSP.chmod(t3Dir, 0o775);
          await NodeFSP.chmod(state, 0o755);

          const started = run("agent-start");
          expect(started.status).toBe(0);
          expect(started.stderr).toBe("");
          expect((await NodeFSP.lstat(t3Dir)).mode & 0o777).toBe(0o755);
          expect((await NodeFSP.lstat(deviceDir)).mode & 0o777).toBe(0o700);
          expect((await NodeFSP.lstat(hostsDir)).mode & 0o777).toBe(0o700);
          expect((await NodeFSP.lstat(state)).mode & 0o777).toBe(0o700);
          const payload = JSON.parse(started.stdout);
          expect(payload.daemonPort).toBeGreaterThan(0);
          daemonPid = JSON.parse(
            await NodeFSP.readFile(NodePath.join(state, "daemon.json"), "utf8"),
          ).pid;

          // An owned traverse-only ~/.t3 (0300 or 0311) needs no repair and must not require directory read access.
          for (const traverseMode of [0o300, 0o311]) {
            run("stop");
            daemonPid = undefined;
            await NodeFSP.chmod(t3Dir, traverseMode);
            const traversed = run("agent-start");
            expect(traversed.status).toBe(0);
            expect(traversed.stderr).toBe("");
            expect((await NodeFSP.lstat(t3Dir)).mode & 0o777).toBe(traverseMode);
            daemonPid = JSON.parse(
              await NodeFSP.readFile(NodePath.join(state, "daemon.json"), "utf8"),
            ).pid;
            await NodeFSP.chmod(t3Dir, 0o755);
          }

          // A hub-only start after a crash stops the leftover daemon, repairing ~/.t3 first so agent-device admits the stop.
          await NodeFSP.chmod(t3Dir, 0o775);
          await NodeFSP.chmod(state, 0o600);
          const restarted = run("start");
          expect(restarted.status).toBe(0);
          expect(restarted.stderr).toBe("");
          expect((await NodeFSP.lstat(state)).mode & 0o777).toBe(0o700);
          expect((await NodeFSP.lstat(t3Dir)).mode & 0o777).toBe(0o755);
          await expect(NodeFSP.access(NodePath.join(state, "daemon.json"))).rejects.toThrow();
          daemonPid = undefined;

          // A symlinked ~/.t3 is never chmodded through the link: unsafe targets are refused, safe ones used.
          const linkedT3 = NodePath.join(home, "dotfiles-t3");
          await NodeFSP.rename(t3Dir, linkedT3);
          await NodeFSP.symlink(linkedT3, t3Dir);
          await NodeFSP.chmod(linkedT3, 0o775);
          const unsafeLink = run("agent-start");
          expect(unsafeLink.status).toBe(1);
          expect(sshStartFailureMessage(unsafeLink.stderr)).toBe(
            `Cannot prepare the device state directory: ${t3Dir} is a symbolic link.`,
          );
          expect((await NodeFSP.stat(linkedT3)).mode & 0o777).toBe(0o775);

          await NodeFSP.chmod(linkedT3, 0o700);
          const safeLink = run("agent-start");
          expect(safeLink.stderr).toBe("");
          expect(JSON.parse(safeLink.stdout).daemonPort).toBeGreaterThan(0);
          daemonPid = JSON.parse(
            await NodeFSP.readFile(NodePath.join(state, "daemon.json"), "utf8"),
          ).pid;
        } finally {
          if (daemonPid !== undefined) {
            try {
              process.kill(daemonPid, "SIGKILL");
            } catch {}
          }
          await NodeFSP.chmod(t3Dir, 0o700).catch(() => {});
          await NodeFSP.chmod(state, 0o700).catch(() => {});
          run("stop");
          await NodeFSP.rm(home, { recursive: true, force: true });
        }
      });
    }),
);
