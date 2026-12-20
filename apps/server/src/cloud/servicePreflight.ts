import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsPowerShellPath } from "@t3tools/shared/windowsSystem";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import packageJson from "../../package.json" with { type: "json" };
import { recordedMigrations } from "../persistence/databaseMigrationHead.ts";
import { checkMigrationHistory } from "../persistence/Migrations.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  pinnedRuntimeCommand,
  PinnedRuntimeInstallError,
  type PinnedRuntimePaths,
  PinnedRuntimePreflightBlockedError,
} from "./pinnedRuntime.ts";
import {
  compareExactServiceVersions,
  decodeServiceLauncherContext,
  isExactServiceVersion,
  isSupportedLauncherProtocol,
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_LAUNCHER_PROTOCOL,
  type SupportedLauncherProtocol,
} from "./serviceProtocol.ts";

// A staged runtime's cold start can take over a minute on a loaded, swapping host.
const PREFLIGHT_TIMEOUT = Duration.minutes(3);
const decodePreflightJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export type ServicePreflightResult =
  | {
      readonly status: "ready";
      readonly version: string;
      /** The launcher protocol the server named; it accepts no other in reply. */
      readonly launcherProtocol: SupportedLauncherProtocol;
    }
  | {
      readonly status: "blocked";
      readonly version: string;
      readonly reason: string;
    };

// A remote update replaces the child and can repoint the unit while the old launcher
// keeps running. Only the staged target can check it before an older server hands off.
export const runningServiceLauncherVersion = Effect.gen(function* () {
  const env = yield* HostProcess.Environment;
  const raw = env[SERVICE_LAUNCHER_CONTEXT_ENV];
  if (!raw) return undefined;
  const context = decodeServiceLauncherContext(raw);
  const reported = context?.launcherVersion;
  if (reported && isExactServiceVersion(reported)) return reported;

  const version = yield* Effect.gen(function* () {
    const versionOf = (program: string | undefined) =>
      program?.match(/[\\/]versions[\\/]([^\\/]+)[\\/]t3(?:\.exe)?$/i)?.[1];
    const platform = yield* HostProcess.Platform;
    const parentPid = process.ppid;
    if (platform === "linux") {
      const fs = yield* FileSystem.FileSystem;
      // Linux servers can spawn preflight through their long-lived process launcher.
      let pid = String(parentPid);
      for (;;) {
        const args = yield* fs.readFileString(`/proc/${pid}/cmdline`);
        const [program, command] = args.split("\0");
        if (command === "__service-launcher") return versionOf(program);
        if (command !== "__process-launcher" && command !== "serve") return undefined;
        const status = yield* fs.readFileString(`/proc/${pid}/status`);
        const parent = /^PPid:\s*(\d+)$/m.exec(status)?.[1];
        if (!parent) return undefined;
        pid = parent;
      }
    }
    const runner = yield* ProcessRunner.make();
    if (platform === "win32") {
      const result = yield* runner.run({
        command: windowsPowerShellPath(env),
        args: [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-Process -Id (Get-CimInstance Win32_Process -Filter 'ProcessId=${parentPid}').ParentProcessId).Path`,
        ],
        timeout: Duration.seconds(5),
      });
      return versionOf(result.stdout.trim());
    }
    const parent = yield* runner.run({
      command: "/bin/ps",
      args: ["-o", "ppid=", "-p", String(parentPid)],
      timeout: Duration.seconds(5),
    });
    const pid = parent.stdout.trim();
    if (!/^\d+$/.test(pid)) return undefined;
    const result = yield* runner.run({
      command: "/bin/ps",
      args: ["-ww", "-o", "command=", "-p", pid],
      timeout: Duration.seconds(5),
    });
    const program = result.stdout.trim().match(/^(.*) __service-launcher(?: |$)/)?.[1];
    if (!program?.endsWith("/runtime/launcher/t3")) return versionOf(program);

    // The executable and marker are renamed separately. Ask the executable itself,
    // and check that launchd still maps the same inode after the version probe.
    const fs = yield* FileSystem.FileSystem;
    return yield* Effect.gen(function* () {
      const images = yield* runner.run({
        command: "/usr/sbin/lsof",
        args: ["-a", "-p", pid, "-d", "txt", "-Fi", "--", program],
        timeout: Duration.seconds(5),
      });
      if (images.code !== 0) return null;
      const probe = yield* runner.run({
        command: program,
        args: ["--version"],
        env: { FORCE_COLOR: "0" },
        timeout: Duration.seconds(5),
      });
      const version = probe.stdout.trim().replace(/^t3 v/, "");
      if (probe.code !== 0 || !isExactServiceVersion(version)) return null;
      const { ino } = yield* fs.stat(program);
      if (Option.isNone(ino)) return null;
      return images.stdout.split("\n").includes(`i${ino.value}`) ? version : null;
    }).pipe(Effect.orElseSucceed(() => null));
  }).pipe(Effect.orElseSucceed(() => undefined));
  if (version === null || (version && isExactServiceVersion(version))) return version;
  return context ? null : undefined;
}).pipe(Effect.withSpan("cloud.service_preflight.launcher_version"));

export function runServicePreflight(input: {
  readonly databasePath: string;
  readonly launcherProtocol: number;
  readonly version?: string;
  readonly platform?: NodeJS.Platform;
  readonly launcherVersion?: string | null | undefined;
}): ServicePreflightResult {
  const version = input.version ?? packageJson.version;
  const { launcherProtocol } = input;
  if (!isSupportedLauncherProtocol(launcherProtocol)) {
    return {
      status: "blocked",
      version,
      // A stale `t3` earlier on PATH (an old npm/nvm global) makes `t3 service install`
      // reinstall itself and report success, so name the exact install and the path check.
      reason: [
        `The installed service launcher speaks protocol ${launcherProtocol}, but t3@${version} requires protocol ${SERVICE_LAUNCHER_PROTOCOL}.`,
        `On the server machine, install this exact CLI: \`curl -fsSL https://t3.codes/install.sh | T3CODE_VERSION=${version} sh\`.`,
        `Check that \`t3 --version\` prints ${version} and that \`which -a t3\` lists no older t3 (such as an npm or nvm install) first, then run \`~/.local/bin/t3 service install\` (the installer's default path).`,
        "Updating the desktop app does not update this CLI, and `t3 service update` only repairs the service with whichever CLI runs it.",
      ].join(" "),
    };
  }

  // First nightly with both the WAL snapshot and the locked restore.
  const { launcherVersion } = input;
  if (
    launcherVersion !== undefined &&
    (launcherVersion === null ||
      (isExactServiceVersion(launcherVersion) &&
        compareExactServiceVersions(launcherVersion, "0.1.17-nightly.20261217.6373") < 0))
  ) {
    return {
      status: "blocked",
      version,
      reason: [
        launcherVersion === null
          ? "Could not verify that the running service launcher can safely roll back this update."
          : `The running t3@${launcherVersion} service launcher can damage the database if an update rolls back.`,
        "Before stopping the service, disconnect all T3 Code SSH environments for this home. Keep them disconnected on every desktop until recovery is complete. Regular SSH terminals can stay open.",
        "On the server, if you started `__service-launcher` in the foreground, press Ctrl-C in its terminal. Otherwise,",
        input.platform === "darwin"
          ? "run `launchctl bootout gui/$(id -u)/com.t3tools.t3code.service`. Keep the plist."
          : input.platform === "win32"
            ? "disable your `t3code-<domain>-<user>` task in Task Scheduler, then end it. Keep the task."
            : "run `systemctl --user stop t3code.service`. Keep the unit installed.",
        "Wait for the launcher and server to exit, then back up the database.",
        `In a fresh terminal outside T3 Code, run \`t3 update ${version} --yes\`.`,
        "With the updated CLI, check `t3 service status` and run `t3 service install` if stopped, disabled or missing.",
        "For a custom T3 home, append `--base-dir <path>` to each `t3` command. Use the same path as for `t3 service install` or `T3CODE_HOME`.",
      ].join(" "),
    };
  }

  const recorded = recordedMigrations(input.databasePath);
  if (recorded === null) {
    return {
      status: "blocked",
      version,
      reason: `Could not read this database to confirm t3@${version} supports it.`,
    };
  }
  if ("message" in recorded) return { status: "blocked", version, reason: recorded.message };
  const { reason } = checkMigrationHistory(recorded);
  if (reason) return { status: "blocked", version, reason };

  return { status: "ready", version, launcherProtocol };
}

function decodeServicePreflightResult(
  value: unknown,
  launcherProtocol: SupportedLauncherProtocol,
): ServicePreflightResult | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (
    record.status === "ready" &&
    record.launcherProtocol === launcherProtocol &&
    typeof record.version === "string"
  ) {
    return { status: "ready", version: record.version, launcherProtocol };
  }
  if (
    record.status === "blocked" &&
    typeof record.version === "string" &&
    typeof record.reason === "string"
  ) {
    return { status: "blocked", version: record.version, reason: record.reason };
  }
  return undefined;
}

/** Asks a staged runtime whether it can run on this database under this launcher protocol. */
export const runStagedServicePreflight = Effect.fn("cloud.service_preflight.run_staged")(
  function* (input: {
    readonly runner: ProcessRunner.ProcessRunner["Service"];
    readonly runtime: PinnedRuntimePaths;
    readonly targetVersion: string;
    readonly databasePath: string;
    readonly launcherProtocol?: SupportedLauncherProtocol;
  }) {
    // Local installs bring their own launcher. Older builds may predate protocol 4,
    // but every stable release since 0.0.43 accepts 3.
    const launcherProtocol =
      input.launcherProtocol ??
      (compareExactServiceVersions(input.targetVersion, packageJson.version) < 0
        ? 3
        : SERVICE_LAUNCHER_PROTOCOL);
    const step = "running the staged service preflight";
    const command = pinnedRuntimeCommand(input.runtime);
    const result = yield* input.runner
      .run({
        command: command.command,
        env: input.launcherProtocol ? undefined : { [SERVICE_LAUNCHER_CONTEXT_ENV]: "" },
        args: [
          ...command.args,
          "__service-preflight",
          "--database-path",
          input.databasePath,
          "--launcher-protocol",
          String(launcherProtocol),
        ],
        timeout: PREFLIGHT_TIMEOUT,
      })
      .pipe(Effect.mapError((cause) => new PinnedRuntimeInstallError({ step, cause })));
    if (result.code !== 0) {
      return yield* new PinnedRuntimeInstallError({
        step,
        exitCode: Number(result.code),
        stdoutLength: result.stdout.length,
        stderrLength: result.stderr.length,
      });
    }
    const parsed = yield* decodePreflightJson(result.stdout.trim()).pipe(
      Effect.mapError(
        (cause) =>
          new PinnedRuntimeInstallError({ step: "decoding the staged service preflight", cause }),
      ),
    );
    const preflight = decodeServicePreflightResult(parsed, launcherProtocol);
    if (preflight === undefined || preflight.version !== input.targetVersion) {
      return yield* new PinnedRuntimeInstallError({
        step: "verifying the staged service preflight",
      });
    }
    if (preflight.status === "blocked") {
      return yield* new PinnedRuntimePreflightBlockedError({
        version: input.targetVersion,
        reason: preflight.reason,
      });
    }
  },
);
