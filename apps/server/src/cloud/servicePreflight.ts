import { CLI_RELEASES_PAGE_URL } from "@t3tools/shared/cliRelease";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import packageJson from "../../package.json" with { type: "json" };
import { recordedMigrations } from "../persistence/databaseMigrationHead.ts";
import { checkMigrationHistory, hasPendingLongMigration } from "../persistence/Migrations.ts";
import type * as ProcessRunner from "../processRunner.ts";
import {
  pinnedRuntimeCommand,
  PinnedRuntimeInstallError,
  type PinnedRuntimePaths,
  PinnedRuntimePreflightBlockedError,
} from "./pinnedRuntime.ts";
import {
  compareExactServiceVersions,
  isSupportedLauncherProtocol,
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
      readonly longMigration?: true;
    }
  | {
      readonly status: "blocked";
      readonly version: string;
      readonly reason: string;
    };

export function runServicePreflight(input: {
  readonly databasePath: string;
  readonly launcherProtocol: number;
  readonly version?: string;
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
        `On the server machine, install this exact CLI: \`curl -fsSL https://t3.codes/install.sh | T3CODE_VERSION=${version} T3CODE_RELEASE_BASE_URL=${CLI_RELEASES_PAGE_URL}/download sh\`.`,
        `If that version has expired, check ${CLI_RELEASES_PAGE_URL} for a newer fork build.`,
        `Check that \`t3 --version\` prints ${version} and that \`which -a t3\` lists no older t3 (such as an npm or nvm install) first, then run \`~/.local/bin/t3 service install\` (the installer's default path).`,
        "Updating the desktop app does not update this CLI, and `t3 service update` only repairs the service with whichever CLI runs it.",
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
  const { reason, latest } = checkMigrationHistory(recorded);
  if (reason !== undefined) return { status: "blocked", version, reason };

  return {
    status: "ready",
    version,
    launcherProtocol,
    ...(hasPendingLongMigration(latest) ? { longMigration: true } : {}),
  };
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
    return {
      status: "ready",
      version: record.version,
      launcherProtocol,
      ...(record.longMigration === true ? { longMigration: true } : {}),
    };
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

// Read sequentially while the old server can still answer requests. A separate process
// avoids releasing SQLite's POSIX locks when the reader closes its descriptor.
export const prewarmDatabase = Effect.fn("cloud.service_preflight.prewarm_database")(
  function* (input: {
    readonly fs: FileSystem.FileSystem;
    readonly runner: ProcessRunner.ProcessRunner["Service"];
    readonly databasePath: string;
  }) {
    const info = yield* input.fs.stat(input.databasePath);
    const MiB = 1024 * 1024;
    if (info.type !== "File" || Number(info.size) < 128 * MiB) return;
    const available = yield* HostProcess.AvailableMemoryBytes;
    // Some containers report the host's entire memory or an effectively unlimited value.
    const count = Math.min(
      Math.ceil(Number(info.size) / MiB),
      Math.floor((available() * 0.75) / MiB),
      4096,
    );
    if (count < 1) return;
    const result = yield* input.runner.run({
      command: "/usr/bin/ionice",
      args: [
        "-c3",
        "/bin/dd",
        `if=${input.databasePath}`,
        "of=/dev/null",
        `bs=${MiB}`,
        `count=${count}`,
      ],
      timeout: Duration.seconds(90),
    });
    yield* Effect.annotateCurrentSpan({ blocks: count, exitCode: result.code });
  },
  // Missing utilities, slow storage and unreadable files must never prevent an update.
  Effect.ignore(),
);

/** Asks a staged runtime whether it can run on this database under this launcher protocol. */
export const runStagedServicePreflight = Effect.fn("cloud.service_preflight.run_staged")(
  function* (input: {
    readonly runner: ProcessRunner.ProcessRunner["Service"];
    readonly runtime: PinnedRuntimePaths;
    readonly targetVersion: string;
    readonly databasePath: string;
    readonly launcherProtocol?: SupportedLauncherProtocol;
    readonly onLongMigration?: () => void;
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
    if (preflight.longMigration) input.onLongMigration?.();
  },
);
