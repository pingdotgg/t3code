// oxlint-disable t3code/no-global-process-runtime -- The SSH host runs this script without T3 dependencies.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const net = require("node:net");
const { spawn, spawnSync } = require("node:child_process");
const root = path.join(os.homedir(), ".t3", "device");
const state = path.join(root, "hosts", owner);
const run = (command, args, options = {}) =>
  spawnSync(command, args, { encoding: "utf8", timeout: 30000, ...options });
const runBounded = (command, args, timeoutMs) =>
  new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    let child;
    try {
      child = spawn(command, args, {
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      finish({ status: null, stdout, stderr, error });
      return;
    }
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {}
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      finish({ status: null, stdout, stderr, error: { code: "ETIMEDOUT" } });
    }, timeoutMs);
    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", (error) => finish({ status: null, stdout, stderr, error }));
    child.once("close", (status) => finish({ status, stdout, stderr, error: null }));
  });
const read = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};
const write = (file, value) => {
  const tmp = file + "." + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, file);
};
const toolVersions = (name, requiredVersion, entry, record) => {
  const directory = path.join(root, "tools");
  const prefix = name + "@";
  let names = [];
  try {
    names = fs.readdirSync(directory);
  } catch (error) {
    if (error.code !== "ENOENT") return null;
  }
  let unreadable = false;
  const installedVersions = names
    .filter((name) => name.startsWith(prefix))
    .map((name) => name.slice(prefix.length))
    .filter((version) => {
      if (!/^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/.test(version)) return false;
      const dir = path.join(directory, prefix + version);
      try {
        return (
          fs.readFileSync(path.join(dir, ".install-complete"), "utf8").trim() === version &&
          fs.existsSync(path.join(dir, "node_modules", name, entry))
        );
      } catch (error) {
        if (error.code !== "ENOENT") unreadable = true;
        return false;
      }
    })
    .sort();
  if (unreadable) return null;
  let runningVersion = null;
  if (record?.entryPath && record?.pid) {
    const command = run("ps", ["-p", String(record.pid), "-o", "command="]).stdout || "";
    runningVersion =
      installedVersions.find((version) => {
        const install = path.join(directory, prefix + version);
        return (
          record.entryPath === path.join(install, "node_modules", name, entry) &&
          command.includes(install + path.sep)
        );
      }) ?? null;
  }
  return { requiredVersion, installedVersions, runningVersion };
};
const versions = () => {
  const result = {
    hub: toolVersions(
      "expo-device-hub",
      hubVersion,
      "dist/server/cli.mjs",
      read(path.join(state, "hub.json")),
    ),
    agent: toolVersions("agent-device", agentVersion, "bin/agent-device.mjs", {
      ...read(path.join(state, "agent.json")),
      ...read(path.join(state, "daemon.json")),
    }),
  };
  return result.hub && result.agent ? result : undefined;
};
const running = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};
// Callers delete or replace the hub's record next, so a hub still running after stop could never be found again.
// One that ignores or outlasts SIGTERM is killed; one that outlasts SIGKILL fails the stop and keeps its record.
const stopHub = async (hub) => {
  if (!hub || hub.owner !== owner) return;
  const command = run("ps", ["-p", String(hub.pid), "-o", "command="]).stdout || "";
  if (!command.includes(hub.entryPath) || !command.includes(String(hub.port))) return;
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    try {
      process.kill(hub.pid, signal);
    } catch {}
    const deadline = Date.now() + 2000;
    while (running(hub.pid) && Date.now() < deadline) await sleep(50);
    if (!running(hub.pid)) return;
  }
  throw Error("Device hub " + hub.pid + " is still running after SIGKILL.");
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const healthy = async (port, route) => {
  try {
    return (await fetch("http://127.0.0.1:" + port + route, { signal: AbortSignal.timeout(2000) }))
      .ok;
  } catch {
    return false;
  }
};
const port = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const value = server.address().port;
      server.close(() => resolve(value));
    });
  });
async function acquireLock(lock, complete = () => false) {
  const deadline = Date.now() + 600000;
  const token = process.pid + ":" + require("node:crypto").randomUUID();
  const owner = () => {
    try {
      return fs.readlinkSync(lock);
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  };
  while (true) {
    try {
      // Publishing the PID and token is atomic; suspension cannot leave an incomplete owner.
      fs.symlinkSync(token, lock);
      return () => {
        if (owner() === token) fs.unlinkSync(lock);
      };
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (complete()) return null;
      const previous = owner();
      if (previous === null) continue;
      const pid = Number(previous.split(":")[0]);
      if (!Number.isSafeInteger(pid) || pid <= 0)
        throw Error("Invalid device lock at " + lock, { cause: error });
      try {
        process.kill(pid, 0);
      } catch (error) {
        if (error.code === "ESRCH" && owner() === previous) {
          try {
            fs.unlinkSync(lock);
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
          }
          continue;
        }
      }
      if (Date.now() > deadline)
        throw Error(
          "Device operation is locked at " +
            lock +
            ". Check the other installer before removing the lock.",
          { cause: error },
        );
      await sleep(500);
    }
  }
}
async function install(name, version, entry) {
  const dir = path.join(root, "tools", name + "@" + version);
  const file = path.join(dir, "node_modules", name, entry);
  const complete = () =>
    fs.existsSync(file) &&
    fs.existsSync(path.join(dir, ".install-complete")) &&
    fs.readFileSync(path.join(dir, ".install-complete"), "utf8").trim() === version;
  if (complete()) return file;
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const lock = dir + ".lock";
  const release = await acquireLock(lock, complete);
  if (!release) return file;
  let staging;
  try {
    if (complete()) return file;
    staging = fs.mkdtempSync(path.join(path.dirname(dir), ".install-"));
    const result = run(
      "npm",
      ["install", "--prefix", staging, "--no-fund", "--no-audit", name + "@" + version],
      { timeout: 600000, maxBuffer: 8 * 1024 * 1024 },
    );
    if (result.status !== 0)
      throw Error(
        "Installing " + name + ": " + (result.error?.message || result.stderr?.slice(-2000)),
      );
    if (!fs.existsSync(path.join(staging, "node_modules", name, entry)))
      throw Error("Missing installed entry for " + name);
    fs.writeFileSync(path.join(staging, ".install-complete"), version);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(staging, dir);
    return file;
  } finally {
    if (staging) fs.rmSync(staging, { recursive: true, force: true });
    release();
  }
}
(async () => {
  let ios = false;
  let iosReason = "iOS needs macOS with Xcode and working xcrun simctl.";
  if (process.platform === "darwin" && mode !== "stop" && mode !== "stop-agent") {
    const firstLaunch = await runBounded("xcodebuild", ["-checkFirstLaunchStatus"], 5000);
    if (firstLaunch.error && firstLaunch.error.code === "ENOENT") {
      iosReason = "iOS needs macOS with Xcode installed and selected.";
    } else if (firstLaunch.error && firstLaunch.error.code === "ETIMEDOUT") {
      iosReason =
        "Checking Xcode setup (`xcodebuild -checkFirstLaunchStatus`) timed out. Open Xcode or run `sudo xcodebuild -runFirstLaunch`, then retry.";
    } else if (firstLaunch.status !== 0) {
      const output = ((firstLaunch.stdout || "") + "\n" + (firstLaunch.stderr || "")).toLowerCase();
      iosReason =
        output.includes("requires xcode") || output.includes("command line tools")
          ? "iOS needs macOS with Xcode installed and selected."
          : "Xcode setup is unfinished. Run `sudo xcodebuild -runFirstLaunch` (or open Xcode) to complete it, then retry.";
    } else if ((await runBounded("xcrun", ["simctl", "help"], 5000)).status === 0) {
      ios = true;
    }
  }
  // The SSH shell setup chose ANDROID_HOME, so later commands use the SDK accepted here.
  const sdk = process.env.ANDROID_HOME;
  const executable = (relative) => {
    try {
      const file = path.join(sdk, relative);
      fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  };
  const androidReason = !sdk
    ? "Android SDK was not found. Install it with Android Studio or set ANDROID_HOME on the SSH host."
    : !executable("platform-tools/adb")
      ? "Android SDK Platform-Tools are missing from " +
        sdk +
        ". Install them in Android Studio SDK Manager."
      : !executable("emulator/emulator")
        ? "Android Emulator is missing from " + sdk + ". Install it in Android Studio SDK Manager."
        : !executable("cmdline-tools/latest/bin/avdmanager")
          ? "Android SDK Command-line Tools (latest) are missing from " +
            sdk +
            ". Install them in Android Studio SDK Manager."
          : run(path.join(sdk, "platform-tools", "adb"), ["version"]).status !== 0
            ? "adb in " + sdk + " failed to run. Reinstall Android SDK Platform-Tools."
            : null;
  const android = androidReason === null;
  const platforms = [
    {
      platform: "ios",
      available: ios,
      ...(!ios ? { reason: iosReason } : {}),
    },
    { platform: "android", available: android, ...(!android ? { reason: androidReason } : {}) },
  ];
  if (mode === "probe") {
    const [nodeMajor, nodeMinor] = process.versions.node.split(".").map(Number);
    if (nodeMajor < 22 || (nodeMajor === 22 && nodeMinor < 12))
      throw Error("Node 22.12 or newer is required on the device host.");
    if (run("npm", ["--version"]).status !== 0)
      throw Error("npm is missing from the non-interactive SSH PATH.");
    console.log(JSON.stringify({ nodePath: process.execPath, platforms, tools: versions() }));
    return;
  }
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  // Serialize starts and stops for this environment/host owner, including agent startup.
  const hostLock = path.join(state, "runtime.lock");
  const releaseHost = await acquireLock(hostLock);
  try {
    const hubFile = path.join(state, "hub.json");
    const daemonFile = path.join(state, "daemon.json");
    const agentFile = path.join(state, "agent.json");
    const stopAgent = () => {
      const entry =
        read(agentFile)?.entryPath ||
        path.join(
          root,
          "tools",
          "agent-device@" + agentVersion,
          "node_modules",
          "agent-device",
          "bin",
          "agent-device.mjs",
        );
      if (fs.existsSync(entry))
        return run(process.execPath, [entry, "daemon", "stop", "--state-dir", state]).status === 0;
      // A running daemon outlives its deleted CLI, so without one only a recorded pid that is gone counts as stopped.
      const pid = read(daemonFile)?.pid;
      return Number.isSafeInteger(pid) && pid > 0 && !maintenanceAlive(pid);
    };
    if (mode === "stop" || mode === "stop-agent") {
      const hub = read(hubFile);
      try {
        if (mode === "stop" && hub && hub.owner === owner) {
          await stopHub(hub);
          fs.rmSync(hubFile, { force: true });
        }
      } finally {
        stopAgent();
      }
      return;
    }
    // A start without agent tools means the server holds no claims, so a daemon still here is
    // orphaned. Agent access was turned off while the tunnel was down, or a server crashed.
    // Close skips the release when start returns no endpoint, so the claims must end here.
    if (mode === "start" && read(daemonFile)) {
      if (!stopAgent()) throw Error("Could not stop the agent-device daemon in " + state);
      fs.rmSync(daemonFile, { force: true });
    }
    if (!ios && !android) throw Error(platforms.map((p) => p.reason).join(" "));
    fs.mkdirSync(state, { recursive: true, mode: 0o700 });
    const hubEntry = await install("expo-device-hub", hubVersion, "dist/server/cli.mjs");
    // Only a Mac with ready Xcode can list Apple simulators. Recording the filter replaces hubs started without it.
    const hubPlatform = process.platform === "darwin" && ios ? undefined : "android";
    const cameraArgs = android
      ? ["front", "back"].flatMap((facing) => {
          const emulator = process.env.ANDROID_HOME
            ? path.join(process.env.ANDROID_HOME, "emulator", "emulator")
            : "emulator";
          const help = run(emulator, ["-help-camera-" + facing], { timeout: 5000 });
          const text = (help.stdout || "") + "\n" + (help.stderr || "");
          // The hub's imagefile camera mode is not supported by every installed SDK emulator.
          return help.status === 0 && /\bemulated\b/.test(text) && !/\bimagefile\b/.test(text)
            ? ["-camera-" + facing, "emulated"]
            : [];
        })
      : [];
    const emulatorExtraArgs = [
      cameraArgs.join(" "),
      process.env.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS,
    ]
      .filter(Boolean)
      .join(" ");
    let hub = read(hubFile);
    // A hub recorded without a token predates --require-token and is replaced.
    if (
      !hub ||
      hub.owner !== owner ||
      !hub.token ||
      hub.entryPath !== hubEntry ||
      hub.platform !== hubPlatform ||
      hub.emulatorExtraArgs !== emulatorExtraArgs ||
      !(await healthy(hub.port, "/readyz"))
    ) {
      await stopHub(hub);
      for (let attempt = 0; attempt < 5; attempt++) {
        const hubPort = await port();
        // The hub prints the session token it generates, so its log is private and read from here on.
        // It also records the token in its state folder, kept in this host's private folder.
        const logFile = path.join(state, "hub.log");
        const log = fs.openSync(logFile, "a", 0o600);
        fs.fchmodSync(log, 0o600);
        const logStart = fs.fstatSync(log).size;
        // logStart is a byte offset, so cut the log before decoding any multibyte text in it.
        const announcedToken = () =>
          /\btoken=([\w.~-]+)/.exec(
            fs.readFileSync(logFile).subarray(logStart).toString("utf8"),
          )?.[1];
        const child = spawn(
          process.execPath,
          [
            hubEntry,
            "--port",
            String(hubPort),
            "--host",
            "127.0.0.1",
            "--require-token",
            "--hide-sidebar",
            "--hide-boot-device",
            ...(hubPlatform ? ["--platform", hubPlatform] : []),
          ],
          {
            cwd: state,
            detached: true,
            stdio: ["ignore", log, log],
            env: {
              ...process.env,
              EXPO_DEVICE_HUB_STATE_DIR: state,
              EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS: emulatorExtraArgs,
              FORCE_COLOR: "0",
              NO_COLOR: "1",
            },
          },
        );
        try {
          await new Promise((resolve, reject) => {
            child.once("spawn", resolve);
            child.once("error", reject);
          });
        } finally {
          fs.closeSync(log);
        }
        child.unref();
        hub = {
          owner,
          pid: child.pid,
          port: hubPort,
          entryPath: hubEntry,
          platform: hubPlatform,
          emulatorExtraArgs,
        };
        write(hubFile, hub);
        const deadline = Date.now() + 30000;
        let listening = false;
        while (child.exitCode === null && child.signalCode === null) {
          if ((await healthy(hub.port, "/readyz")) && (hub.token = announcedToken())) {
            write(hubFile, hub);
            listening = true;
            break;
          }
          if (Date.now() > deadline) {
            await stopHub(hub);
            throw Error("Device hub did not become ready. See " + path.join(state, "hub.log"));
          }
          await sleep(200);
        }
        if (listening) break;
        // Port reservation and binding happen in different processes. Retry an early exit with a fresh port.
        fs.rmSync(hubFile, { force: true });
        if (attempt === 4)
          throw Error(
            "Device hub exited before becoming ready. See " + path.join(state, "hub.log"),
          );
      }
    }
    let agentResult = {};
    if (mode === "agent-start") {
      const agentEntry = await install("agent-device", agentVersion, "bin/agent-device.mjs");
      const previousAgent = read(agentFile)?.entryPath;
      let daemon = read(daemonFile);
      if (
        daemon &&
        (previousAgent !== agentEntry || !(await healthy(daemon.httpPort, "/health")))
      ) {
        const stopped = run(process.execPath, [
          previousAgent || agentEntry,
          "daemon",
          "stop",
          "--state-dir",
          state,
        ]);
        if (stopped.status !== 0) throw Error("Could not stop the previous agent-device version.");
        fs.rmSync(daemonFile, { force: true });
        daemon = null;
      }
      if (!daemon) {
        fs.rmSync(daemonFile, { force: true });
        const env = {
          ...process.env,
          AGENT_DEVICE_STATE_DIR: state,
          AGENT_DEVICE_DAEMON_SERVER_MODE: "http",
          AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: "0",
          AGENT_DEVICE_NO_UPDATE_NOTIFIER: "1",
        };
        delete env.AGENT_DEVICE_DAEMON_BASE_URL;
        delete env.AGENT_DEVICE_DAEMON_AUTH_TOKEN;
        delete env.AGENT_DEVICE_CONFIG;
        run(
          process.execPath,
          [agentEntry, "devices", ...(ios ? [] : ["--platform", "android"]), "--json"],
          { env },
        );
        daemon = read(daemonFile);
      }
      if (!daemon || !(await healthy(daemon.httpPort, "/health")))
        throw Error("agent-device daemon did not become ready in " + state);
      write(agentFile, { entryPath: agentEntry });
      agentResult = { daemonPort: daemon.httpPort, token: daemon.token, entryPath: agentEntry };
    }
    const vendor = path.resolve(path.dirname(hubEntry), "../../vendor/serve-sim/dist");
    const optional = (file) => (fs.existsSync(file) ? file : null);
    await pruneTools(
      path.join(root, "tools"),
      [
        ["expo-device-hub", hubVersion],
        ...(mode === "agent-start" ? [["agent-device", agentVersion]] : []),
      ],
      true,
    ).catch(() => {});
    console.log(
      JSON.stringify({
        nodePath: process.execPath,
        platforms,
        tools: versions(),
        hubPort: hub.port,
        hubToken: hub.token,
        ...agentResult,
        helpers: {
          serveSimAxSettings: optional(path.join(vendor, "simax/serve-sim-ax-settings")),
          serveSimCli: optional(path.join(vendor, "serve-sim.js")),
        },
      }),
    );
  } finally {
    releaseHost();
  }
})().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
