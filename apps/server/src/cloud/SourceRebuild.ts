import { SourceRebuildError, type ServerSourceRebuildResult } from "@t3tools/contracts";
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
import { sourceRebuildDiagnostics } from "./sourceRebuildDiagnostics.ts";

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
        const diagnostics = failed
          ? yield* Effect.gen(function* () {
              const file = yield* fs.open(job.logPath, { flag: "r" });
              const { size } = yield* file.stat;
              const start = size > 16_384n ? size - 16_384n : 0n;
              const bytes = yield* file.readAlloc(16_384, { position: start });
              if (Option.isNone(bytes)) return undefined;
              let output = new TextDecoder().decode(bytes.value);
              // A partial first line may start halfway through a credential.
              if (start > 0n) {
                const newline = output.indexOf("\n");
                output = newline >= 0 ? output.slice(newline + 1) : "";
              }
              return sourceRebuildDiagnostics(output) || undefined;
            }).pipe(
              Effect.scoped,
              Effect.orElseSucceed(() => undefined),
            )
          : undefined;
        return yield* new SourceRebuildError({
          reason: failed ? "build" : "launch",
          logPath: job.logPath,
          diagnostics,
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
