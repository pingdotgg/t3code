import { ensureDeviceDirectory } from "./DeviceDirectory.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveNodeExecutable } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
<<<<<<< HEAD
import { rawAsset } from "../rawAsset.ts";
=======
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
>>>>>>> 07098f79c9 (fix(server): return stable agent-device wrapper path with explicit target flag)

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

const launcherTemplate = rawAsset("device/agentDeviceLauncher.raw.mjs");

// Help gets no bound flags (agent-device reads --config even for help); only args before `--` are flags.
// agent-device 0.21.31 refuses some bound flags per command; connect/disconnect/auth/daemon would
// replace T3's connection; device status reads this machine's claims. It reports a sandboxed shell and a
// dropped tunnel alike, so check first, at --daemon-base-url if given, as agent-device prefers it.
const launcherSource = (node: string, entryPath: string, targetsDir: string) =>
  launcherTemplate.replace("__options__", () =>
    JSON.stringify({
      entry: entryPath,
      targetsDir,
      targetFlag: AGENT_DEVICE_TARGET_FLAG,
      valueFlags: VALUE_FLAGS,
      staleRuntime: STALE_RUNTIME,
      staleTarget: STALE_TARGET,
      node,
    }),
  );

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
