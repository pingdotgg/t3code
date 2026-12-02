import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  isLabServantRefusal,
  type LabServantAction,
  type LabServantActionResult,
  type LabServantError,
  type LabServantJobDetail,
  type LabServantRefusal,
  type LabServantUpdate,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as LabServant from "./LabServant.ts";
import { layerTest, makeCheckouts, TestSettings } from "./LabServant.testkit.ts";
import * as LabServantExec from "./LabServantExec.ts";
import * as LabServantJobs from "./LabServantJobs.ts";
import * as LabServantMaintenance from "./LabServantMaintenance.ts";
import type * as LabServantStore from "./LabServantStore.ts";
import { databaseName } from "./lib/names.ts";

const SOURCE_ENV = [
  "APP_ENV=local",
  "DB_CONNECTION=mysql",
  "DB_HOST=127.0.0.1",
  "DB_PORT=3306",
  "DB_DATABASE=labservant_acme",
  "DB_USERNAME=root",
  "DB_PASSWORD=hunter22-secret",
  "",
].join("\n");

const dbConfig = (database: string) =>
  `DB_CONNECTION=mysql\nDB_HOST=127.0.0.1\nDB_PORT=3306\nDB_USERNAME=root\nDB_DATABASE=${database}\n`;

const ARTISAN_COMMANDS = ["migrate", "migrate:fresh", "route:list", "about", "test"];

const WEB: LabServant.LabServantCaller = { _tag: "web" };
const CLI: LabServant.LabServantCaller = { _tag: "client", fullAccess: true };

interface Controls {
  failAppMigration: boolean;
  failTestMigration: boolean;
  testOutput: string;
  loginOutput: string;
}

const ok = Effect.succeed("");

/** Git runs for real where a test needs it (dump autoload restores committed vendor files). */
const realGit: LabServantExec.FakeRun = (call) =>
  Effect.service(LabServantExec.LabServantExec).pipe(
    Effect.flatMap((exec) => exec.run(call.argv, { cwd: call.cwd })),
    Effect.catchTags({
      LabServantCommandError: (error) =>
        Effect.succeed({ exitCode: error.exitCode ?? 1, output: error.output }),
    }),
    Effect.provide(LabServantExec.layer.pipe(Layer.provide(NodeServices.layer))),
    Effect.orDie,
  );

/** Scripted answers for every command maintenance runs; `controls` changes them mid-test. */
const makeExec = (controls: Controls, extra: LabServantExec.FakeScript["run"] = {}) =>
  LabServantExec.makeFake({
    run: {
      "artisan list": () =>
        Effect.succeed(JSON.stringify({ commands: ARTISAN_COMMANDS.map((name) => ({ name })) })),
      "artisan config:clear": () => ok,
      "artisan migrate:fresh": () => ok,
      "artisan route:list": () => ok,
      "artisan migrate": (call) => {
        const testing = call.argv.includes("--env=testing");
        if (testing ? controls.failTestMigration : controls.failAppMigration)
          return Effect.succeed({ exitCode: 1, output: "SQLSTATE[42S01]: table already exists" });
        return Effect.succeed("Running migrations.\n a ... DONE\n");
      },
      "artisan test": () => Effect.succeed(controls.testOutput),
      "artisan tests:changed": () => ok,
      "artisan labservant:login:signed": () => Effect.succeed(controls.loginOutput),
      composer: () => ok,
      ...extra,
    },
  });

/** An environment whose checkout, marker, databases and .env files all check out. */
const ownedEnvironment = Effect.fn("test.ownedEnvironment")(function* (root: string, city: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const name = `labservant.${city}`;
  const id = `id-${city}`;
  const envPath = path.join(root, name);
  const database = databaseName(name, id);
  const testDatabase = databaseName(name, id, "_test");
  yield* fileSystem.makeDirectory(envPath, { recursive: true });
  yield* fileSystem.writeFileString(path.join(envPath, ".ls-manager.json"), JSON.stringify({ id }));
  yield* fileSystem.writeFileString(path.join(envPath, ".env"), dbConfig(database));
  yield* fileSystem.writeFileString(path.join(envPath, ".env.testing"), dbConfig(testDatabase));
  return {
    id,
    name,
    path: envPath,
    client: "ACME",
    database,
    testDatabase,
    ownedDatabases: [database, testDatabase],
    status: "ready",
    createdAt: "2026-11-01T00:00:00.000Z",
    linked: true,
    sourceDatabase: "labservant_acme",
  } satisfies LabServantStore.StoredEnvironment;
});

interface Harness {
  readonly env: LabServantStore.StoredEnvironment;
  readonly sourcePath: string;
  readonly root: string;
  readonly fake: LabServantExec.FakeExec;
  readonly controls: Controls;
  readonly act: (
    action: LabServantAction,
    caller?: LabServant.LabServantCaller,
  ) => Effect.Effect<LabServantActionResult, LabServantError>;
  readonly maintenance: LabServantMaintenance.LabServantMaintenance["Service"];
  /** Waits for the job to end and returns its detail. */
  readonly finished: (
    result: LabServantActionResult,
  ) => Effect.Effect<LabServantJobDetail, LabServantRefusal>;
  /** Commands of one kind (`artisan test`, `composer`) in the order they ran. */
  readonly calls: (label: string) => ReadonlyArray<LabServantExec.FakeCall>;
}

/** LabServant turned on over a temp source checkout with one ready environment, `amsterdam`. */
const withMaintenance = <A, E>(
  body: (harness: Harness) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
  setup: (
    root: string,
  ) => Effect.Effect<
    ReadonlyArray<LabServantStore.StoredEnvironment>,
    PlatformError.PlatformError,
    FileSystem.FileSystem | Path.Path
  > = () => Effect.succeed([]),
  commands: LabServantExec.FakeScript["run"] = {},
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const checkouts = yield* makeCheckouts(SOURCE_ENV);
    yield* fileSystem.writeFileString(
      path.join(checkouts.sourcePath, ".env.testing"),
      SOURCE_ENV.replace("DB_DATABASE=labservant_acme", "DB_DATABASE=labservant_testing"),
    );
    const env = yield* ownedEnvironment(checkouts.root, "amsterdam");
    const extra = yield* setup(checkouts.root);
    yield* fileSystem.makeDirectory(path.join(checkouts.stateDir, "labservant"), {
      recursive: true,
    });
    yield* fileSystem.writeFileString(
      path.join(checkouts.stateDir, "labservant", "state.json"),
      JSON.stringify({ version: 4, environments: [env, ...extra], jobs: [] }),
    );
    const controls: Controls = {
      failAppMigration: false,
      failTestMigration: false,
      testOutput: "  Tests:    1 passed (1 assertions)\n",
      loginOutput: "Login link: https://amsterdam.test/login/signed?signature=abc\n",
    };
    const fake = makeExec(controls, commands);
    return yield* Effect.gen(function* () {
      const labservant = yield* LabServant.LabServant;
      const jobs = yield* LabServantJobs.LabServantJobs;
      const maintenance = yield* LabServantMaintenance.LabServantMaintenance;
      const updates = yield* Queue.unbounded<LabServantUpdate>();
      yield* labservant.changes.pipe(
        Stream.runForEach((update) => Queue.offer(updates, update)),
        Effect.forkScoped,
      );
      yield* (yield* TestSettings).set({
        enabled: true,
        sourcePath: checkouts.sourcePath,
        environmentsRoot: checkouts.root,
      });
      while (true) {
        const update = yield* Queue.take(updates);
        if (update._tag === "snapshot" && update.snapshot.enabled) break;
      }
      return yield* body({
        env,
        sourcePath: checkouts.sourcePath,
        root: checkouts.root,
        fake,
        controls,
        maintenance,
        act: (action, caller = WEB) => labservant.act(action, caller),
        finished: (result) =>
          result._tag === "job"
            ? jobs.awaitIdle.pipe(Effect.andThen(jobs.detail(result.job.id)))
            : Effect.die(`expected a job, got ${result._tag}`),
        calls: (label) =>
          fake.calls.filter((call) => LabServantExec.commandLabel(call.argv) === label),
      });
    }).pipe(Effect.provide(layerTest({ home: checkouts.home, exec: fake.layer })));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

const refusalOf = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => (isLabServantRefusal(error) ? error.reason : String(error))),
  );

describe("LabServantMaintenance", () => {
  it.effect("tests need a filter and never run against the application database", () =>
    withMaintenance(({ env, sourcePath, act, calls }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        expect(yield* refusalOf(act({ _tag: "test", target: env.id }))).toBe(
          "test-filter-required",
        );
        expect(yield* refusalOf(act({ _tag: "test", target: env.id, filter: "  " }))).toBe(
          "test-filter-required",
        );
        expect(
          yield* refusalOf(act({ _tag: "test", target: env.id, path: "tests/../.env.php" })),
        ).toBe("test-filter-required");
        yield* fileSystem.writeFileString(path.join(sourcePath, ".env.testing"), SOURCE_ENV);
        expect(yield* refusalOf(act({ _tag: "test", target: "source", filter: "UserTest" }))).toBe(
          "separate-test-database",
        );
        yield* fileSystem.writeFileString(
          path.join(env.path, ".env.testing"),
          dbConfig(env.database),
        );
        expect(yield* refusalOf(act({ _tag: "test", target: env.id, filter: "UserTest" }))).toBe(
          "database-config-changed",
        );
        expect(calls("artisan test")).toEqual([]);
      }),
    ),
  );

  it.effect(
    "a named test file must exist in the checkout, so Pest cannot fall back to impact analysis",
    () =>
      withMaintenance(({ env, act, calls, finished, controls }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const file = "tests/Unit/NewTest.php";
          expect(yield* refusalOf(act({ _tag: "test", target: env.id, path: file }))).toBe(
            "test-file-missing",
          );
          expect(calls("artisan test")).toEqual([]);

          yield* fileSystem.makeDirectory(path.join(env.path, "tests/Unit"), { recursive: true });
          yield* fileSystem.writeFileString(path.join(env.path, file), "<?php\n");
          const job = yield* finished(yield* act({ _tag: "test", target: env.id, path: file }));
          expect(job).toMatchObject({ status: "done", summary: "1 passed (1 assertions)" });
          const [run] = calls("artisan test");
          expect(run?.argv.slice(-3)).toEqual(["test", "--compact", file]);
          expect(run?.env.APP_ENV).toBe("testing");
          expect(run?.cwd).toBe(env.path);

          controls.testOutput = "INFO  No tests found.\n";
          const none = yield* finished(
            yield* act({ _tag: "test", target: env.id, filter: "Missing" }),
          );
          expect(none.status).toBe("failed");
          expect(none.error).toContain("No tests matched this filter");
          expect(calls("artisan test").at(-1)?.argv.at(-1)).toBe("--filter=Missing");
        }),
      ),
  );

  it.effect(
    "migrate migrates the test database too, and a failure there is stated in the summary",
    () =>
      withMaintenance(({ env, act, fake, finished, controls }) =>
        Effect.gen(function* () {
          const migrate = {
            _tag: "environment.routine",
            target: env.id,
            routine: "migrate",
          } as const;
          const testMigrations = () =>
            fake.calls.filter(
              (call) => call.argv.includes("migrate") && call.argv.includes("--env=testing"),
            );

          const done = yield* finished(yield* act(migrate));
          expect(done.status).toBe("done");
          expect(done.summary).toBe("1 migration applied · test database migrated");
          expect(done.interruptible).toBe(false);
          expect(testMigrations()).toHaveLength(1);
          expect(testMigrations()[0]!.env.APP_ENV).toBe("testing");
          // Cached configuration would make the testing migration hit the application database.
          const before = fake.calls[fake.calls.indexOf(testMigrations()[0]!) - 1];
          expect(before?.argv).toContain("config:clear");

          controls.failTestMigration = true;
          const failed = yield* finished(yield* act(migrate));
          expect(failed.status).toBe("done");
          expect(
            failed.steps.find((step) => step.message === "Migrate the test database")?.status,
          ).toBe("failed");
          expect(failed.summary).toContain(
            "WARNING: the test database was NOT migrated (artisan migrate failed (1)",
          );
          expect(failed.summary).toContain(
            `t3 labservant env amsterdam reset-tests --confirm ${env.name}`,
          );
        }),
      ),
  );

  it.effect(
    "the test database is not migrated when the application migration fails or .env.testing points elsewhere",
    () =>
      withMaintenance(({ env, act, fake, finished, controls }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const migrate = {
            _tag: "environment.routine",
            target: env.id,
            routine: "migrate",
          } as const;
          const testMigrations = () =>
            fake.calls.filter(
              (call) => call.argv.includes("migrate") && call.argv.includes("--env=testing"),
            );
          controls.failAppMigration = true;
          expect((yield* finished(yield* act(migrate))).status).toBe("failed");
          expect(testMigrations()).toEqual([]);

          controls.failAppMigration = false;
          yield* fileSystem.writeFileString(
            path.join(env.path, ".env.testing"),
            dbConfig(env.database),
          );
          const second = yield* finished(yield* act(migrate));
          expect(second.status).toBe("done");
          expect(second.summary).toContain(
            "WARNING: the test database was NOT migrated (labservant.amsterdam: The checkout's database settings were changed outside LabServant",
          );
          expect(testMigrations()).toEqual([]);
        }),
      ),
  );

  it.effect(
    "destructive artisan commands need the environment name and composer runs only project scripts",
    () =>
      withMaintenance(({ env, act, maintenance, finished }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const artisan = (args: string, confirm?: string): LabServantAction => ({
            _tag: "artisan",
            target: env.id,
            args,
            ...(confirm === undefined ? {} : { confirm }),
          });
          const composer = (script: string, confirm?: string): LabServantAction => ({
            _tag: "composer",
            target: env.id,
            script,
            ...(confirm === undefined ? {} : { confirm }),
          });
          expect(yield* refusalOf(act(artisan("--env=testing migrate:fresh")))).toBe(
            "confirm-mismatch",
          );
          // The service checks the name too, whoever calls it.
          expect(yield* refusalOf(maintenance.artisan(env.id, { args: "migrate:fresh" }))).toBe(
            "confirm-mismatch",
          );
          // Symfony abbreviations would slip past the data-discarding check.
          expect(yield* refusalOf(act(artisan("migrate:fr")))).toBe("unknown-artisan-command");
          expect(yield* refusalOf(act(artisan('bad "quote')))).toBe("invalid-command");

          yield* fileSystem.writeFileString(
            path.join(env.path, "composer.json"),
            JSON.stringify({
              scripts: { pint: "pint", "fresh-db": "x", "post-autoload-dump": "x" },
            }),
          );
          expect(yield* maintenance.composerScripts(env.id)).toEqual(["pint", "fresh-db"]);
          expect(yield* refusalOf(act(composer("install")))).toBe("project-scripts-only");
          expect(yield* refusalOf(act(composer("post-autoload-dump")))).toBe(
            "project-scripts-only",
          );
          expect(yield* refusalOf(act(composer("fresh-db")))).toBe("confirm-mismatch");
          expect(yield* refusalOf(maintenance.composer(env.id, { script: "fresh-db" }))).toBe(
            "confirm-mismatch",
          );

          // The page may run them by name; an outside client can't (A1).
          const wipe = artisan("php artisan migrate:fresh --seed", env.name);
          expect(yield* refusalOf(act(wipe, CLI))).toBe("approval-unavailable");
          expect(yield* refusalOf(act(composer("fresh-db", env.name), CLI))).toBe(
            "approval-unavailable",
          );
          const wiped = yield* finished(yield* act(wipe));
          expect(wiped).toMatchObject({
            status: "done",
            title: "php artisan migrate:fresh --seed · amsterdam",
          });
          expect((yield* finished(yield* act(composer("fresh-db", env.name)))).status).toBe("done");
          expect((yield* finished(yield* act(composer("run-script pint"), CLI))).status).toBe(
            "done",
          );
          // After `--` the arguments belong to the script, not to Composer.
          expect((yield* finished(yield* act(composer("pint -- -d"), CLI))).status).toBe("done");
          expect((yield* finished(yield* act(artisan("route:list"), CLI))).status).toBe("done");
        }),
      ),
  );

  it.effect("checkout actions stay in the checkout", () =>
    withMaintenance(
      ({ env, act, fake, finished, maintenance, sourcePath }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* fileSystem.writeFileString(
            path.join(env.path, "composer.json"),
            JSON.stringify({ scripts: { pint: "pint" } }),
          );
          // Composer's working-directory option would run another project's scripts.
          for (const script of [
            "pint -d /tmp",
            "pint --working-dir=/tmp",
            "-d/tmp pint",
            "pint -d../x",
            "pint -vd/tmp",
            "pint --working-dir /tmp",
          ])
            expect(yield* refusalOf(act({ _tag: "composer", target: env.id, script }))).toBe(
              "project-scripts-only",
            );

          const listed = yield* finished(
            yield* act({ _tag: "artisan", target: env.id, args: "route:list" }),
          );
          expect(listed.status).toBe("done");
          // A checkout redirected through a symlink is refused before any command runs.
          // The read-only Git refresh after each job runs in the background, so it isn't counted.
          const actionCalls = () => fake.calls.filter((call) => call.argv[0] !== "git");
          const before = actionCalls().length;
          const oslo = {
            _tag: "environment.routine",
            target: "id-oslo",
            routine: "clear-config",
          } as const;
          expect(yield* refusalOf(act(oslo))).toBe("redirected-path");
          expect(
            yield* refusalOf(act({ _tag: "artisan", target: "id-oslo", args: "route:list" })),
          ).toBe("redirected-path");
          expect(yield* refusalOf(maintenance.toggles("id-oslo"))).toBe("redirected-path");
          expect(actionCalls().length).toBe(before);
          expect(actionCalls().every((call) => call.cwd === env.path)).toBe(true);

          // The source's .env is the developer's own; LabServant only edits managed checkouts.
          const sourceEnv = yield* fileSystem.readFileString(path.join(sourcePath, ".env"));
          expect(
            yield* refusalOf(
              act({
                _tag: "environment.setToggle",
                target: "source",
                name: "telescope",
                enabled: true,
              }),
            ),
          ).toBe("invalid-input");
          expect(yield* refusalOf(act({ _tag: "environment.syncEnv", target: "source" }))).toBe(
            "invalid-input",
          );
          expect(yield* fileSystem.readFileString(path.join(sourcePath, ".env"))).toBe(sourceEnv);
        }),
      (root) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const real = path.join(root, "elsewhere");
          yield* fileSystem.makeDirectory(real);
          yield* fileSystem.writeFileString(
            path.join(real, ".ls-manager.json"),
            JSON.stringify({ id: "id-oslo" }),
          );
          yield* fileSystem.writeFileString(path.join(real, ".env"), "TELESCOPE_ENABLED=true\n");
          yield* fileSystem.symlink(real, path.join(root, "labservant.oslo"));
          const oslo = {
            id: "id-oslo",
            name: "labservant.oslo",
            path: path.join(root, "labservant.oslo"),
            client: "ACME",
            database: databaseName("labservant.oslo", "id-oslo"),
            testDatabase: databaseName("labservant.oslo", "id-oslo", "_test"),
            ownedDatabases: [],
            status: "ready",
            createdAt: "2026-11-01T00:00:00.000Z",
            linked: true,
            sourceDatabase: "labservant_acme",
          } satisfies LabServantStore.StoredEnvironment;
          return [oslo];
        }),
    ),
  );

  it.effect("toggles and .env drift change only the environment's own .env", () =>
    withMaintenance(({ env, act, maintenance, fake }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dotEnv = path.join(env.path, ".env");
        expect(yield* maintenance.toggles(env.id)).toEqual({ telescope: false, debugbar: false });
        yield* act({
          _tag: "environment.setToggle",
          target: env.id,
          name: "telescope",
          enabled: true,
        });
        expect(yield* maintenance.toggles(env.id)).toEqual({ telescope: true, debugbar: false });
        expect(fake.calls.at(-1)?.argv).toContain("config:clear");

        yield* fileSystem.writeFileString(
          path.join(env.path, ".env.example"),
          `${dbConfig("example")}MAIL_HOST=mailpit\nQUEUE=sync\nTELESCOPE_ENABLED=false\n`,
        );
        expect(yield* maintenance.envDrift(env.id)).toEqual(["MAIL_HOST", "QUEUE"]);
        yield* act({ _tag: "environment.syncEnv", target: env.id });
        expect(yield* maintenance.envDrift(env.id)).toEqual([]);
        const synced = yield* fileSystem.readFileString(dotEnv);
        expect(synced).toContain('MAIL_HOST="mailpit"');
        expect(synced).toContain(`DB_DATABASE=${env.database}`);
        expect(synced).toContain('TELESCOPE_ENABLED="true"');

        // An example key that would point the checkout at another database is never copied.
        yield* fileSystem.writeFileString(
          path.join(env.path, ".env.example"),
          `${dbConfig("example")}DATABASE_URL=mysql://root@127.0.0.1/labservant_acme\n`,
        );
        expect(yield* refusalOf(act({ _tag: "environment.syncEnv", target: env.id }))).toBe(
          "database-config-changed",
        );
        expect(yield* fileSystem.readFileString(dotEnv)).toBe(synced);
      }),
    ),
  );

  it.effect(
    "dump autoload regenerates the autoloader and puts composer's rewrites of committed vendor files back",
    () => {
      const vendorFile = "vendor/composer/autoload_static.php";
      return withMaintenance(
        ({ env, act, finished }) =>
          Effect.gen(function* () {
            const fileSystem = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const git = (...args: ReadonlyArray<string>) =>
              realGit({ argv: ["git", ...args], cwd: env.path, env: {} }, () => Effect.void);
            yield* fileSystem.makeDirectory(path.join(env.path, "vendor/composer"), {
              recursive: true,
            });
            yield* fileSystem.writeFileString(path.join(env.path, vendorFile), "committed\n");
            yield* git("init", "--quiet", "--initial-branch=master");
            yield* git("add", vendorFile);
            yield* git(
              "-c",
              "user.name=LabServant Test",
              "-c",
              "user.email=test@example.invalid",
              "commit",
              "--quiet",
              "-m",
              "vendor",
            );

            const job = yield* finished(
              yield* act({ _tag: "environment.routine", target: env.id, routine: "dump-autoload" }),
            );
            expect(job.error).toBeUndefined();
            expect(job.status).toBe("done");
            expect(job.summary).toBe("Autoload regenerated; committed vendor files kept clean");
            expect(yield* fileSystem.readFileString(path.join(env.path, vendorFile))).toBe(
              "committed\n",
            );
          }),
        () => Effect.succeed([]),
        {
          git: realGit,
          composer: (call) =>
            call.argv[1] === "dump-autoload"
              ? Effect.gen(function* () {
                  const fileSystem = yield* FileSystem.FileSystem;
                  const path = yield* Path.Path;
                  yield* fileSystem.writeFileString(
                    path.join(call.cwd, vendorFile),
                    "regenerated with absolute paths\n",
                  );
                  return "Generated optimized autoload files";
                }).pipe(Effect.provide(NodeServices.layer), Effect.orDie)
              : ok,
          "artisan package:discover": () => ok,
        },
      );
    },
  );

  it.effect("tasks run with their environment, and the login link comes from artisan", () =>
    withMaintenance(({ env, sourcePath, act, calls, finished, maintenance, controls }) =>
      Effect.gen(function* () {
        expect(maintenance.tasks.map((task) => task.id)).toContain("migrate-status");
        expect(Object.keys(maintenance.tasks[0]!).sort()).toEqual([
          "description",
          "group",
          "id",
          "label",
        ]);
        expect(yield* refusalOf(act({ _tag: "task", target: env.id, taskId: "nope" }))).toBe(
          "not-found",
        );
        yield* finished(yield* act({ _tag: "task", target: env.id, taskId: "test-tia" }));
        expect(calls("composer").at(-1)).toMatchObject({
          argv: ["composer", "test-tia"],
          env: { APP_ENV: "testing" },
        });
        const changed = yield* finished(
          yield* act({ _tag: "task", target: env.id, taskId: "tests-changed" }),
        );
        expect(changed.status).toBe("done");
        expect(calls("artisan tests:changed").at(-1)?.argv).toContain("--env=testing");

        expect(yield* act({ _tag: "loginLink", environmentId: env.id })).toEqual({
          _tag: "url",
          url: "https://amsterdam.test/login/signed?signature=abc",
        });
        expect(yield* act({ _tag: "loginLink", environmentId: "source" })).toEqual({
          _tag: "url",
          url: "https://amsterdam.test/login/signed?signature=abc",
        });
        expect(calls("artisan labservant:login:signed").at(-1)?.cwd).toBe(sourcePath);
        controls.loginOutput = "Something else\n";
        expect(yield* refusalOf(act({ _tag: "loginLink", environmentId: env.id }))).toContain(
          "LabServantCommandError",
        );
      }),
    ),
  );

  it("summarizes test, tool and migration output", () => {
    const { summarizeOutput } = LabServantMaintenance;
    expect(summarizeOutput("\x1b[32m  Tests:    3 failed, 52 passed (58 assertions)\n")).toBe(
      "3 failed, 52 passed (58 assertions)",
    );
    expect(summarizeOutput("INFO  Nothing to migrate.")).toBe("Nothing to migrate");
    expect(summarizeOutput("Running migrations.\n a ... DONE\n b ... DONE")).toBe(
      "2 migrations applied",
    );
    expect(summarizeOutput(" [OK] No errors\n")).toBe("[OK] No errors");
    expect(summarizeOutput("  PASS   ... pint\n  12 files, 2 style issues fixed\n")).toBe(
      "12 files, 2 style issues fixed",
    );
    expect(summarizeOutput("plain output")).toBeUndefined();
  });
});
