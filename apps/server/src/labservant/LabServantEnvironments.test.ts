// @effect-diagnostics nodeBuiltinImport:off - The scripted `cp` makes the folder the real one would.
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  isLabServantRefusal,
  type LabServantCapabilities,
  type LabServantSettings as LabServantSettingsValue,
  type LabServantUpdate,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as LabServant from "./LabServant.ts";
import { layerRuntime, layerTest, makeCheckouts, TestSettings } from "./LabServant.testkit.ts";
import * as LabServantCore from "./LabServantCore.ts";
import * as LabServantDevStacks from "./LabServantDevStacks.ts";
import * as LabServantEnvironments from "./LabServantEnvironments.ts";
import * as LabServantExec from "./LabServantExec.ts";
import * as LabServantGit from "./LabServantGit.ts";
import * as LabServantInventory from "./LabServantInventory.ts";
import * as LabServantJobs from "./LabServantJobs.ts";
import * as LabServantSettings from "./LabServantSettings.ts";
import * as LabServantStore from "./LabServantStore.ts";
import * as LabServantSync from "./LabServantSync.ts";
import { databaseName } from "./lib/names.ts";

// Synthetic clients only: ACME is active, GLOBEX and INITECH are commented mappings.
const SOURCE_ENV = [
  "APP_ENV=local",
  "DB_CONNECTION=mysql",
  "DB_HOST=127.0.0.1",
  "DB_PORT=3306",
  "DB_DATABASE=labservant_acme",
  "DB_USERNAME=root",
  "DB_PASSWORD=test-private-password",
  "LABSERVANT_CUSTOMER=ACME",
  "CONFIG_KEY=acme-private-key",
  "#CONFIG_KEY=globex-private-key # GLOBEX",
  "#CONFIG_KEY=initech-private-key # INITECH",
  "",
].join("\n");

const dbConfig = (database: string) =>
  `DB_HOST=127.0.0.1\nDB_PORT=3306\nDB_USERNAME=root\nDB_CONNECTION=mysql\nDB_SOCKET=\nDB_DATABASE=${database}\n`;

const NO_HERD: LabServantCapabilities = {
  platform: "linux",
  herd: false,
  tablePlus: false,
  finder: false,
  mysqlClient: true,
  clone: "reflink",
};

// A fixed inventory keeps the free-space check independent of the test machine's disk.
const FIXED_INVENTORY: LabServantInventory.Inventory = {
  sourceDatabase: "labservant_acme",
  clients: [
    { name: "ACME", database: "labservant_acme", available: true, bytes: 1e6, telemetryBytes: 0 },
    {
      name: "GLOBEX",
      database: "labservant_globex",
      available: true,
      bytes: 2e6,
      telemetryBytes: 5e5,
    },
  ],
  sites: [],
  herd: "unavailable",
  freeBytes: 1e12,
  collectedAt: "2026-11-01T00:00:00.000Z",
};
const fixedInventory: Partial<LabServantInventory.LabServantInventory["Service"]> = {
  collect: () => Effect.succeed(FIXED_INVENTORY),
  invalidate: Effect.void,
};

type Respond = (
  label: string,
  call: LabServantExec.FakeCall,
) => LabServantExec.FakeResult | undefined;

const LABELS = [
  "mysql",
  "git",
  "herd",
  "composer",
  "npm",
  "cp",
  "artisan config:clear",
  "artisan migrate",
  "artisan package:discover",
  "artisan storage:link",
];

/**
 * A scripted host: `mysql` answers like a server with the ACME and GLOBEX copies,
 * Git says the source is clean on master, everything else succeeds quietly.
 * Every SQL statement, batch or interactive, lands in `sql`.
 */
function scriptedHost(respond: Respond = () => undefined) {
  const sql: string[] = [];
  const answer = (label: string, call: LabServantExec.FakeCall): LabServantExec.FakeResult => {
    if (label === "mysql") sql.push(call.input ?? "");
    const custom = respond(label, call);
    if (custom !== undefined) return custom;
    const query = call.input ?? "";
    if (label === "mysql") {
      if (query.startsWith("SHOW DATABASES")) return "labservant_acme\nlabservant_globex\n";
      if (query.includes("SUM(data_length+index_length)"))
        return "labservant_acme\t1000000\t0\nlabservant_globex\t2000000\t500000\n";
      return "";
    }
    if (label === "git") {
      if (call.argv.includes("--is-shallow-repository")) return "false\n";
      if (call.argv.includes("--show-current")) return "master\n";
      return "";
    }
    if (label === "herd") return "[]";
    return "";
  };
  const fake = LabServantExec.makeFake({
    run: Object.fromEntries(
      LABELS.map((label) => [
        label,
        (call: LabServantExec.FakeCall) => Effect.sync(() => answer(label, call)),
      ]),
    ),
    spawn: {
      // The copy's interactive sessions: statements are recorded, each marker is echoed.
      mysql: ({ input, stdout }) =>
        input.pipe(
          Stream.splitLines,
          Stream.runForEach((line) => {
            const marker = /^SELECT '(__t3_lsm_\d+__)';$/.exec(line);
            return marker === null
              ? Effect.sync(() => {
                  sql.push(line);
                })
              : stdout(`${marker[1]}\n`);
          }),
          Effect.as(0),
        ),
    },
  });
  return { fake, sql };
}

const drops = (sql: ReadonlyArray<string>) =>
  sql.filter((query) => query.startsWith("DROP DATABASE"));
const creates = (sql: ReadonlyArray<string>) =>
  sql.filter((query) => query.startsWith("CREATE DATABASE"));

/** The source folders LS Manager's inventory reads: client folders, built assets, .env.testing. */
const prepareSource = Effect.fn("test.prepareSource")(function* (sourcePath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const client of ["Acme", "Globex", "Initech"])
    yield* fileSystem.makeDirectory(path.join(sourcePath, "app/Customers", client), {
      recursive: true,
    });
  yield* fileSystem.makeDirectory(path.join(sourcePath, "public/build"), { recursive: true });
  yield* fileSystem.writeFileString(path.join(sourcePath, "public/build/manifest.json"), "{}");
  yield* fileSystem.writeFileString(
    path.join(sourcePath, ".env.testing"),
    SOURCE_ENV.replace("DB_DATABASE=labservant_acme", "DB_DATABASE=labservant_testing").replace(
      "APP_ENV=local",
      "APP_ENV=testing",
    ),
  );
});

/** A ready environment with its checkout, marker and both .env files, as LS Manager's fixture. */
const writeEnvironment = Effect.fn("test.writeEnvironment")(function* (
  root: string,
  extra: Partial<LabServantStore.StoredEnvironment> = {},
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const id = extra.id ?? "test-owned-id";
  const name = extra.name ?? "labservant.amsterdam";
  const database = databaseName(name, id);
  const env: LabServantStore.StoredEnvironment = {
    id,
    name,
    path: path.join(root, name),
    client: "ACME",
    database,
    testDatabase: `${database}_test`,
    ownedDatabases: [database, `${database}_test`],
    status: "ready",
    createdAt: "2026-11-01T00:00:00.000Z",
    linked: false,
    sourceDatabase: "labservant_acme",
    ...extra,
  };
  yield* fileSystem.makeDirectory(env.path, { recursive: true });
  yield* fileSystem.writeFileString(
    path.join(env.path, ".ls-manager.json"),
    JSON.stringify({ id }),
  );
  yield* fileSystem.writeFileString(path.join(env.path, ".env"), dbConfig(env.database));
  yield* fileSystem.writeFileString(
    path.join(env.path, ".env.testing"),
    dbConfig(env.testDatabase),
  );
  return env;
});

interface Harness {
  readonly env: LabServantStore.StoredEnvironment;
  readonly sql: ReadonlyArray<string>;
  readonly calls: ReadonlyArray<LabServantExec.FakeCall>;
  readonly checkouts: Effect.Success<ReturnType<typeof makeCheckouts>>;
  readonly environments: LabServantEnvironments.LabServantEnvironments["Service"];
  readonly inventory: LabServantInventory.LabServantInventory["Service"];
  readonly store: LabServantStore.LabServantStore["Service"];
  readonly jobs: LabServantJobs.LabServantJobs["Service"];
  /** Waits for the job and returns its detail, step output included. */
  readonly settle: (job: {
    readonly id: string;
  }) => Effect.Effect<
    Effect.Success<ReturnType<LabServantJobs.LabServantJobs["Service"]["detail"]>>
  >;
}

interface HarnessOptions {
  readonly respond?: Respond;
  readonly git?: Partial<LabServantGit.LabServantGit["Service"]>;
  readonly dev?: Partial<LabServantDevStacks.LabServantDevStacks["Service"]>;
  /** Replaces the real inventory (which measures the test machine's disk). */
  readonly inventory?: Partial<LabServantInventory.LabServantInventory["Service"]>;
  readonly prefs?: Partial<LabServantSettingsValue>;
  /** Called once the folders exist, before the harness runs. */
  readonly setup?: (
    checkouts: Effect.Success<ReturnType<typeof makeCheckouts>>,
  ) => Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path>;
}

/**
 * The environments service over a scripted host, mocked Git and dev stacks, and a
 * Linux machine without Herd, with one ready environment already recorded.
 */
const withEnvironments = <A, E>(
  body: (harness: Harness) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
  options: HarnessOptions = {},
) =>
  Effect.gen(function* () {
    const checkouts = yield* makeCheckouts(SOURCE_ENV);
    yield* prepareSource(checkouts.sourcePath);
    if (options.setup !== undefined) yield* options.setup(checkouts);
    const { fake, sql } = scriptedHost(options.respond);
    const layer = LabServantEnvironments.layer.pipe(
      Layer.provideMerge(LabServantSync.layer),
      Layer.provideMerge(
        options.inventory === undefined
          ? LabServantInventory.layer
          : Layer.mock(LabServantInventory.LabServantInventory)(options.inventory),
      ),
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.mock(LabServantGit.LabServantGit)({
            restoreGenerated: () => Effect.succeed([]),
            ...options.git,
          }),
          Layer.mock(LabServantDevStacks.LabServantDevStacks)({
            running: () => Effect.succeed(false),
            external: Effect.succeed({}),
            stopExternalIn: () => Effect.succeed([]),
            ...options.dev,
          }),
          Layer.mock(LabServantSettings.LabServantSettings)({
            capabilities: Effect.succeed(NO_HERD),
          }),
        ),
      ),
      Layer.provideMerge(layerRuntime({ home: checkouts.home, exec: fake.layer })),
    );
    return yield* Effect.gen(function* () {
      const core = yield* LabServantCore.LabServantCore;
      const store = yield* LabServantStore.LabServantStore;
      const jobs = yield* LabServantJobs.LabServantJobs;
      const environments = yield* LabServantEnvironments.LabServantEnvironments;
      const inventory = yield* LabServantInventory.LabServantInventory;
      yield* core.activate({
        enabled: true,
        sourcePath: checkouts.sourcePath,
        root: checkouts.root,
        prefs: { ...DEFAULT_SERVER_SETTINGS.labservant, enabled: true, ...options.prefs },
      });
      yield* store.acquire;
      const env = yield* writeEnvironment(checkouts.root);
      yield* store.commit({ environments: [env.id] }, (state) => {
        state.environments.push(env);
      });
      const settle = (job: { readonly id: string }) =>
        jobs
          .wait(job.id, "1 hour")
          .pipe(Effect.andThen(jobs.detail(job.id, { output: true })), Effect.orDie);
      return yield* body({
        env,
        sql,
        calls: fake.calls,
        checkouts,
        environments,
        inventory,
        store,
        jobs,
        settle,
      });
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

const refusalOf = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => (isLabServantRefusal(error) ? error.reason : String(error))),
  );

const fileExists = (target: string) =>
  FileSystem.FileSystem.pipe(Effect.flatMap((fileSystem) => fileSystem.exists(target)));
const readFile = (target: string) =>
  FileSystem.FileSystem.pipe(Effect.flatMap((fileSystem) => fileSystem.readFileString(target)));

describe("LabServantEnvironments removal", () => {
  it.effect("deletes exactly its owned databases and checkout, preserving the source", () =>
    withEnvironments(({ env, sql, checkouts, environments, settle }) =>
      Effect.gen(function* () {
        const job = yield* settle(yield* environments.remove(env.id, env.name));
        expect(job.status).toBe("done");
        expect(env.status).toBe("removed");
        expect(drops(sql)).toEqual([
          `DROP DATABASE IF EXISTS \`${env.database}\``,
          `DROP DATABASE IF EXISTS \`${env.testDatabase}\``,
        ]);
        expect(yield* fileExists(env.path)).toBe(false);
        expect(yield* fileExists(checkouts.sourcePath)).toBe(true);
        // Without Herd the site step explains itself instead of failing.
        expect(job.steps[0]?.output).toContain("Herd isn't available");
        expect(job.steps[2]?.output).toBe("None running.\n");
      }),
    ),
  );

  it.effect("refuses a client database injected into the ownership records", () =>
    withEnvironments(({ env, sql, environments, settle }) =>
      Effect.gen(function* () {
        env.ownedDatabases = [env.database, "labservant_acme"];
        const job = yield* settle(yield* environments.remove(env.id, env.name));
        expect(job.status).toBe("failed");
        // Checked before any drop, so even the owned database stays.
        expect(drops(sql)).toEqual([]);
        expect(job.steps[1]?.output).toContain("labservant_acme");
        expect(yield* fileExists(env.path)).toBe(true);
        expect(env.status).toBe("failed");
      }),
    ),
  );

  it.effect(
    "removes a setup that never got a folder or databases, stopping its dev stack first",
    () => {
      let running = true;
      const stopped: string[] = [];
      return withEnvironments(
        ({ env, sql, environments, settle }) =>
          Effect.gen(function* () {
            const fileSystem = yield* FileSystem.FileSystem;
            yield* fileSystem.remove(env.path, { recursive: true });
            env.status = "failed";
            env.ownedDatabases = [];
            const job = yield* settle(yield* environments.remove(env.id, env.name));
            expect(job.status).toBe("done");
            expect(job.steps[0]?.message).toBe("Stop the dev stack");
            expect(stopped).toEqual([env.id]);
            expect(env.status).toBe("removed");
            expect(drops(sql)).toEqual([]);
          }),
        {
          dev: {
            running: () => Effect.sync(() => running),
            stop: (id) =>
              Effect.sync(() => {
                stopped.push(id);
                running = false;
              }),
          },
        },
      );
    },
  );

  it.effect("stops vite or artisan started outside LabServant before deleting the checkout", () => {
    const asked: string[] = [];
    return withEnvironments(
      ({ env, environments, settle }) =>
        Effect.gen(function* () {
          const job = yield* settle(yield* environments.remove(env.id, env.name));
          expect(job.status).toBe("done");
          expect(asked).toEqual([env.path]);
          expect(job.steps[2]?.output).toBe("7 npm run dev\n");
          expect(yield* fileExists(env.path)).toBe(false);
        }),
      {
        dev: {
          stopExternalIn: (target) =>
            Effect.sync(() => {
              asked.push(target);
              return [{ pid: 7, command: "npm run dev", cwd: target }];
            }),
        },
      },
    );
  });

  it.effect.skipIf(process.getuid?.() === 0)(
    "keeps the ownership marker when a delete fails halfway, so Remove can be retried",
    () =>
      withEnvironments(({ env, environments, settle }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const locked = `${env.path}/node_modules/.vite`;
          yield* fileSystem.makeDirectory(`${locked}/deps`, { recursive: true });
          yield* fileSystem.writeFileString(`${locked}/deps/chunk.js`, "");
          yield* fileSystem.chmod(locked, 0o500);
          const failed = yield* settle(yield* environments.remove(env.id, env.name));
          yield* fileSystem.chmod(locked, 0o700);
          expect(failed.status).toBe("failed");
          expect(failed.error).toContain(`Couldn't delete ${env.path}`);
          expect(failed.error).not.toContain("moved or redirected");
          expect(yield* readFile(`${env.path}/.ls-manager.json`)).toContain(env.id);

          const retried = yield* settle(yield* environments.remove(env.id, env.name));
          expect(retried.status).toBe("done");
          expect(env.status).toBe("removed");
          expect(yield* fileExists(env.path)).toBe(false);
        }),
      ),
  );

  it.effect("refuses a symlink redirect and an incorrect confirmation", () =>
    withEnvironments(({ env, checkouts, environments, calls }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        expect(yield* refusalOf(environments.remove(env.id, "wrong"))).toBe("confirm-mismatch");
        yield* fileSystem.remove(env.path, { recursive: true });
        yield* fileSystem.symlink(checkouts.sourcePath, env.path);
        expect(yield* refusalOf(environments.remove(env.id, env.name))).toBe("redirected-path");
        expect(calls.filter((call) => call.argv[0] === "mysql")).toEqual([]);
      }),
    ),
  );
});

describe("LabServantEnvironments configuration checks", () => {
  it.effect("refuses to touch databases after the checkout was pointed at another database", () =>
    withEnvironments(
      ({ env, sql, calls, environments, settle }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.writeFileString(
            `${env.path}/.env.testing`,
            dbConfig("labservant_acme"),
          );
          expect(yield* refusalOf(environments.resetTests(env.id, env.name))).toBe(
            "database-config-changed",
          );
          expect(calls.some((call) => call.argv[0] === "composer")).toBe(false);

          yield* fileSystem.writeFileString(`${env.path}/.env`, dbConfig("labservant_acme"));
          const job = yield* settle(
            yield* environments.switchClient(env.id, { client: "GLOBEX", confirm: env.name }),
          );
          expect(job.status).toBe("failed");
          expect(job.error).toContain("database settings were changed");
          expect(creates(sql)).toEqual([]);
          expect(drops(sql)).toEqual([]);
        }),
      { inventory: fixedInventory },
    ),
  );

  it.effect("a failed command keeps the environment usable and redacts credentials", () =>
    withEnvironments(
      ({ env, environments, settle }) =>
        Effect.gen(function* () {
          const job = yield* settle(yield* environments.resetTests(env.id, env.name));
          expect(job.status).toBe("failed");
          expect(job.error).toContain("composer failed (1)");
          expect(job.error).not.toContain("test-private-password");
          expect(job.error).not.toContain("acme-private-key");
          expect(job.steps[0]?.output).not.toContain("test-private-password");
          expect(env.status).toBe("ready");
        }),
      {
        respond: (label) =>
          label === "composer"
            ? {
                exitCode: 1,
                output:
                  "SQLSTATE: access denied for test-private-password and CONFIG acme-private-key",
              }
            : undefined,
      },
    ),
  );
});

describe("LabServantEnvironments client switch", () => {
  it.effect("replaces only the owned application database and keeps tests isolated", () =>
    withEnvironments(
      ({ env, sql, environments, settle }) =>
        Effect.gen(function* () {
          const previous = env.database;
          const job = yield* settle(
            yield* environments.switchClient(env.id, { client: "GLOBEX", confirm: env.name }),
          );
          expect(job.error).toBeUndefined();
          expect(job.status).toBe("done");
          expect(env.client).toBe("GLOBEX");
          expect(env.sourceDatabase).toBe("labservant_globex");
          // The copy lands in a temporary schema, then moves back to the fixed name.
          const temporary = creates(sql)
            .map((query) => /`([^`]+)`/.exec(query)?.[1])
            .find((name) => name !== previous);
          assert.isDefined(temporary);
          expect(env.database).toBe(previous);
          expect(drops(sql)).toEqual([
            `DROP DATABASE IF EXISTS \`${previous}\``,
            `DROP DATABASE IF EXISTS \`${temporary}\``,
          ]);
          expect([...env.ownedDatabases].sort()).toEqual([previous, `${previous}_test`].sort());
          const appEnv = yield* readFile(`${env.path}/.env`);
          const testEnv = yield* readFile(`${env.path}/.env.testing`);
          expect(appEnv).toContain(`DB_DATABASE="${env.database}"`);
          expect(appEnv).toContain(`CONFIG_KEY="globex-private-key"`);
          expect(testEnv).toContain(`DB_DATABASE="${env.testDatabase}"`);
          expect(yield* fileExists(`${env.path}/.env.lsm-backup`)).toBe(false);
          expect(env.pendingDatabase).toBeUndefined();
        }),
      { inventory: fixedInventory },
    ),
  );

  it.effect("a failed switch restores the configuration and removes its new database", () =>
    withEnvironments(
      ({ env, sql, environments, settle }) =>
        Effect.gen(function* () {
          const before = yield* readFile(`${env.path}/.env`);
          const previous = env.database;
          const job = yield* settle(
            yield* environments.switchClient(env.id, { client: "GLOBEX", confirm: env.name }),
          );
          expect(job.status).toBe("failed");
          expect(job.summary).toContain("previous configuration and database were restored");
          expect(job.steps.at(-1)).toMatchObject({
            message: "Roll back the database change",
            status: "done",
          });
          expect(yield* readFile(`${env.path}/.env`)).toBe(before);
          expect(env.database).toBe(previous);
          expect(env.client).toBe("ACME");
          expect(env.pendingDatabase).toBeUndefined();
          expect(drops(sql)).toHaveLength(1);
          expect(drops(sql)[0]).not.toContain(`\`${previous}\``);
          expect(env.ownedDatabases).toEqual([previous, `${previous}_test`]);
        }),
      {
        inventory: fixedInventory,
        respond: (label) =>
          label === "artisan migrate" ? { exitCode: 1, output: "boom" } : undefined,
      },
    ),
  );
});

const tableListing = (query: string) =>
  query.startsWith("SELECT table_name FROM")
    ? /table_schema='([^']+)'$/.exec(query)?.[1]
    : undefined;

describe("LabServantEnvironments stable database", () => {
  it.effect("moves a suffixed database to the fixed name with one rename", () => {
    let moved = false;
    const renames: string[] = [];
    return withEnvironments(
      ({ env, sql, environments, settle }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const stable = env.database;
          const old = `${stable}_abc123`;
          env.database = old;
          env.ownedDatabases = [old, env.testDatabase];
          yield* fileSystem.writeFileString(`${env.path}/.env`, dbConfig(old));
          const job = yield* settle(yield* environments.stableDatabase(env.id));
          expect(job.error).toBeUndefined();
          expect(job.status).toBe("done");
          expect(env.database).toBe(stable);
          expect(renames).toEqual([
            `SET SESSION lock_wait_timeout=10;\nRENAME TABLE \`${old}\`.\`users\` TO \`${stable}\`.\`users\`, \`${old}\`.\`roles\` TO \`${stable}\`.\`roles\``,
          ]);
          expect(drops(sql)).toEqual([`DROP DATABASE IF EXISTS \`${old}\``]);
          expect([...env.ownedDatabases].sort()).toEqual([stable, env.testDatabase].sort());
          expect(yield* readFile(`${env.path}/.env`)).toContain(`DB_DATABASE="${stable}"`);
          expect(yield* refusalOf(environments.stableDatabase(env.id))).toBe("already-current");
        }),
      {
        respond: (label, call) => {
          const query = call.input ?? "";
          if (label !== "mysql") return undefined;
          if (query.includes("RENAME TABLE")) {
            moved = true;
            renames.push(query);
            return "";
          }
          const schema = tableListing(query);
          if (schema !== undefined)
            return schema.endsWith("_abc123") === moved ? "" : "users\nroles\n";
          return undefined;
        },
      },
    );
  });

  it.effect("an interrupted move after the rename is recorded and a retry finishes it", () => {
    let moved = false;
    let failClear = true;
    return withEnvironments(
      ({ env, sql, environments, settle }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const stable = env.database;
          const old = `${stable}_abc123`;
          env.database = old;
          env.ownedDatabases = [old, env.testDatabase];
          yield* fileSystem.writeFileString(`${env.path}/.env`, dbConfig(old));
          const failed = yield* settle(yield* environments.stableDatabase(env.id));
          expect(failed.status).toBe("failed");
          expect(env.movingFrom).toBe(old);
          expect(drops(sql)).toEqual([]);
          expect(
            yield* refusalOf(
              environments.switchClient(env.id, { client: "GLOBEX", confirm: env.name }),
            ),
          ).toBe("rename-unfinished");
          failClear = false;
          const retry = yield* settle(yield* environments.stableDatabase(env.id));
          expect(retry.error).toBeUndefined();
          expect(env.database).toBe(stable);
          expect(env.movingFrom).toBeUndefined();
          expect(drops(sql)).toEqual([`DROP DATABASE IF EXISTS \`${old}\``]);
          expect(yield* readFile(`${env.path}/.env`)).toContain(`DB_DATABASE="${stable}"`);
        }),
      {
        respond: (label, call) => {
          const query = call.input ?? "";
          if (label === "artisan config:clear" && failClear && moved)
            return { exitCode: 1, output: "boom" };
          if (label !== "mysql") return undefined;
          if (query.includes("RENAME TABLE")) {
            moved = true;
            return "";
          }
          if (query.includes("information_schema.schemata")) return moved ? "1\n" : "0\n";
          const schema = tableListing(query);
          if (schema !== undefined) return schema.endsWith("_abc123") === moved ? "" : "users\n";
          return undefined;
        },
      },
    );
  });

  it.effect("refuses when the fixed name already holds tables", () =>
    withEnvironments(
      ({ env, sql, environments, settle }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const old = `${env.database}_abc123`;
          env.database = old;
          env.ownedDatabases = [old, env.testDatabase];
          yield* fileSystem.writeFileString(`${env.path}/.env`, dbConfig(old));
          const job = yield* settle(yield* environments.stableDatabase(env.id));
          expect(job.status).toBe("failed");
          expect(job.steps[0]?.output).toContain("already contains tables");
          expect(env.database).toBe(old);
          expect(drops(sql)).toEqual([]);
          expect(sql.some((query) => query.includes("RENAME TABLE"))).toBe(false);
        }),
      {
        respond: (label, call) => {
          const query = call.input ?? "";
          if (label !== "mysql") return undefined;
          if (query.includes("information_schema.schemata")) return "1\n";
          if (tableListing(query) !== undefined) return "users\n";
          return undefined;
        },
      },
    ),
  );
});

describe("LabServantEnvironments stable database with a running dev stack", () => {
  it.effect("stops the stack for the move and starts it again after a clean failure", () => {
    const events: string[] = [];
    const restarted = Promise.withResolvers<void>();
    return withEnvironments(
      ({ env, environments, settle }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const old = `${env.database}_abc123`;
          env.database = old;
          env.ownedDatabases = [old, env.testDatabase];
          yield* fileSystem.writeFileString(`${env.path}/.env`, dbConfig(old));
          const job = yield* settle(yield* environments.stableDatabase(env.id));
          expect(job.status).toBe("failed");
          expect(env.movingFrom).toBeUndefined();
          yield* Effect.promise(() => restarted.promise);
          expect(events).toEqual([`stop ${env.id}`, `start ${env.id}`]);
        }),
      {
        dev: {
          running: () => Effect.succeed(true),
          stop: (id) => Effect.sync(() => void events.push(`stop ${id}`)),
          start: (id) =>
            Effect.sync(() => {
              events.push(`start ${id}`);
              restarted.resolve();
            }),
        },
        respond: (label, call) => {
          const query = call.input ?? "";
          if (label !== "mysql") return undefined;
          if (query.includes("information_schema.schemata")) return "1\n";
          if (tableListing(query) !== undefined) return "users\n";
          return undefined;
        },
      },
    );
  });
});

describe("LabServantEnvironments sweep", () => {
  it.effect("drops only idle leftover isolated test databases", () =>
    withEnvironments(
      ({ sql, environments }) =>
        Effect.gen(function* () {
          expect(yield* environments.sweepIsolatedTestDatabases).toEqual([
            "labservant_isolated_test_aaaaaaaaaaaaaaaa",
          ]);
          // An empty schema may be a run that is just starting; it goes on the next sweep.
          expect(yield* environments.sweepIsolatedTestDatabases).toEqual([
            "labservant_isolated_test_aaaaaaaaaaaaaaaa",
            "labservant_isolated_test_dddddddddddddddd",
          ]);
          expect(
            drops(sql).every(
              (query) =>
                query.includes("labservant_isolated_test_") &&
                !query.includes("cccc") &&
                !query.includes("bbbb") &&
                !query.includes("custom"),
            ),
          ).toBe(true);
        }),
      {
        respond: (label, call) => {
          const query = call.input ?? "";
          if (label !== "mysql") return undefined;
          if (query.includes("labservant_isolated_test_%"))
            return [
              "labservant_isolated_test_aaaaaaaaaaaaaaaa\t442\t1",
              "labservant_isolated_test_bbbbbbbbbbbbbbbb\t442\t0",
              "labservant_isolated_test_cccccccccccccccc\t442\t1",
              "labservant_isolated_test_dddddddddddddddd\t0\t0",
              "labservant_isolated_test_custom\t3\t1",
            ].join("\n");
          if (query.includes("processlist"))
            return "labservant_isolated_test_cccccccccccccccc\nlabservant_acme\n";
          return undefined;
        },
      },
    ),
  );
});

describe("LabServantEnvironments creation", () => {
  it.effect("a dirty source is refused before any record, folder or job is created", () =>
    withEnvironments(
      ({ checkouts, environments, store }) =>
        Effect.gen(function* () {
          const before = (yield* store.read).environments.length;
          expect(yield* refusalOf(environments.create({ name: "delft", client: "ACME" }))).toBe(
            "dirty-checkout",
          );
          const state = yield* store.read;
          expect(state.environments.length).toBe(before);
          expect(state.jobs).toEqual([]);
          expect(yield* fileExists(`${checkouts.root}/labservant.delft`)).toBe(false);
        }),
      {
        respond: (label, call) =>
          label === "git" && call.argv[1] === "status" ? " M app/Models/User.php\n" : undefined,
      },
    ),
  );

  it.effect("lists clients with a local database first and reports Herd as unavailable", () =>
    withEnvironments(({ inventory }) =>
      Effect.gen(function* () {
        const current = yield* inventory.collect(true);
        expect(current.clients).toEqual([
          {
            name: "ACME",
            database: "labservant_acme",
            available: true,
            bytes: 1e6,
            telemetryBytes: 0,
          },
          {
            name: "GLOBEX",
            database: "labservant_globex",
            available: true,
            bytes: 2e6,
            telemetryBytes: 5e5,
          },
          {
            name: "INITECH",
            database: "labservant_initech",
            available: false,
            bytes: 0,
            telemetryBytes: 0,
          },
        ]);
        expect(current.sourceDatabase).toBe("labservant_acme");
        expect(current.herd).toBe("unavailable");
        expect(current.sites).toEqual([]);
        expect(yield* inventory.suggestName).toMatch(/^labservant\./);
      }),
    ),
  );

  it.effect("refuses clients without a local database", () =>
    withEnvironments(({ environments, store }) =>
      Effect.gen(function* () {
        // INITECH has a mapping and a folder but no database on this server.
        expect(yield* refusalOf(environments.create({ name: "delft", client: "INITECH" }))).toBe(
          "client-unavailable",
        );
        expect((yield* store.read).jobs).toEqual([]);
      }),
    ),
  );

  it.effect("two requests for the same free name create one environment", () =>
    withEnvironments(({ environments, store, jobs }) =>
      Effect.gen(function* () {
        const outcomes = yield* Effect.all(
          [
            environments.create({ name: "delft", client: "GLOBEX" }).pipe(Effect.exit),
            environments.create({ name: "delft", client: "GLOBEX" }).pipe(Effect.exit),
          ],
          { concurrency: 2 },
        );
        expect(outcomes.filter(Exit.isSuccess)).toHaveLength(1);
        const refused = outcomes.find(Exit.isFailure);
        const error =
          refused === undefined ? undefined : Option.getOrUndefined(Exit.findErrorOption(refused));
        expect(isLabServantRefusal(error) ? error.reason : error).toBe("name-taken");
        yield* jobs.awaitIdle;
        expect(
          (yield* store.read).environments.filter((env) => env.name === "labservant.delft"),
        ).toHaveLength(1);
      }),
    ),
  );

  it.effect("sets up a checkout in resumable steps and skips Herd on machines without it", () => {
    const clones: string[] = [];
    let failMigrate = true;
    return withEnvironments(
      ({ sql, environments, store, settle, checkouts }) =>
        Effect.gen(function* () {
          const first = yield* settle(
            yield* environments.create({ name: "delft", client: "GLOBEX", profile: "development" }),
          );
          expect(first.status).toBe("failed");
          const env = (yield* store.read).environments.find(
            (candidate) => candidate.name === "labservant.delft",
          );
          assert.isDefined(env);
          expect(env.status).toBe("failed");
          expect(yield* environments.recovery(env)).toMatchObject({ action: "resume" });

          failMigrate = false;
          const resumed = yield* settle(yield* environments.resume(env.id));
          expect(resumed.error).toBeUndefined();
          expect(resumed.status).toBe("done");
          expect(env.status).toBe("ready");
          expect(env.setup?.complete).toBe(true);
          expect(env.linked).toBe(false);
          expect(resumed.steps.find((step) => step.message.includes("Herd"))?.output ?? "").toBe(
            "",
          );
          expect(
            first.steps.find((step) => step.message === "Register the HTTPS site in Herd")?.output,
          ).toBe(LabServantEnvironments.HERD_UNAVAILABLE_MESSAGE);
          // The resume skipped every step that had finished: one clone, one pair of databases.
          expect(clones).toEqual([`${checkouts.root}/labservant.delft/.checkout`]);
          expect(creates(sql)).toEqual([
            `CREATE DATABASE \`${env.database}\` CHARACTER SET utf8mb3 COLLATE utf8mb3_general_ci`,
            `CREATE DATABASE \`${env.testDatabase}\` CHARACTER SET utf8mb3 COLLATE utf8mb3_general_ci`,
          ]);
          expect(env.ownedDatabases).toEqual([env.database, env.testDatabase]);
          expect(yield* readFile(`${env.path}/.ls-manager.json`)).toContain(env.id);
          expect(yield* fileExists(`${env.path}/.checkout`)).toBe(false);
          expect(yield* fileExists(`${env.path}/public/build/manifest.json`)).toBe(true);
          const appEnv = yield* readFile(`${env.path}/.env`);
          expect(appEnv).toContain(`DB_DATABASE="${env.database}"`);
          expect(appEnv).toContain(`CONFIG_KEY="globex-private-key"`);
          expect(yield* readFile(`${env.path}/.git/info/exclude`)).toContain(".ls-manager.json");
        }),
      {
        inventory: fixedInventory,
        git: {
          clone: ({ target }) =>
            Effect.gen(function* () {
              const fileSystem = yield* FileSystem.FileSystem;
              clones.push(target);
              for (const dir of [".git/info", "vendor/composer"])
                yield* fileSystem.makeDirectory(`${target}/${dir}`, { recursive: true });
              yield* fileSystem.writeFileString(`${target}/.git/HEAD`, "ref: refs/heads/master\n");
              yield* fileSystem.writeFileString(`${target}/vendor/composer/installed.json`, "{}");
              yield* fileSystem.writeFileString(`${target}/vendor/autoload.php`, "<?php\n");
              yield* fileSystem.writeFileString(`${target}/package-lock.json`, "{}");
            }).pipe(Effect.orDie, Effect.provide(NodeServices.layer)),
        },
        setup: (checkouts) =>
          FileSystem.FileSystem.pipe(
            Effect.flatMap((fileSystem) =>
              fileSystem.writeFileString(`${checkouts.sourcePath}/package-lock.json`, "{}"),
            ),
          ),
        respond: (label, call) => {
          if (label === "artisan migrate" && failMigrate) return { exitCode: 1, output: "boom" };
          // The node_modules clone: make the folder the real `cp` would.
          if (label === "cp") {
            NodeFS.mkdirSync(call.argv.at(-1)!, { recursive: true });
            return "";
          }
          return undefined;
        },
      },
    );
  });
});

// ── Repairs on start, through the facade ──

/** Turns LabServant on over `state` and returns once repairs ran and it is ready. */
const enableWith = Effect.fn("test.enableWith")(function* (
  checkouts: Effect.Success<ReturnType<typeof makeCheckouts>>,
) {
  const labservant = yield* LabServant.LabServant;
  const settings = yield* TestSettings;
  const updates = yield* Queue.unbounded<LabServantUpdate>();
  yield* labservant.changes.pipe(
    Stream.runForEach((update) => Queue.offer(updates, update)),
    Effect.forkScoped,
  );
  yield* settings.set({
    enabled: true,
    sourcePath: checkouts.sourcePath,
    environmentsRoot: checkouts.root,
  });
  while (true) {
    const update = yield* Queue.take(updates);
    if (update._tag === "snapshot" && update.snapshot.enabled) {
      expect(update.snapshot.configured).toEqual({ ok: true });
      return;
    }
  }
});

const withRepairs = <A, E>(
  environments: (
    root: string,
  ) => Effect.Effect<
    ReadonlyArray<LabServantStore.StoredEnvironment>,
    PlatformError.PlatformError,
    FileSystem.FileSystem | Path.Path
  >,
  body: (input: {
    readonly sql: ReadonlyArray<string>;
    readonly store: LabServantStore.LabServantStore["Service"];
    readonly environments: LabServantEnvironments.LabServantEnvironments["Service"];
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const checkouts = yield* makeCheckouts(SOURCE_ENV);
    yield* prepareSource(checkouts.sourcePath);
    const records = yield* environments(checkouts.root);
    yield* fileSystem.makeDirectory(`${checkouts.stateDir}/labservant`, { recursive: true });
    yield* fileSystem.writeFileString(
      `${checkouts.stateDir}/labservant/state.json`,
      JSON.stringify({ version: 4, environments: records, jobs: [] }),
    );
    const { fake, sql } = scriptedHost();
    return yield* Effect.gen(function* () {
      yield* enableWith(checkouts);
      return yield* body({
        sql,
        store: yield* LabServantStore.LabServantStore,
        environments: yield* LabServantEnvironments.LabServantEnvironments,
      });
    }).pipe(Effect.provide(layerTest({ home: checkouts.home, exec: fake.layer })));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

/** A record left mid-swap: .env points at the pending copy, the backup at the original. */
const midSwap = Effect.fn("test.midSwap")(function* (
  root: string,
  extra: Partial<LabServantStore.StoredEnvironment> = {},
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const env = yield* writeEnvironment(root, extra);
  const pending = `${env.database}_abc123`;
  env.ownedDatabases.push(pending);
  env.pendingDatabase = pending;
  yield* fileSystem.writeFileString(`${env.path}/.env.lsm-backup`, dbConfig(env.database));
  yield* fileSystem.writeFileString(`${env.path}/.env`, dbConfig(pending));
  return env;
});

describe("LabServantEnvironments repairs", () => {
  it.effect("an interrupted database swap is rolled back when LabServant starts", () => {
    let pending = "";
    let original = "";
    let path = "";
    return withRepairs(
      (root) =>
        midSwap(root).pipe(
          Effect.tap((env) =>
            Effect.sync(() => {
              pending = env.pendingDatabase!;
              original = env.database;
              path = env.path;
            }),
          ),
          Effect.map((env) => [env]),
        ),
      ({ sql, store }) =>
        Effect.gen(function* () {
          const record = (yield* store.read).environments[0]!;
          expect(record.pendingDatabase).toBeUndefined();
          expect(record.database).toBe(original);
          expect(record.ownedDatabases).not.toContain(pending);
          expect(yield* readFile(`${path}/.env`)).toContain(`DB_DATABASE=${original}`);
          expect(drops(sql)).toEqual([`DROP DATABASE IF EXISTS \`${pending}\``]);
          expect(yield* fileExists(`${path}/.env.lsm-backup`)).toBe(false);
        }),
    );
  });

  it.effect("never repairs a quarantined imported record or one that fails validation", () =>
    withRepairs(
      (root) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const imported = yield* midSwap(root, {
            id: "imported-id",
            name: "labservant.ghent",
            quarantine: { reason: "marker-mismatch", at: "2026-11-01T00:00:00.000Z" },
          });
          const tampered = yield* midSwap(root, { id: "tampered-id", name: "labservant.kyoto" });
          yield* fileSystem.writeFileString(
            `${tampered.path}/.ls-manager.json`,
            JSON.stringify({ id: "someone-else" }),
          );
          return [imported, tampered];
        }),
      ({ sql, store, environments }) =>
        Effect.gen(function* () {
          const [imported, tampered] = (yield* store.read).environments;
          assert.isDefined(imported);
          assert.isDefined(tampered);
          expect(drops(sql)).toEqual([]);
          for (const env of [imported, tampered]) {
            expect(env.pendingDatabase).toBeDefined();
            expect(yield* fileExists(`${env.path}/.env.lsm-backup`)).toBe(true);
            expect(yield* readFile(`${env.path}/.env`)).toContain(env.pendingDatabase!);
          }
          expect(tampered.quarantine?.reason).toBe("marker-mismatch");
          // The repair itself refuses a quarantined record, whoever calls it.
          expect(yield* refusalOf(environments.repairPendingDatabase(imported))).toBe(
            "redirected-path",
          );
          expect(drops(sql)).toEqual([]);
        }),
    ),
  );
});
