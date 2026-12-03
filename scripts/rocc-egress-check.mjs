#!/usr/bin/env node
// rocc idle-launch egress check: starts the built server (or, with --desktop, the unpackaged desktop
// app) in a throwaway home, idles, and fails (exit 1) on any outbound contact not allowlisted; exit 2
// means it could not run. `node scripts/rocc-egress-check.mjs [--desktop] [--seconds N]`, needs a
// build. It cannot see provider CLIs (claude, codex) or the mobile app.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

// Each entry is a URL prefix an idle launch may fetch, with why it is not telemetry.
const ALLOWED_URLS = [
  // Claude Code's latest version, for the provider update notice. A plain GET with no identifiers.
  "https://downloads.claude.ai/claude-code-releases/",
  // Upstream's model list; the bundled copy is used when it fails. A plain GET from GitHub's CDN.
  "https://raw.githubusercontent.com/pingdotgg/t3code/main/apps/server/src/provider/model-manifest.json",
  // LiteLLM's public model price table, for the local usage dashboard.
  "https://raw.githubusercontent.com/BerriAI/litellm/",
  "https://api.github.com/repos/BerriAI/litellm/",
  // Muse provider's release-channel lookup (packages/provider-muse maintenance.ts). A plain GET with
  // no identifiers, made whether or not Muse is installed.
  "https://api.meta.ai/muse-code/channels/",
];

// Hosts that child processes (not fetch) may resolve or connect to.
const ALLOWED_HOSTS = [
  // `npm view` run by provider maintenance (version checks for CLIs such as codex); a package lookup.
  "registry.npmjs.org",
];

// Chromium's own IPv6 reachability probe: a UDP connect() to Google Public DNS that sends no data.
const ALLOWED_UDP_ADDRESSES = ["2001:4860:4860::8888"];

const repoRoot = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const hookPath = NodePath.join(repoRoot, "scripts", "rocc-egress-hook.mjs");
const serverBin = NodePath.join(repoRoot, "apps", "server", "dist", "bin.mjs");
const desktopDir = NodePath.join(repoRoot, "apps", "desktop");
const desktopMain = NodePath.join(desktopDir, "dist-electron", "main.cjs");

const desktopMode = process.argv.includes("--desktop");
const secondsFlag = process.argv.indexOf("--seconds");
const idleSeconds = secondsFlag === -1 ? 40 : Number(process.argv[secondsFlag + 1]);
if (!Number.isFinite(idleSeconds) || idleSeconds <= 0) {
  console.error("rocc-egress-check: --seconds needs a positive number");
  process.exit(2);
}
const missing = (desktopMode ? [serverBin, desktopMain] : [serverBin]).find(
  (file) => !NodeFS.existsSync(file),
);
if (missing) {
  console.error(
    `rocc-egress-check: ${missing} is missing; build it with \`pnpm run build:desktop\` (desktop) or \`node scripts/cli.ts build\` in apps/server`,
  );
  process.exit(2);
}

// This machine's own addresses (a Tailscale or LAN IP probed locally is not egress).
const ownAddresses = new Set(
  Object.values(NodeOS.networkInterfaces())
    .flat()
    .map((info) => info?.address),
);
const isLocal = (host) =>
  host === "localhost" ||
  host === "::1" ||
  host === "::" ||
  host === "0.0.0.0" ||
  /^127\./.test(host) ||
  ownAddresses.has(host);

const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = NodeNet.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rocc-egress-"));
const logPath = NodePath.join(tempDir, "egress.ndjson");
const netLogPath = NodePath.join(tempDir, "netlog.json");
const appLogPath = NodePath.join(tempDir, "app.log");
const home = NodePath.join(tempDir, "home");
NodeFS.mkdirSync(home, { recursive: true });
const appLog = NodeFS.openSync(appLogPath, "w");

// Throwaway identity: HOME and userData live in tempDir, never ~/.rocc or ~/Library. Keep the app
// unpackaged (a packaged one installs the `t3` launcher) and use the raw Electron binary, not the
// branded macOS launcher, which registers a bundle with LaunchServices.
const baseEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !/^(T3CODE_|ROCC_|ELECTRON_|VITE_|NODE_OPTIONS$)/.test(key),
  ),
);
const throwawayEnv = {
  ...baseEnv,
  HOME: home,
  CFFIXED_USER_HOME: home,
  XDG_CONFIG_HOME: NodePath.join(home, ".config"),
  XDG_CACHE_HOME: NodePath.join(home, ".cache"),
  XDG_DATA_HOME: NodePath.join(home, ".local", "share"),
  APPDATA: NodePath.join(home, "AppData", "Roaming"),
  LOCALAPPDATA: NodePath.join(home, "AppData", "Local"),
  TMPDIR: tempDir,
  T3CODE_HOME: NodePath.join(home, "t3"),
  ROCC_EGRESS_LOG: logPath,
};

let launch;
if (desktopMode) {
  let electronPath;
  try {
    // The `electron` package exports the path of its downloaded binary. The desktop launcher's own
    // resolver is private upstream, so do not import it.
    electronPath = NodeModule.createRequire(NodePath.join(desktopDir, "package.json"))("electron");
  } catch (error) {
    console.error(`rocc-egress-check: could not find the Electron runtime: ${error}`);
    process.exit(2);
  }
  // Electron honours NODE_OPTIONS in this build, and the backend it spawns inherits it, so the hook
  // covers the main process and the server; the net log covers Chromium (renderers, network service).
  launch = {
    command: electronPath,
    args: [
      `--user-data-dir=${NodePath.join(tempDir, "userdata")}`,
      `--log-net-log=${netLogPath}`,
      "--net-log-capture-mode=Default",
      desktopMain,
    ],
    cwd: desktopDir,
    env: { ...throwawayEnv, NODE_OPTIONS: `--import ${JSON.stringify(hookPath)}` },
  };
} else {
  const port = await freePort();
  launch = {
    command: process.execPath,
    args: ["--import", hookPath, serverBin, "serve", "--no-browser", "--port", String(port)],
    cwd: tempDir,
    env: { ...throwawayEnv, T3CODE_HOME: NodePath.join(tempDir, "home") },
    readyUrl: `http://127.0.0.1:${port}/`,
  };
}

const app = NodeChildProcess.spawn(launch.command, launch.args, {
  cwd: launch.cwd,
  env: launch.env,
  stdio: ["ignore", appLog, appLog],
  detached: true,
});
const state = { exited: false };
const exitedPromise = new Promise((resolve) =>
  app.once("exit", () => resolve((state.exited = true))),
);

// Quit the main process gracefully first (Chromium flushes its net log on exit), then SIGKILL the
// whole group so no helper or backend outlives the check.
const stop = async () => {
  if (!state.exited) {
    app.kill("SIGTERM");
    await Promise.race([exitedPromise, sleep(20_000)]);
  }
  try {
    process.kill(-app.pid, "SIGKILL");
  } catch {
    // Already gone.
  }
};

const fail = async (message, code) => {
  await stop();
  console.error(`rocc-egress-check: ${message}`);
  console.error(NodeFS.readFileSync(appLogPath, "utf8").split("\n").slice(-15).join("\n"));
  console.error(`(files kept in ${tempDir})`);
  process.exit(code);
};

if (launch.readyUrl) {
  const probe = { ready: false, attempt: 0 };
  while (probe.attempt < 60 && !state.exited && !probe.ready) {
    probe.attempt += 1;
    probe.ready = await fetch(launch.readyUrl).then(
      () => true,
      () => false,
    );
    if (!probe.ready) await sleep(1_000);
  }
  if (!probe.ready) await fail("the server did not start", 2);
  console.log(`rocc-egress-check: server up at ${launch.readyUrl}; idling ${idleSeconds}s...`);
} else {
  console.log(`rocc-egress-check: desktop launched unpackaged; idling ${idleSeconds}s...`);
}
await sleep(idleSeconds * 1_000);
if (state.exited) await fail("the app exited during the idle window", 2);
await stop();

const readNdjson = (file) =>
  NodeFS.existsSync(file)
    ? NodeFS.readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
const entries = readNdjson(logPath);

// Chromium side: URL requests, host resolutions and connect addresses from the net log.
const splitAddress = (address) => {
  const match = /^\[?(.*?)\]?:(\d+)$/.exec(address);
  return match ? { host: match[1], port: match[2] } : { host: address, port: undefined };
};
if (desktopMode) {
  if (!NodeFS.existsSync(netLogPath)) {
    await fail("Chromium wrote no net log (--log-net-log not honoured?)", 2);
  }
  const raw = NodeFS.readFileSync(netLogPath, "utf8");
  let netLog;
  try {
    netLog = JSON.parse(raw);
  } catch {
    // A killed run leaves the JSON unterminated; salvage the events written so far.
    netLog = JSON.parse(`${raw.replace(/,?\s*$/, "")}]}`);
  }
  const typeNames = new Map(
    Object.entries(netLog.constants.logEventTypes).map(([name, id]) => [id, name]),
  );
  for (const event of netLog.events) {
    const type = typeNames.get(event.type);
    const params = event.params ?? {};
    if (type === "URL_REQUEST_START_JOB" && params.url) {
      entries.push({ kind: "fetch", url: params.url, via: "chromium" });
    } else if (type === "HOST_RESOLVER_MANAGER_REQUEST" && params.host) {
      const parsed = URL.parse(params.host);
      const host = parsed?.hostname || splitAddress(String(params.host)).host;
      entries.push({ kind: "dns", host, via: "chromium" });
    } else if (type === "UDP_CONNECT" && params.address) {
      entries.push({ kind: "udp", ...splitAddress(params.address), via: "chromium" });
    } else if (type === "TCP_CONNECT_ATTEMPT" && params.address) {
      entries.push({ kind: "socket", ...splitAddress(params.address), via: "chromium" });
    }
  }
}

const allowedHosts = new Set(ALLOWED_HOSTS);
const contacts = new Map();
const note = (label, allowed) =>
  contacts.set(label, contacts.get(label) === false ? false : allowed);
for (const entry of entries.filter((e) => e.kind === "fetch")) {
  const host = URL.parse(entry.url)?.hostname ?? entry.url;
  if (isLocal(host)) continue;
  const allowed = ALLOWED_URLS.some((prefix) => entry.url.startsWith(prefix));
  if (allowed) allowedHosts.add(host);
  note(`fetch  ${entry.url.split("?")[0]}${entry.via ? ` (${entry.via})` : ""}`, allowed);
}
// A connection is explained only by an allowed fetch to the same host (or an allowed host); anything
// else (an OTLP exporter, a raw socket, a host looked up for later) has no allowed URL behind it.
for (const entry of entries.filter((e) => e.kind !== "fetch")) {
  const host = String(entry.host);
  if (isLocal(host)) continue;
  const allowed =
    entry.kind === "udp" ? ALLOWED_UDP_ADDRESSES.includes(host) : allowedHosts.has(host);
  note(
    `${entry.kind.padEnd(6)} ${host}${entry.port ? `:${entry.port}` : ""}${entry.via ? ` (${entry.via})` : ""}`,
    allowed,
  );
}

const pids = new Set(entries.filter((e) => e.pid).map((e) => e.pid));
if (desktopMode) console.log(`rocc-egress-check: hook saw ${pids.size} Node processes`);
for (const [label, allowed] of contacts) {
  console.log(`  ${allowed ? "allowed" : "BLOCKED"}  ${label}`);
}
NodeFS.rmSync(tempDir, { recursive: true, force: true });
if ([...contacts.values()].includes(false)) {
  console.error(
    "rocc-egress-check: an idle launch contacted something not allowlisted. If it is not telemetry, add it to the lists at the top of this script with the reason.",
  );
  process.exit(1);
}
console.log(`rocc-egress-check: ok (${contacts.size} allowed contacts, nothing else)`);
