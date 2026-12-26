import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { updatingTroubleshootingUrl } from "@t3tools/contracts/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestConsole from "effect/testing/TestConsole";
import * as Command from "effect/cli/Command";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { hostShellWord } from "../cli/invocation.ts";
import { servicePreflightCommand, trialUnderLauncher } from "../cli/servicePreflight.ts";
import { databaseMigrationHead } from "../persistence/databaseMigrationHead.ts";
import {
  BUILD_MIGRATION_HEAD,
  checkDatabaseFile,
  LATEST_DEADLINE_BREAKING_MIGRATION_ID,
  migrationManifest,
} from "../persistence/Migrations.ts";

import * as ProcessRunner from "../processRunner.ts";
import { runServicePreflight, runStagedServicePreflight } from "./servicePreflight.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "./serviceProtocol.ts";

// regression: #13239 a stale CLI shadowing the updated one kept "updating" to itself
it.each([1])("blocks legacy launcher protocol %i with exact recovery steps", (launcherProtocol) => {
  const result = runServicePreflight({
    databasePath: "/missing/state.sqlite",
    launcherProtocol,
    version: "9.8.7",
  });

  expect(result).toMatchObject({ status: "blocked", version: "9.8.7" });
  const reason = result.status === "blocked" ? result.reason : "";
  expect(reason).toMatch(new RegExp(`\\b${launcherProtocol}\\b`));
  expect(reason).toMatch(new RegExp(`\\b${SERVICE_LAUNCHER_PROTOCOL}\\b`));
  expect(reason).toContain("curl -fsSL https://t3.codes/install.sh | T3CODE_VERSION=9.8.7 sh");
  expect(reason).toContain("~/.local/bin/t3 service install");
  expect(reason).toContain("t3 --version");
  expect(reason).toContain("which -a t3");
});

// regression: #34502 every installed launcher was protocol 3, so protocol 4 blocked every remote update
it.each([3, SERVICE_LAUNCHER_PROTOCOL])(
  "is ready under launcher protocol %i and reports it back",
  (launcherProtocol) => {
    // A released server accepts a ready result only when it names that server's own protocol.
    expect(
      runServicePreflight({
        databasePath: "/missing/state.sqlite",
        launcherProtocol,
        version: "9.8.7",
      }),
    ).toEqual({ status: "ready", version: "9.8.7", launcherProtocol });
  },
);

const GiB = 1024 ** 3;
const noMemory = { cacheBytes: 0, updateCommand: "t3 update --yes" };
const timedOut = {
  id: "update-1",
  fromVersion: "0.1.16",
  targetVersion: "0.1.17",
  status: "rolled-back",
  reason: "prepared-timeout",
} as const;

// regression: #38526 a launcher that allows 2 minutes rolled back every update that had to migrate
// regression: #59919 a trial on a large database outlasted the launcher's 30 minutes, every retry
it.each([
  [
    "a launcher from before 0.0.46-nightly.20261014.3105",
    "blocked",
    3,
    { launcherVersion: "0.0.46-nightly.20261014.3093" },
  ],
  [
    "the first launcher that allows 30 minutes",
    "ready",
    3,
    { launcherVersion: "0.0.46-nightly.20261014.3105" },
  ],
  ["a rollback after prepared-timeout", "blocked", 4, { lastUpdate: timedOut }],
  [
    "a large database that does not fit in memory",
    "blocked",
    4,
    { liveBytes: 40 * GiB, cacheBytes: 30 * GiB },
  ],
  [
    "a large database that fits in memory",
    "ready",
    4,
    { liveBytes: 40 * GiB, cacheBytes: 48 * GiB },
  ],
] as const)("a trial that migrates after %s is %s", (_, status, launcherProtocol, trial) => {
  const result = runServicePreflight({
    databasePath: "/missing/state.sqlite",
    launcherProtocol,
    trial: { ...noMemory, ...trial },
    version: "9.8.7",
  });

  expect(result.status).toBe(status);
  if (result.status === "blocked") expect(result.reason).toContain("`t3 update --yes`");
});

it.each([
  [
    "an old launcher whose installed service already starts a safe one",
    {
      runningLauncherVersion: "0.1.17-nightly.20261217.6347",
      nextLauncherVersion: "0.1.18-nightly.20261223.6656",
      restartCommand: "t3 service restart --base-dir /home/me/.t3",
    },
    "Run `t3 service restart --base-dir /home/me/.t3`",
    true,
  ],
  [
    "an old launcher whose service would start an old launcher again",
    {
      runningLauncherVersion: "0.1.17-nightly.20261217.6347",
      nextLauncherVersion: "0.1.17-nightly.20261217.6347",
      restartCommand: "t3 service restart --base-dir /home/me/.t3",
    },
    "The running t3@0.1.17-nightly.20261217.6347 service launcher cannot update safely.",
    true,
  ],
  [
    "an unverified running launcher whose installed service starts a safe one",
    {
      runningLauncherVersion: null,
      nextLauncherVersion: "0.1.18-nightly.20261223.6656",
      restartCommand: "t3 service restart",
    },
    "Run `t3 service restart`",
    false,
  ],
  [
    "an unverified running launcher",
    { runningLauncherVersion: null },
    "Could not verify that the running service launcher can update safely.",
    false,
  ],
] as const)("blocks %s with short copy and a More info link", (_, trial, prefix, untilRestart) => {
  const result = runServicePreflight({
    databasePath: "/missing/statev2.sqlite",
    launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
    trial: { ...noMemory, ...trial },
    version: "9.8.7",
  });

  expect(result.status).toBe("blocked");
  if (result.status !== "blocked") return;
  const moreInfo = `More info: ${updatingTroubleshootingUrl("update-refused-old-service-launcher")}`;
  expect(result.reason.startsWith(prefix)).toBe(true);
  // A failed probe can pass on the next try, so clients must keep offering the update.
  expect(result.untilRestart).toBe(untilRestart);
  expect(result.reason).toContain("nothing was changed");
  expect(result.reason.endsWith(moreInfo)).toBe(true);
});

const makeDatabase = Effect.fn("makeDatabase")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const databasePath = path.join(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-preflight-" }),
    "statev2.sqlite",
  );
  const db = new NodeSqlite.DatabaseSync(databasePath);
  db.exec("CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT)");
  db.close();
  return databasePath;
});

/** What the real command prints for a caller with this launcher context and environment. */
const askPreflight = (
  databasePath: string,
  context: string | undefined,
  env: Record<string, string>,
) =>
  Effect.gen(function* () {
    yield* Command.runWith(servicePreflightCommand, { version: "9.8.7" })([
      "--database-path",
      databasePath,
      "--launcher-protocol",
      String(SERVICE_LAUNCHER_PROTOCOL),
    ]);
    return JSON.parse((yield* TestConsole.logLines).join(""));
  }).pipe(
    Effect.provideService(HostProcess.Environment, {
      ...env,
      ...(context === undefined ? {} : { T3_SERVICE_LAUNCHER_CONTEXT: context }),
    }),
    Effect.provide(Layer.fresh(TestConsole.layer)),
  );

it.layer(NodeServices.layer)("service preflight database", (it) => {
  const launcher = { protocol: SERVICE_LAUNCHER_PROTOCOL, childVersion: "0.1.16" };
  // A running launcher outlives updates and keeps its protocol, so only its context tells them apart.
  it.effect.each([
    ["the server, under an older launcher", "ready", launcher, {}],
    [
      "the server, after an older launcher timed out",
      "blocked",
      { ...launcher, update: timedOut },
      {},
    ],
    [
      "the server, after a timeout under a launcher that waits for migrations",
      "ready",
      { ...launcher, update: timedOut, waitsForMigrations: true },
      {},
    ],
    [
      "`t3 update` in a T3 terminal, after an older launcher timed out",
      "ready",
      { ...launcher, update: timedOut },
      { T3CODE_THREAD_ID: "thread-1" },
    ],
    ["`t3 update` in a plain shell", "ready", undefined, {}],
  ] as const)("an update of a small database asked for by %s is %s", ([, status, context, env]) =>
    Effect.gen(function* () {
      const databasePath = yield* makeDatabase();
      expect(
        yield* askPreflight(databasePath, context && JSON.stringify(context), env),
      ).toMatchObject({ status });
    }),
  );

  it.effect.each([
    ["an older launcher's context", true, JSON.stringify(launcher)],
    ["a blank context", false, ""],
    ["a malformed context", false, '{"protocol":4'],
  ] as const)("a caller with %s asks for a trial: %s", ([, expected, context]) =>
    Effect.gen(function* () {
      const trial = yield* trialUnderLauncher("/missing/statev2.sqlite", SERVICE_LAUNCHER_PROTOCOL);
      expect(trial !== undefined).toBe(expected);
    }).pipe(
      Effect.provideService(HostProcess.Environment, { T3_SERVICE_LAUNCHER_CONTEXT: context }),
    ),
  );

  // The steps must back up and update the home the service serves, not the shell's default.
  it.effect.each([
    ["a V1 server in the default home", ".t3", "state.sqlite"],
    ["a V2 server in another home", "t3-work", "statev2.sqlite"],
  ] as const)("the steps for %s name its database and home", ([, directory, file]) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const home = path.resolve("/home/me");
      const baseDir = path.join(home, directory);
      const databasePath = path.join(baseDir, "userdata", file);
      const { reason, version } = yield* askPreflight(
        databasePath,
        JSON.stringify({ ...launcher, update: timedOut }),
        {},
      ).pipe(Effect.provideService(HostProcess.HomeDirectory, home));
      const word = hostShellWord(yield* HostProcess.Platform, baseDir);
      expect(reason).toContain(`copy ${databasePath} and any -wal and -shm files`);
      expect(reason).toContain(`\`t3 update ${version} --yes --base-dir ${word}\``);
    }),
  );

  it.effect.each([
    ["a local update", undefined, { T3_SERVICE_LAUNCHER_CONTEXT: "" }],
    ["the server's request", SERVICE_LAUNCHER_PROTOCOL, undefined],
  ] as const)("the staged preflight of %s gets the right context", ([, protocol, expected]) =>
    Effect.gen(function* () {
      const environments: Array<NodeJS.ProcessEnv | undefined> = [];
      yield* runStagedServicePreflight({
        runner: ProcessRunner.ProcessRunner.of({
          run: ({ env }) =>
            Effect.sync(() => {
              environments.push(env);
              return {
                stdout: JSON.stringify({
                  status: "ready",
                  version: "9.8.7",
                  launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
                }),
                stderr: "",
                code: ChildProcessSpawner.ExitCode(0),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              };
            }),
        }),
        runtime: { versionDir: "/t3", entryPath: "/t3/t3", sentinelPath: "/t3/.install-complete" },
        targetVersion: "9.8.7",
        databasePath: "/missing/statev2.sqlite",
        ...(protocol === undefined ? {} : { launcherProtocol: protocol }),
      });
      expect(environments).toEqual([expected]);
    }),
  );

  it.effect("blocks a database that a newer build migrated", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const databasePath = path.join(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-preflight-" }),
        "state.sqlite",
      );
      const db = new NodeSqlite.DatabaseSync(databasePath);
      db.exec("CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT)");
      const insert = db.prepare("INSERT INTO effect_sql_migrations VALUES (?, ?)");
      for (const [id, name] of migrationManifest) insert.run(id, name);
      const preflight = (target = databasePath) =>
        runServicePreflight({ databasePath: target, launcherProtocol: SERVICE_LAUNCHER_PROTOCOL });

      expect(preflight().status).toBe("ready");
      expect(databaseMigrationHead(databasePath)).toBe(BUILD_MIGRATION_HEAD);
      // Nothing to migrate, so the launcher's deadline is no risk.
      expect(
        runServicePreflight({
          databasePath,
          launcherProtocol: 3,
          trial: { ...noMemory, launcherVersion: "0.0.45", liveBytes: 64 * GiB },
        }).status,
      ).toBe("ready");

      // Only migration 139 is too slow on a large database; the ones after it fit the deadline.
      const largeTrial = (latest: number) => {
        db.prepare("DELETE FROM effect_sql_migrations WHERE migration_id > ?").run(latest);
        return runServicePreflight({
          databasePath,
          launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
          trial: { ...noMemory, liveBytes: 64 * GiB },
        }).status;
      };
      expect(largeTrial(LATEST_DEADLINE_BREAKING_MIGRATION_ID)).toBe("ready");
      expect(largeTrial(LATEST_DEADLINE_BREAKING_MIGRATION_ID - 1)).toBe("blocked");
      for (const [id, name] of migrationManifest.filter(
        ([id]) => id >= LATEST_DEADLINE_BREAKING_MIGRATION_ID,
      )) {
        insert.run(id, name);
      }

      const rename = db.prepare("UPDATE effect_sql_migrations SET name = ? WHERE migration_id = ?");
      const fork = migrationManifest.filter(([id]) => id >= 134 && id <= 137);
      const main = migrationManifest.filter(([id]) => id === 138 || id === 139);
      const indexes = migrationManifest.filter(([id]) => id === 141 || id === 142);
      const imports = migrationManifest.filter(([id]) => id === 140);
      for (const [index, [, name]] of [...main, ...indexes, ...fork, ...imports].entries())
        rename.run(name, 134 + index);
      expect(preflight().status).toBe("ready");
      yield* checkDatabaseFile(databasePath);
      for (const [index, [, name]] of [...main, ...fork, ...imports, ...indexes].entries())
        rename.run(name, 134 + index);
      yield* checkDatabaseFile(databasePath);
      expect(preflight().status).toBe("ready");
      db.exec("DELETE FROM effect_sql_migrations WHERE migration_id = 135");
      expect(preflight().status).toBe("blocked");
      expect((yield* Effect.flip(checkDatabaseFile(databasePath)))._tag).toBe("MigrationError");
      insert.run(135, "UsageQuotaSnapshots");
      expect(preflight().status).toBe("blocked");
      for (const [id, name] of [...fork, ...main]) rename.run(name, id);

      db.prepare("UPDATE effect_sql_migrations SET name = ? WHERE migration_id = ?").run(
        "ForkMigration",
        BUILD_MIGRATION_HEAD,
      );
      const conflict = preflight();
      expect(conflict.status).toBe("blocked");
      expect(conflict.status === "blocked" ? conflict.reason : "").toContain("ForkMigration");
      db.prepare("UPDATE effect_sql_migrations SET name = ? WHERE migration_id = ?").run(
        migrationManifest.at(-1)![1],
        BUILD_MIGRATION_HEAD,
      );

      // Startup reconciles this V2 preview history, so it must not block an update.
      const preview = path.join(path.dirname(databasePath), "preview.sqlite");
      const previewDb = new NodeSqlite.DatabaseSync(preview);
      previewDb.exec(
        "CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT)",
      );
      const insertPreview = previewDb.prepare("INSERT INTO effect_sql_migrations VALUES (?, ?)");
      for (const [id, name] of migrationManifest.filter(([id]) => id < 53)) {
        insertPreview.run(id, name);
      }
      insertPreview.run(53, "PullRequestFilesViewed");
      insertPreview.run(54, "OrchestrationV2");
      insertPreview.run(55, "RemoveRedundantProjectionIndexes");
      previewDb.close();
      expect(preflight(preview).status).toBe("ready");

      const newerId = BUILD_MIGRATION_HEAD + 1;
      insert.run(newerId, "FromNightly");
      db.close();
      const result = preflight();
      expect(result.status).toBe("blocked");
      expect(result.status === "blocked" ? result.reason : "").toContain(`${newerId}_FromNightly`);
      // The first V2 start would import the incompatible state.sqlite above.
      expect(preflight(path.join(path.dirname(databasePath), "statev2.sqlite"))).toEqual(result);
      // Servers report this head, so clients see a database a newer build migrated.
      expect(databaseMigrationHead(databasePath)).toBe(newerId);

      // A database that exists but cannot be read has an unknown history, so it blocks.
      const unreadable = path.join(path.dirname(databasePath), "unreadable.sqlite");
      yield* fs.writeFileString(unreadable, "not a database");
      expect(databaseMigrationHead(unreadable)).toBeUndefined();
      expect(preflight(unreadable).status).toBe("blocked");
      const orphan = path.join(path.dirname(databasePath), "orphan.sqlite");
      yield* fs.writeFileString(orphan + "-wal", "uncheckpointed");
      expect(preflight(orphan).status).toBe("blocked");
      expect(yield* fs.exists(orphan)).toBe(false);
      // A missing database is a fresh install.
      expect(databaseMigrationHead(path.join(path.dirname(databasePath), "missing.sqlite"))).toBe(
        BUILD_MIGRATION_HEAD,
      );
    }),
  );
});
