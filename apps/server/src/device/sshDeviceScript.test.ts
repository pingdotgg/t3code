// oxlint-disable effecttsgo/node-builtin-import -- verifies generated remote scripts using real shell and Node processes.
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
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

it.effect.each([
  {
    name: "prepends -gpu host before user overrides on macOS Android hosts",
    platform: "darwin" as const,
    extra: "-gpu swiftshader_indirect",
    expected: "-gpu host -gpu swiftshader_indirect",
  },
  {
    name: "does not force -gpu host on Linux Android hosts",
    platform: "linux" as const,
    extra: "-gpu swiftshader_indirect",
    expected: "-gpu swiftshader_indirect",
  },
])("$name", ({ platform, extra, expected }) =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ssh-gpu-"));
      const hubFile = NodePath.join(home, ".t3/device/hosts/owner/hub.json");
      try {
        const sdk = NodePath.join(home, "sdk");
        await completeSdk(sdk);
        const capture = NodePath.join(home, "hub-extra-args.txt");
        const hubDir = NodePath.join(
          home,
          `.t3/device/tools/expo-device-hub@${DEVICE_HUB_VERSION}`,
        );
        const hubEntry = NodePath.join(hubDir, "node_modules/expo-device-hub/dist/server/cli.mjs");
        await NodeFSP.mkdir(NodePath.dirname(hubEntry), { recursive: true });
        await NodeFSP.writeFile(NodePath.join(hubDir, ".install-complete"), DEVICE_HUB_VERSION);
        await NodeFSP.writeFile(
          hubEntry,
          `import * as fs from "node:fs";
import * as http from "node:http";
fs.writeFileSync(${JSON.stringify(capture)}, process.env.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS ?? "");
const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
const server = http.createServer((_req, res) => {
  res.setHeader("connection", "close");
  res.end("ok");
});
server.listen(port, "127.0.0.1", () => {
  console.log("  Local:   http://localhost/?token=printed-token");
});
process.on("SIGTERM", () => process.exit(0));
`,
        );
        const result = NodeChildProcess.spawnSync(process.execPath, [], {
          input:
            `Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });\n` +
            remoteDeviceScript("owner", "start"),
          env: {
            HOME: home,
            ANDROID_HOME: sdk,
            EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS: extra,
            PATH: `${NodePath.dirname(process.execPath)}:/usr/bin:/bin`,
          },
          encoding: "utf8",
        });
        expect(result.stderr).toBe("");
        expect(result.status).toBe(0);
        expect(await NodeFSP.readFile(capture, "utf8")).toBe(expected);
        const hub = JSON.parse(await NodeFSP.readFile(hubFile, "utf8")) as {
          emulatorExtraArgs?: string;
        };
        expect(hub.emulatorExtraArgs).toBe(expected);
      } finally {
        try {
          const hub = JSON.parse(await NodeFSP.readFile(hubFile, "utf8")) as { pid?: number };
          if (hub.pid) process.kill(hub.pid, "SIGTERM");
        } catch {}
        await NodeFSP.rm(home, { recursive: true, force: true });
      }
    });
  }),
);
