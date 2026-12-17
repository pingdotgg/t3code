import type { ServerSourceRebuildResult } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import { readPersistedServerRuntimeState } from "../serverRuntimeState.ts";
import { SOURCE_REBUILD_WORKER } from "./sourceRebuildWorker.ts";

export class SourceRebuildError extends Schema.TaggedError<SourceRebuildError>()(
  "SourceRebuildError",
  {
    reason: Schema.Literals([
      "unsupported",
      "not-source",
      "not-running",
      "prepare",
      "launch",
      "build",
    ]),
    logPath: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "unsupported":
        return "Source rebuilds require Linux with a systemd user manager. Release and desktop installations use the existing updater.";
      case "not-source":
        return "Only production servers running apps/server/dist/bin.mjs from a T3 Code checkout can rebuild themselves.";
      case "not-running":
        return "No running source server was found for this T3 home.";
      case "prepare":
        return "Could not prepare the source rebuild. The current server was left running.";
      case "build":
        return `Source rebuild failed before restart. The server was not stopped. Log: ${this.logPath}`;
      case "launch":
        return "Could not start the independent rebuild service. Check systemd user services and whether a rebuild is already running.";
    }
  }
}

export class SourceRebuild extends Context.Service<
  SourceRebuild,
  {
    readonly request: () => Effect.Effect<ServerSourceRebuildResult, SourceRebuildError>;
  }
>()("t3/cloud/SourceRebuild") {}

const encodeJob = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const config = yield* ServerConfig.ServerConfig;
  const platform = yield* HostProcess.Platform;

  const request = Effect.fn("SourceRebuild.request")(
    function* () {
      if (platform !== "linux") return yield* new SourceRebuildError({ reason: "unsupported" });
      const runtime = yield* readPersistedServerRuntimeState(config.serverRuntimeStatePath).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.mapError((cause) => new SourceRebuildError({ reason: "prepare", cause })),
      );
      if (Option.isNone(runtime)) return yield* new SourceRebuildError({ reason: "not-running" });
      const current = runtime.value;
      if (current.serviceManaged || current.devUrl || config.mode !== "web") {
        return yield* new SourceRebuildError({ reason: "not-source" });
      }
      const source = yield* Effect.gen(function* () {
        const cwd = yield* fs.realPath(`/proc/${current.pid}/cwd`);
        const executable = yield* fs.realPath(`/proc/${current.pid}/exe`);
        const argv = (yield* fs.readFileString(`/proc/${current.pid}/cmdline`)).split("\0");
        const stat = yield* fs.readFileString(`/proc/${current.pid}/stat`);
        return {
          cwd,
          argv,
          executable,
          identity: stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19],
        };
      }).pipe(Effect.mapError((cause) => new SourceRebuildError({ reason: "not-running", cause })));
      const repoPath = path.dirname(path.dirname(source.cwd));
      if (
        path.basename(source.cwd) !== "server" ||
        path.basename(path.dirname(source.cwd)) !== "apps" ||
        path.resolve(source.cwd, source.argv[1] ?? "") !== path.join(source.cwd, "dist/bin.mjs") ||
        source.identity === undefined ||
        !(yield* fs.exists(path.join(repoPath, "scripts/dev-runner.ts")))
      ) {
        return yield* new SourceRebuildError({ reason: "not-source" });
      }
      const job = yield* Effect.gen(function* () {
        const parent = path.join(config.baseDir, "source-rebuilds");
        yield* fs.makeDirectory(parent, { recursive: true, mode: 0o700 });
        const directory = yield* fs.makeTempDirectory({ directory: parent, prefix: "run-" });
        yield* fs.writeFileString(path.join(directory, "worker.mjs"), SOURCE_REBUILD_WORKER, {
          mode: 0o600,
        });
        yield* fs.writeFileString(
          path.join(directory, "job.json"),
          yield* encodeJob({
            pid: current.pid,
            startedAt: current.startedAt,
            identity: source.identity,
            repoPath,
            runtimeStatePath: config.serverRuntimeStatePath,
          }),
          { mode: 0o600 },
        );
        return {
          directory,
          logPath: path.join(directory, "build.log"),
          statusPath: path.join(directory, "status.json"),
        };
      }).pipe(Effect.mapError((cause) => new SourceRebuildError({ reason: "prepare", cause })));
      const unit = `t3-source-rebuild-${current.pid}`;
      const exitCode = yield* runner
        .exitCode(
          ChildProcess.make(
            "systemd-run",
            [
              "--user",
              `--unit=${unit}`,
              "--collect",
              "--property=Type=notify",
              "--property=NotifyAccess=all",
              "--property=TimeoutStartSec=1800",
              `--property=WorkingDirectory=${repoPath.replaceAll("%", "%%")}`,
              `--property=StandardOutput=append:${job.logPath.replaceAll("%", "%%")}`,
              `--property=StandardError=append:${job.logPath.replaceAll("%", "%%")}`,
              "--property=TimeoutStopSec=90",
              source.executable,
              path.join(job.directory, "worker.mjs"),
            ],
            { stdout: "ignore", stderr: "ignore" },
          ),
        )
        .pipe(Effect.mapError((cause) => new SourceRebuildError({ reason: "launch", cause })));
      if (exitCode !== 0) {
        const failed = yield* fs.readFileString(job.statusPath).pipe(
          Effect.map((contents) => contents.includes('"failed"')),
          Effect.orElseSucceed(() => false),
        );
        return yield* new SourceRebuildError({
          reason: failed ? "build" : "launch",
          logPath: job.logPath,
        });
      }
      return {
        status: "scheduled" as const,
        unit: `${unit}.service`,
        logPath: job.logPath,
        statusPath: job.statusPath,
      };
    },
    Effect.mapError((cause) =>
      cause._tag === "SourceRebuildError"
        ? cause
        : new SourceRebuildError({ reason: "prepare", cause }),
    ),
  );
  return SourceRebuild.of({ request });
});

export const layer = Layer.effect(SourceRebuild, make);
