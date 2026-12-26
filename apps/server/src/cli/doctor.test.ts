import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Command from "effect/cli/Command";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";

import * as BootService from "../cloud/bootService.ts";
import { doctorCommand, runDoctor } from "./doctor.ts";
import { DatabaseMaintenance } from "../persistence/DatabaseMaintenance.ts";
import * as ProcessRunner from "../processRunner.ts";
import { acquireServerOwnership } from "../serverOwnership.ts";
import { makePersistedServerRuntimeState } from "../serverRuntimeState.ts";

const makeBootServiceLayer = (stateDir: string, calls: Array<string>) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-doctor-service-home-" });
      const unitPath = path.join(
        homeDir,
        ".config",
        "systemd",
        "user",
        BootService.BOOT_SERVICE_UNIT_FILE,
      );
      yield* fs.makeDirectory(path.dirname(unitPath), { recursive: true });
      yield* fs.writeFileString(
        unitPath,
        BootService.renderBootServiceUnit({
          program: ["/usr/bin/t3", "__service-launcher"],
          baseDir: stateDir,
          logPath: path.join(stateDir, BootService.BOOT_SERVICE_LOG_FILE),
          unitPath,
        }),
      );
      const runResult = (code: number) =>
        Effect.succeed({
          stdout: "",
          stderr: "",
          code: ChildProcessSpawner.ExitCode(code),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        });
      const runner = ProcessRunner.ProcessRunner.of({
        run: (input) => {
          if (input.command === "busctl") return runResult(1);
          if (input.command === "systemctl") {
            if (input.args.includes("stop")) {
              calls.push("pause");
            } else if (input.args.includes("restart")) {
              calls.push("resume");
            }
            return runResult(0);
          }
          return Effect.die(`unexpected boot service command: ${input.command}`);
        },
      });
      return BootService.layer({
        baseDir: stateDir,
        logsDir: stateDir,
        cliVersion: "0.0.0",
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ProcessRunner.ProcessRunner, runner),
            Layer.succeed(HostProcess.Platform, "linux"),
            Layer.succeed(HostProcess.UserId, 1000),
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: homeDir } })),
          ),
        ),
      );
    }),
  );

// An empty home, so no boot service unit installed on this machine is read.
const layerHost = Layer.mergeAll(
  ProcessRunner.layer,
  Layer.effect(
    HostProcess.HomeDirectory,
    Effect.gen(function* () {
      return yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    }),
  ),
  Layer.succeed(HostProcess.Environment, {}),
).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
);

it.effect("doctor --dry-run leaves the data directory and uploads alone", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-doctor-dry-run-" });
    const stateDir = path.join(baseDir, "userdata");
    const attachmentsDir = path.join(stateDir, "attachments");
    const upload = path.join(attachmentsDir, "upload.part");
    yield* fs.makeDirectory(attachmentsDir, { recursive: true });
    yield* fs.writeFileString(upload, "partial upload");
    yield* fs.utimes(upload, 0, 0);
    yield* TestClock.setTime(2 * 60 * 60 * 1_000);
    yield* SqlClient.SqlClient.pipe(
      Effect.flatMap((sql) => sql`CREATE TABLE fixture (id INTEGER)`),
      Effect.provide(NodeSqliteClient.layer({ filename: path.join(stateDir, "statev2.sqlite") })),
    );

    yield* Command.runWith(doctorCommand, { version: "0.0.0" })([
      "--base-dir",
      baseDir,
      "--fix",
      "--dry-run",
    ]).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: {
              T3CODE_PORT: "3773",
              T3CODE_TRACE_FILE: path.join(baseDir, "trace", "trace.ndjson"),
            },
          }),
        ),
      ),
    );

    assert.isTrue(yield* fs.exists(upload));
    assert.deepEqual(yield* fs.readDirectory(baseDir), ["userdata"]);
    assert.deepEqual((yield* fs.readDirectory(stateDir)).toSorted(), [
      "attachments",
      "statev2.sqlite",
    ]);
  }).pipe(Effect.provide(Layer.mergeAll(layerHost, NetService.layer))),
);

it.effect("doctor prints that there is no database as a plain message", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-doctor-empty-" });
    yield* Command.runWith(doctorCommand, { version: "0.0.0" })([
      "--dry-run",
      "--base-dir",
      baseDir,
    ]).pipe(Effect.flip);
    assert.include(
      (yield* TestConsole.errorLines).join("\n"),
      "No existing T3 Code database was found in this data directory.",
    );
  }).pipe(Effect.provide(Layer.mergeAll(layerHost, NetService.layer, TestConsole.layer))),
);

it.effect("doctor distinguishes missing, unreadable and invalid settings files", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-doctor-settings-" });
    const stateDir = path.join(baseDir, "userdata");
    const settingsPath = path.join(stateDir, "settings.json");
    yield* fs.makeDirectory(stateDir, { recursive: true });
    yield* SqlClient.SqlClient.pipe(
      Effect.flatMap((sql) => sql`CREATE TABLE fixture (id INTEGER)`),
      Effect.provide(NodeSqliteClient.layer({ filename: path.join(stateDir, "statev2.sqlite") })),
    );

    const dryRun = Command.runWith(doctorCommand, { version: "0.0.0" })([
      "--base-dir",
      baseDir,
      "--dry-run",
    ]).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: {
              T3CODE_PORT: "3773",
              T3CODE_TRACE_FILE: path.join(baseDir, "trace", "trace.ndjson"),
            },
          }),
        ),
      ),
    );

    yield* dryRun;
    assert.notInclude((yield* TestConsole.logLines).join("\n"), settingsPath);

    // A directory fails to read even when the test runs as root.
    yield* fs.makeDirectory(settingsPath);
    yield* dryRun;
    const unreadable = (yield* TestConsole.logLines).join("\n");
    assert.include(unreadable, `Cannot read settings file (BadResource): ${settingsPath}`);
    assert.notInclude(unreadable, "using default settings");

    yield* fs.remove(settingsPath, { recursive: true });
    yield* fs.writeFileString(settingsPath, `{ "backgroundActivityProfile": "custom" }`);
    yield* dryRun;
    const output = (yield* TestConsole.logLines).join("\n");
    assert.include(output, `Settings file rejected: ${settingsPath}`);
    assert.include(output, "backgroundActivityProfile");
    assert.equal(
      yield* fs.readFileString(settingsPath),
      `{ "backgroundActivityProfile": "custom" }`,
    );
  }).pipe(Effect.provide(Layer.mergeAll(layerHost, NetService.layer, TestConsole.layer))),
);

it.effect(
  "--fix locks the home while the service is paused, names a server that holds it, keeps the V1 database, and --dry-run changes nothing",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-doctor-" });
      const serverRuntimeStatePath = path.join(stateDir, "server-runtime.json");
      const dbPath = path.join(stateDir, "statev2.sqlite");
      yield* fs.writeFileString(dbPath, "");
      const file = yield* fs.stat(dbPath);
      const calls: string[] = [];
      const services =
        yield* Effect.context<Effect.Services<ReturnType<typeof acquireServerOwnership>>>();
      // Stands in for a server launched for the same home, for example over SSH.
      const startServer = Effect.scoped(acquireServerOwnership(serverRuntimeStatePath)).pipe(
        Effect.result,
        Effect.map((result) =>
          calls.push(result._tag === "Success" ? "server started" : result.failure._tag),
        ),
        Effect.provide(services),
      );
      const doctor = (dryRun: boolean) =>
        runDoctor(
          { dbPath, serverRuntimeStatePath },
          { fix: true, dryRun, interactive: false },
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              makeBootServiceLayer(stateDir, calls),
              Layer.succeed(DatabaseMaintenance, {
                inspect: () =>
                  Effect.succeed({
                    databaseBytes: 2000,
                    reclaimableBytes: 1000,
                    file,
                    autoVacuum: 0,
                    legacyDatabaseBytes: 4000,
                    legacyOnlyRecords: { projects: 0, threads: 0 },
                  }),
                compact: () =>
                  startServer.pipe(
                    Effect.map(() => {
                      calls.push("compact");
                      return {
                        beforeBytes: 2000,
                        afterBytes: 1000,
                        deletedEventCount: 1,
                        deletedReceiptCount: 0,
                      };
                    }),
                  ),
                removeLegacyDatabase: () => Effect.sync(() => calls.push("remove legacy")),
              }),
            ),
          ),
        );
      yield* doctor(true);
      assert.deepEqual(calls, []);
      yield* doctor(false);
      yield* startServer;
      assert.deepEqual(calls, [
        "pause",
        "ServerAlreadyRunningError",
        "compact",
        "resume",
        "server started",
      ]);

      calls.length = 0;
      const state = yield* makePersistedServerRuntimeState({
        config: { host: undefined, devUrl: undefined },
        port: 3773,
      });
      const refused = yield* Effect.scoped(
        acquireServerOwnership(serverRuntimeStatePath).pipe(
          Effect.tap((owner) => owner.publish(state)),
          Effect.andThen(doctor(false)),
        ),
      ).pipe(Effect.flip);
      assert.equal(
        refused.message,
        `Stop T3 Code server process ${state.pid}, which the background service did not start, before repairing the database.`,
      );
      assert.deepEqual(calls, ["pause", "resume"]);
    }).pipe(Effect.provide(layerHost)),
);

it.effect(
  "--fix refuses to reclaim before pausing the service when free disk space is insufficient",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-doctor-space-" });
      const dbPath = path.join(stateDir, "statev2.sqlite");
      yield* fs.writeFileString(dbPath, "");
      const file = yield* fs.stat(dbPath);
      const calls: string[] = [];
      const hugeLiveBytes = 1024 ** 5;
      const refused = yield* runDoctor(
        {
          dbPath,
          serverRuntimeStatePath: path.join(stateDir, "server-runtime.json"),
        },
        { fix: true, dryRun: false, interactive: false },
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            makeBootServiceLayer(stateDir, calls),
            Layer.succeed(DatabaseMaintenance, {
              inspect: () =>
                Effect.succeed({
                  databaseBytes: hugeLiveBytes,
                  reclaimableBytes: 0,
                  file,
                  autoVacuum: 0,
                  legacyDatabaseBytes: null,
                  legacyOnlyRecords: null,
                }),
              compact: () =>
                Effect.sync(() => {
                  calls.push("compact");
                  return {
                    beforeBytes: hugeLiveBytes,
                    afterBytes: hugeLiveBytes,
                    deletedEventCount: 0,
                    deletedReceiptCount: 0,
                  };
                }),
              removeLegacyDatabase: () => Effect.void,
            }),
          ),
        ),
        Effect.flip,
      );
      assert.equal(refused._tag, "DatabaseInsufficientSpaceError");
      assert.include(refused.message, "of free disk space in ");
      assert.deepEqual(calls, []);
    }).pipe(Effect.provide(layerHost)),
);
