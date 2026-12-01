#!/usr/bin/env node
// rocc idle-launch egress check: starts the built server in a throwaway home, idles, and fails
// (exit 1) on any outbound contact not in ALLOWED_URLS; exit 2 means it could not run. Usage:
// `node scripts/rocc-egress-check.mjs [--seconds N]` with a built dist. It cannot see the browser
// client or provider CLIs (claude, codex).
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

// Each entry is a URL prefix the server may fetch on an idle launch, with why it is not telemetry.
const ALLOWED_URLS = [
  // Claude Code's latest version, for the provider update notice. A plain GET with no identifiers.
  "https://downloads.claude.ai/claude-code-releases/",
  // Upstream's model list; the bundled copy is used when it fails. A plain GET from GitHub's CDN.
  "https://raw.githubusercontent.com/pingdotgg/t3code/main/apps/server/src/provider/model-manifest.json",
  // LiteLLM's public model price table, for the local usage dashboard.
  "https://raw.githubusercontent.com/BerriAI/litellm/",
  "https://api.github.com/repos/BerriAI/litellm/",
];

const repoRoot = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const hookPath = NodePath.join(repoRoot, "scripts", "rocc-egress-hook.mjs");
const serverBin = NodePath.join(repoRoot, "apps", "server", "dist", "bin.mjs");

const secondsFlag = process.argv.indexOf("--seconds");
const idleSeconds = secondsFlag === -1 ? 40 : Number(process.argv[secondsFlag + 1]);
if (!Number.isFinite(idleSeconds) || idleSeconds <= 0) {
  console.error("rocc-egress-check: --seconds needs a positive number");
  process.exit(2);
}
if (!NodeFS.existsSync(serverBin)) {
  console.error(
    `rocc-egress-check: ${serverBin} is missing; build it with \`node scripts/cli.ts build\` in apps/server`,
  );
  process.exit(2);
}

const isLoopback = (host) =>
  host === "localhost" || host === "::1" || host === "0.0.0.0" || /^127\./.test(host);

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
const serverLogPath = NodePath.join(tempDir, "server.log");
const port = await freePort();
const serverLog = NodeFS.openSync(serverLogPath, "w");
const server = NodeChildProcess.spawn(
  process.execPath,
  ["--import", hookPath, serverBin, "serve", "--no-browser", "--port", String(port)],
  {
    cwd: tempDir,
    env: { ...process.env, T3CODE_HOME: NodePath.join(tempDir, "home"), ROCC_EGRESS_LOG: logPath },
    stdio: ["ignore", serverLog, serverLog],
  },
);
const state = { exited: false };
const exitedPromise = new Promise((resolve) =>
  server.once("exit", () => resolve((state.exited = true))),
);

const stop = async () => {
  if (state.exited) return;
  server.kill("SIGTERM");
  await Promise.race([exitedPromise, sleep(20_000)]);
  if (!state.exited) server.kill("SIGKILL");
};

const fail = async (message, code) => {
  await stop();
  console.error(`rocc-egress-check: ${message}`);
  console.error(NodeFS.readFileSync(serverLogPath, "utf8").split("\n").slice(-15).join("\n"));
  console.error(`(files kept in ${tempDir})`);
  process.exit(code);
};

let ready = false;
for (let attempt = 0; attempt < 60 && !state.exited && !ready; attempt += 1) {
  ready = await fetch(`http://127.0.0.1:${port}/`).then(
    () => true,
    () => false,
  );
  if (!ready) await sleep(1_000);
}
if (!ready) await fail("the server did not start", 2);

console.log(`rocc-egress-check: server up on port ${port}; idling ${idleSeconds}s...`);
await sleep(idleSeconds * 1_000);
if (state.exited) await fail("the server exited during the idle window", 2);
await stop();

const entries = NodeFS.existsSync(logPath)
  ? NodeFS.readFileSync(logPath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  : [];

const allowedHosts = new Set();
const contacts = new Map();
const note = (label, allowed) =>
  contacts.set(label, contacts.get(label) === false ? false : allowed);
for (const entry of entries.filter((e) => e.kind === "fetch")) {
  const host = URL.parse(entry.url)?.hostname ?? entry.url;
  if (isLoopback(host)) continue;
  const allowed = ALLOWED_URLS.some((prefix) => entry.url.startsWith(prefix));
  if (allowed) allowedHosts.add(host);
  note(`fetch  ${entry.url}`, allowed);
}
// A connection is explained only by an allowed fetch to the same host; anything else (an OTLP
// exporter, a raw socket, a host looked up for later) has no allowed URL behind it.
for (const entry of entries.filter((e) => e.kind !== "fetch")) {
  const host = String(entry.host);
  if (isLoopback(host)) continue;
  note(
    `${entry.kind.padEnd(6)} ${host}${entry.port ? `:${entry.port}` : ""}`,
    allowedHosts.has(host),
  );
}

for (const [label, allowed] of contacts) {
  console.log(`  ${allowed ? "allowed" : "BLOCKED"}  ${label}`);
}
NodeFS.rmSync(tempDir, { recursive: true, force: true });
if ([...contacts.values()].includes(false)) {
  console.error(
    "rocc-egress-check: an idle launch contacted something not in ALLOWED_URLS. If it is not telemetry, add it there with the reason.",
  );
  process.exit(1);
}
console.log(`rocc-egress-check: ok (${contacts.size} allowed contacts, nothing else)`);
