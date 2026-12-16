import { ensureDeviceDirectory } from "./DeviceDirectory.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveNodeExecutable } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

const SHIM_DIR = "device/bin";
const TARGETS_DIR = "device/targets";
export const AGENT_DEVICE_TARGET_FLAG = "--t3-target";
const TARGET_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const STALE_RUNTIME =
  "This agent-device command is out of date because T3 Code moved or updated its runtime. Call device_open again for a fresh one.";
const STALE_TARGET =
  "This agent-device target is no longer active because the device was closed or T3 Code restarted. Call device_open again.";

const encodeTarget = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ targetArgs: Schema.Array(Schema.String) })),
);

const quoteShell = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";

/** agent-device 0.22.0's flags that take a value, so the launcher can find the command past them. */
const VALUE_FLAGS: ReadonlyArray<string> = [
  "--activity",
  "--android-device-allowlist",
  "--app",
  "--app-url",
  "--appium-version",
  "--artifact",
  "--artifacts-dir",
  "--aws-app-arn",
  "--aws-device-arn",
  "--aws-interaction-mode",
  "--aws-project-arn",
  "--aws-region",
  "-b",
  "--baseline",
  "--bearer-token",
  "--bundle-url",
  "--button",
  "--capture-backend",
  "--config",
  "--count",
  "--crop-on",
  "--custom-network",
  "-d",
  "--daemon-auth-token",
  "--daemon-base-url",
  "--daemon-server-mode",
  "--daemon-transport",
  "--delay-ms",
  "--depth",
  "--device",
  "--device-baseline",
  "--device-mode",
  "--device-orientation",
  "--dsym",
  "--duration-ms",
  "-e",
  "--env",
  "--form",
  "--fps",
  "--from",
  "--geo-location",
  "--header",
  "--hold-ms",
  "--host",
  "--image-tag",
  "--include",
  "--interval-ms",
  "--ios-simulator-device-set",
  "--ios-xctest-derived-data-path",
  "--ios-xctest-env-dir",
  "--ios-xctestrun-file",
  "--jitter-px",
  "--keyframes",
  "--kind",
  "--language",
  "--launch-args",
  "--launch-console",
  "--launch-url",
  "--lease-backend",
  "--lease-id",
  "--level",
  "--listen-host",
  "--locale",
  "--max-minutes",
  "--max-passes",
  "--max-steps",
  "--max-usd",
  "--metro-host",
  "--metro-kind",
  "--metro-port",
  "--needs",
  "--network-profile",
  "--on-error",
  "--os",
  "--os-version",
  "--out",
  "--pattern",
  "--pause-ms",
  "--pick",
  "--pixel-density",
  "--pixels",
  "--plan-digest",
  "--platform",
  "--pointer-count",
  "--port",
  "--probe-timeout-ms",
  "--project-root",
  "--provider",
  "--provider-app",
  "--provider-appium-version",
  "--provider-build",
  "--provider-custom-network",
  "--provider-device-orientation",
  "--provider-device-type",
  "--provider-geo-location",
  "--provider-language",
  "--provider-locale",
  "--provider-network-hosts",
  "--provider-network-profile",
  "--provider-os-version",
  "--provider-project",
  "--provider-session",
  "--provider-session-name",
  "--provider-timezone",
  "--proxy-base-url",
  "--public-base-url",
  "--public-origin",
  "--quality",
  "--reason",
  "--record-as",
  "--remote-config",
  "--reporter",
  "--report-junit",
  "--retention-ms",
  "--retries",
  "--run-id",
  "--runtime-file",
  "-s",
  "--scale",
  "--scope",
  "--screen-mask",
  "--search-path",
  "--serial",
  "--session",
  "--session-isolation",
  "--session-lock",
  "--settle-quiet",
  "--shard-all",
  "--shard-split",
  "--startup-timeout-ms",
  "--state-dir",
  "--status-host",
  "--steps",
  "--steps-file",
  "--surface",
  "--target",
  "--target-app",
  "--template",
  "--tenant",
  "--threshold",
  "--timeout",
  "--timezone",
  "--ttl-ms",
  "--udid",
  "--until",
  "--vendor",
  "--wait",
];

// Help gets no bound flags (agent-device reads --config even for help); only args before `--` are flags.
// agent-device 0.21.31 refuses some bound flags per command; connect/disconnect/auth/daemon would
// replace T3's connection; device status reads this machine's claims. It reports a sandboxed shell and a
// dropped tunnel alike, so check first, at --daemon-base-url if given, as agent-device prefers it.
const launcherSource = (node: string, entryPath: string, targetsDir: string) =>
  `import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
const entry = ${JSON.stringify(entryPath)};
const targetsDir = ${JSON.stringify(targetsDir)};
const targetFlag = ${JSON.stringify(AGENT_DEVICE_TARGET_FLAG)};
const targetIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const refused = new Map([["cdp", ["--platform", "--udid", "--config", "--session"]], ["connection", ["--platform", "--udid"]]]);
const managed = ["connect", "disconnect", "auth", "daemon"];
const rawArgs = process.argv.slice(2);
const rawEnd = rawArgs.indexOf("--");
const rawOptions = rawEnd < 0 ? rawArgs : rawArgs.slice(0, rawEnd);
const tail = rawEnd < 0 ? [] : rawArgs.slice(rawEnd);
const valued = new Set(${JSON.stringify(VALUE_FLAGS)});
const options = [];
let targetId;
for (let index = 0; index < rawOptions.length; index++) {
  const arg = rawOptions[index];
  if (arg === targetFlag) {
    if (targetId !== undefined) {
      console.error("Pass " + targetFlag + " at most once.");
      process.exit(1);
    }
    const value = rawOptions[++index];
    if (!value || !targetIdPattern.test(value)) {
      console.error("Invalid " + targetFlag + " target id.");
      process.exit(1);
    }
    targetId = value;
    continue;
  }
  if (arg.startsWith(targetFlag + "=")) {
    if (targetId !== undefined) {
      console.error("Pass " + targetFlag + " at most once.");
      process.exit(1);
    }
    const value = arg.slice(targetFlag.length + 1);
    if (!value || !targetIdPattern.test(value)) {
      console.error("Invalid " + targetFlag + " target id.");
      process.exit(1);
    }
    targetId = value;
    continue;
  }
  options.push(arg);
  if (!arg.includes("=") && valued.has(arg) && index + 1 < rawOptions.length) {
    options.push(rawOptions[++index]);
  }
}
const args = [...options, ...tail];
let name = "";
for (let index = 0; index < args.length; index++) {
  const arg = args[index];
  if (arg === "--") { name = args[index + 1] ?? ""; break; }
  if (!arg.startsWith("-")) { name = arg; break; }
  if (!arg.includes("=") && valued.has(arg)) index++;
}
const informational = args.length === 0 || ["help", "--help", "-h", "--version", "version"].includes(args[0]) || options.includes("--help") || options.includes("-h");
if (!informational && managed.includes(name)) {
  console.error("T3 Code manages this command's connection to the device, so \`" + name + "\` is not available through it.");
  process.exit(1);
}
if (!informational && name === "device") {
  console.error("\`device status\` reads this machine's device claims, not those on the device's host, so it is not available through this command. Quote the DEVICE_IN_USE error instead.");
  process.exit(1);
}
let bound = [];
if (!informational && targetId !== undefined) {
  try {
    const parsed = JSON.parse(readFileSync(join(targetsDir, targetId + ".json"), "utf8"));
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.targetArgs) || !parsed.targetArgs.every(arg => typeof arg === "string")) {
      throw new Error("Invalid target file");
    }
    bound = parsed.targetArgs;
  } catch {
    console.error(${JSON.stringify(STALE_TARGET)});
    process.exit(1);
  }
}
const skip = refused.get(name) ?? [];
if (!informational) for (let index = 0; index + 1 < bound.length; index += 2) if (!skip.includes(bound[index]) && !options.some(arg => arg === bound[index] || arg.startsWith(bound[index] + "="))) options.push(bound[index], bound[index + 1]);
const command = [...options, ...tail];
const hasValue = flag => { const index = options.indexOf(flag); return options.some(arg => arg.startsWith(flag + "=") && arg.length > flag.length + 1) || (index >= 0 && !!options[index + 1] && !options[index + 1].startsWith("--")); };
if (!informational && !skip.includes("--session") && !(hasValue("--config") && hasValue("--session"))) {
  console.error("Call device_open first and run the agent-device command it returns.");
  process.exit(1);
}
if (!existsSync(entry)) {
  console.error(${JSON.stringify(STALE_RUNTIME)});
  process.exit(1);
}
const valueOf = flag => { const inline = options.find(arg => arg.startsWith(flag + "=")); if (inline) return inline.slice(flag.length + 1); const index = options.indexOf(flag); return index >= 0 ? options[index + 1] : undefined; };
const endpoint = () => { try { const url = new URL(valueOf("--daemon-base-url") ?? JSON.parse(readFileSync(valueOf("--config"), "utf8")).daemonBaseUrl); return ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) && url.port ? url : undefined; } catch { return undefined; } };
const local = informational || refused.has(name) ? undefined : endpoint();
if (local) {
  const failure = await new Promise(resolve => {
    const socket = connect({ host: local.hostname.replace(/^\\[|\\]$/g, ""), port: Number(local.port) });
    socket.setTimeout(3000, () => { socket.destroy(); resolve("ETIMEDOUT"); });
    socket.once("connect", () => { socket.destroy(); resolve(undefined); });
    socket.once("error", error => resolve(error.code ?? "ERROR"));
  });
  if (failure === "EPERM" || failure === "EACCES") {
    console.error("This shell cannot reach T3 Code's device connection at " + local.host + " (connect " + failure + "): a network sandbox is blocking localhost. Run this command again with network access, outside the sandbox.");
    process.exit(1);
  }
  if (failure) {
    console.error("T3 Code's device connection at " + local.host + " is not reachable from this shell (connect " + failure + "). Call device_open again to reconnect; if that succeeds and this repeats, this shell runs in a network sandbox, so run the command with network access, outside the sandbox.");
    process.exit(1);
  }
}
const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
delete env.AGENT_DEVICE_DAEMON_BASE_URL;
delete env.AGENT_DEVICE_DAEMON_AUTH_TOKEN;
delete env.AGENT_DEVICE_CONFIG;
const child = spawn(${JSON.stringify(node)}, [entry, ...command], { stdio: "inherit", env });
child.on("error", error => { console.error(error.message); process.exitCode = 1; });
child.on("exit", code => { process.exitCode = code ?? 1; });
`;

const writeFileAtomic = Effect.fn("AgentDeviceShim.writeFileAtomic")(function* (
  file: string,
  content: string,
  mode?: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const existing = yield* fs.readFileString(file).pipe(Effect.option);
  if (Option.isSome(existing) && existing.value === content) {
    if (platform !== "win32" && mode !== undefined) {
      const info = yield* fs.lstat(file).pipe(Effect.option);
      if (Option.isSome(info) && (info.value.mode & 0o777) !== mode) {
        yield* fs.chmod(file, mode);
      }
    }
    return;
  }
  const temporary = yield* fs.makeTempFile({
    directory: path.dirname(file),
    prefix: `.${path.basename(file)}-`,
  });
  yield* Effect.gen(function* () {
    yield* fs.writeFileString(temporary, content);
    if (platform !== "win32" && mode !== undefined) yield* fs.chmod(temporary, mode);
    yield* fs.rename(temporary, file);
  }).pipe(Effect.ensuring(fs.remove(temporary, { force: true }).pipe(Effect.ignore)));
});

/** Writes the shared launcher into `dir` and returns the executable agents run. */
const writeLauncher = Effect.fn("AgentDeviceShim.writeLauncher")(function* (input: {
  readonly stateDir: string;
  readonly dir: string;
  readonly entryPath: string;
}) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const node = yield* resolveNodeExecutable("Device automation");
  yield* ensureDeviceDirectory(input.stateDir, input.dir);
  const launcherPath = path.join(input.dir, "agent-device-launcher.mjs");
  yield* writeFileAtomic(
    launcherPath,
    launcherSource(node, input.entryPath, path.join(input.stateDir, TARGETS_DIR)),
  );
  if (platform === "win32") {
    const script = `@echo off\r\nsetlocal EnableExtensions DisableDelayedExpansion\r\nif not exist "${node}" (echo ${STALE_RUNTIME} 1>&2 & exit /b 1)\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n"${node}" "${launcherPath}" %*\r\n`;
    const scriptPath = path.join(input.dir, "agent-device.cmd");
    yield* writeFileAtomic(scriptPath, script);
    return scriptPath;
  }
  const script = `#!/bin/sh\n[ -x ${quoteShell(node)} ] || { echo ${quoteShell(STALE_RUNTIME)} >&2; exit 1; }\nexport ELECTRON_RUN_AS_NODE=1\nexec ${quoteShell(node)} ${quoteShell(launcherPath)} "$@"\n`;
  const scriptPath = path.join(input.dir, "agent-device");
  yield* writeFileAtomic(scriptPath, script, 0o755);
  return scriptPath;
});

/** The unbound launcher: every call needs `--t3-target <id>` or explicit target flags. */
export const ensureAgentDeviceShim = Effect.fn("AgentDeviceShim.ensure")(function* (input: {
  readonly entryPath: string;
  readonly stateDir: string;
}) {
  const path = yield* Path.Path;
  const shimDir = path.join(input.stateDir, SHIM_DIR);
  yield* writeLauncher({
    stateDir: input.stateDir,
    dir: shimDir,
    entryPath: input.entryPath,
  });
  return shimDir;
});

/**
 * Writes one session's target flags to `<stateDir>/device/targets/<session>.json` and returns
 * the stable shared executable path so binary+subcommand approval rules persist across sessions.
 */
export const bindAgentDeviceLauncher = Effect.fn("AgentDeviceShim.bind")(function* (input: {
  readonly entryPath: string;
  readonly stateDir: string;
  readonly session: string;
  readonly targetArgs: ReadonlyArray<string>;
}) {
  if (!TARGET_ID_PATTERN.test(input.session)) {
    return yield* PlatformError.badArgument({
      module: "AgentDeviceShim",
      method: "bind",
      description: "Invalid agent-device target id",
    });
  }
  const path = yield* Path.Path;
  const targetsDir = path.join(input.stateDir, TARGETS_DIR);
  yield* ensureDeviceDirectory(input.stateDir, targetsDir);
  const targetFile = path.join(targetsDir, `${input.session}.json`);
  const content = yield* encodeTarget({ targetArgs: input.targetArgs }).pipe(Effect.orDie);
  yield* writeFileAtomic(targetFile, content, 0o600);
  return yield* writeLauncher({
    stateDir: input.stateDir,
    dir: path.join(input.stateDir, SHIM_DIR),
    entryPath: input.entryPath,
  });
});

/** Removes the target bindings of agent-device sessions not in `live`. */
export const pruneAgentDeviceLaunchers = Effect.fn("AgentDeviceShim.prune")(function* (input: {
  readonly stateDir: string;
  readonly live: ReadonlySet<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = path.join(input.stateDir, TARGETS_DIR);
  const entries = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
  const keep = new Set(Array.from(input.live, (session) => `${session}.json`));
  yield* Effect.forEach(
    entries.filter((entry) => !keep.has(entry)),
    (entry) => fs.remove(path.join(dir, entry), { recursive: true, force: true }),
    { discard: true },
  ).pipe(Effect.ignore);
});

export type AgentDeviceCloseOutcome = "closed" | "no-session" | "failed" | "timed-out";

/** What a launcher's `close` did; only a failure or timeout can leave the device claimed. */
export const agentDeviceCloseOutcome = (result: {
  readonly code: number | null;
  readonly stderr: string;
  readonly timedOut: boolean;
}): AgentDeviceCloseOutcome =>
  result.timedOut
    ? "timed-out"
    : result.code === 0
      ? "closed"
      : result.stderr.includes("SESSION_NOT_FOUND")
        ? "no-session"
        : "failed";
