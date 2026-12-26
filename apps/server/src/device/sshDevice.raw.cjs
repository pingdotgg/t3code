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
const runNpm = (args, options) => {
  if (process.platform !== "win32") return run("npm", args, options);
  const env = { ...process.env, ...options?.env };
  const pathKeys = Object.keys(env).filter((key) => key.toLowerCase() === "path");
  const inheritedPath = pathKeys
    .map((key) => env[key])
    .filter(Boolean)
    .join(path.delimiter);
  for (const key of pathKeys) delete env[key];
  const directories = [path.dirname(process.execPath), ...inheritedPath.split(path.delimiter)];
  const failures = [];
  let npmLaunchFailed = false;
  // The SSH probe has 45 seconds. One broken CLI can run under both its sibling Node and ours.
  const deadline = performance.now() + 30000;
  const checkVersion = (node, args, options) => {
    const timeout = Math.min(10000, Math.ceil(deadline - performance.now()));
    if (timeout <= 0) throw Error("npm probe failed.\nSearch timed out. " + failures.join("; "));
    return run(node, args, { ...options, timeout });
  };
  const searchPaths = new Set(directories.filter(Boolean).map((dir) => dir.replace(/^"|"$/g, "")));
  for (const directory of searchPaths) {
    const npmRoot = path.join(directory, "node_modules", "npm");
    const entry = path.join(npmRoot, "bin", "npm-cli.js");
    if (!fs.existsSync(entry)) continue;
    let npm, semver;
    try {
      npm = JSON.parse(fs.readFileSync(path.join(npmRoot, "package.json"), "utf8"));
      if (typeof npm?.engines?.node !== "string") throw Error("package.json has no engines.node");
      semver = require(path.join(npmRoot, "node_modules", "semver"));
    } catch (error) {
      failures.push("npm at " + entry + ": " + error.message);
      continue;
    }
    const sibling = path.join(directory, "node.exe");
    const nodes = [...new Set([...(fs.existsSync(sibling) ? [sibling] : []), process.execPath])];
    for (const node of nodes) {
      const version =
        node === process.execPath ? null : checkVersion(node, ["-p", "process.versions.node"]);
      if (version && (version.error || version.status !== 0)) {
        failures.push("Node at " + node + ": " + commandFailure(version));
        continue;
      }
      const nodeVersion = version ? version.stdout.trim() : process.versions.node;
      if (!nodeSupported(nodeVersion) || !semver.satisfies(nodeVersion, npm.engines.node)) {
        failures.push(
          "npm " +
            npm.version +
            " at " +
            entry +
            " requires Node " +
            npm.engines.node +
            "; found " +
            nodeVersion +
            " at " +
            node,
        );
        continue;
      }
      const pairedOptions = {
        ...options,
        env: { ...env, PATH: path.dirname(node) + path.delimiter + inheritedPath },
      };
      const probe = checkVersion(node, [entry, "--version"], pairedOptions);
      const launched = !probe.error && probe.status === 0;
      if (!launched || !semver.valid(probe.stdout.trim())) {
        npmLaunchFailed = true;
        const reason = launched ? "no valid version in output" : commandFailure(probe);
        failures.push("npm at " + entry + ": npm probe failed: " + reason);
        continue;
      }
      return args.length === 1 && args[0] === "--version"
        ? probe
        : run(node, [entry, ...args], pairedOptions);
    }
  }
  if (failures.length)
    throw Error(
      (npmLaunchFailed
        ? "npm probe failed.\n"
        : "No compatible Node " + nodeMinimum + "+ and npm pair.\n") + failures.join("; "),
    );
  throw Error(
    "npm is missing from the non-interactive SSH PATH.\nCould not find node_modules/npm/bin/npm-cli.js beside Node or on the non-interactive SSH PATH.",
  );
};
const commandFailure = (result) =>
  [
    result.error?.message,
    result.signal
      ? "signal " + result.signal
      : result.status !== null
        ? "exit code " + result.status
        : null,
    (result.stderr?.trim() || result.stdout?.trim())?.slice(-2000),
  ]
    .filter(Boolean)
    .join(": ");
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
      if (process.platform === "win32" && error.code === "EPERM")
        throw Error(symlinkHint, { cause: error });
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
    const result = runNpm(
      ["install", "--prefix", staging, "--no-fund", "--no-audit", name + "@" + version],
      { timeout: 600000, maxBuffer: 8 * 1024 * 1024 },
    );
    if (result.error || result.status !== 0)
      throw Error("Installing " + name + ": " + commandFailure(result));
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
  const ios = process.platform === "darwin" && run("xcrun", ["simctl", "help"]).status === 0;
  // The SSH shell setup chose ANDROID_HOME, so later commands use the SDK accepted here.
  const sdk = process.env.ANDROID_HOME;
  const sdkTool = (relative) =>
    path.join(
      sdk,
      relative +
        (process.platform === "win32" ? (relative.endsWith("avdmanager") ? ".bat" : ".exe") : ""),
    );
  const executable = (relative) => {
    try {
      const file = sdkTool(relative);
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
          : run(sdkTool("platform-tools/adb"), ["version"]).status !== 0
            ? "adb in " + sdk + " failed to run. Reinstall Android SDK Platform-Tools."
            : null;
  const android = androidReason === null;
  const platforms = [
    {
      platform: "ios",
      available: ios,
      ...(!ios ? { reason: "iOS needs macOS with Xcode and working xcrun simctl." } : {}),
    },
    { platform: "android", available: android, ...(!android ? { reason: androidReason } : {}) },
  ];
  if (mode === "probe") {
    if (!nodeSupported(process.versions.node))
      throw Error(
        "Node " +
          nodeMinimum +
          " or newer is required on the device host.\nFound " +
          process.versions.node +
          " at " +
          process.execPath +
          ".",
      );
    const npm = runNpm(["--version"]);
    if (npm.error || npm.status !== 0)
      throw Error(
        npm.error?.code === "ENOENT"
          ? "npm is missing from the non-interactive SSH PATH.\n" + npm.error.message
          : "npm probe failed.\n" + commandFailure(npm),
      );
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
    // Only a Mac can list Apple simulators. Recording the filter replaces hubs started without it.
    const hubPlatform = process.platform === "darwin" ? undefined : "android";
    const cameraArgs = android
      ? ["front", "back"].flatMap((facing) => {
          const help = run(sdkTool("emulator/emulator"), ["-help-camera-" + facing], {
            timeout: 5000,
          });
          const text = (help.stdout || "") + "\n" + (help.stderr || "");
          // The hub's imagefile camera mode is not supported by every installed SDK emulator.
          return help.status === 0 && /\bemulated\b/.test(text) && !/\bimagefile\b/.test(text)
            ? ["-camera-" + facing, "emulated"]
            : [];
        })
      : [];
    const emulatorExtraArgs = [
      // Headless -gpu auto selects software rendering even on GPU-equipped Macs and PCs.
      android && (process.platform === "win32" || process.platform === "darwin") ? "-gpu host" : "",
      ...cameraArgs,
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
        run(process.execPath, [agentEntry, "devices", "--json"], { env });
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
        windows: process.platform === "win32",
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
