import type { LabServantError } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as LabServantCore from "./LabServantCore.ts";
import * as LabServantExec from "./LabServantExec.ts";
import * as LabServantGit from "./LabServantGit.ts";
import type { JobContext, LabServantJobError } from "./LabServantJobs.ts";
import type { StoredEnvironment } from "./LabServantStore.ts";
import { cloneTree } from "./lib/fsclone.ts";
import { shortName } from "./lib/names.ts";
import { stripAnsi } from "./lib/redaction.ts";

/**
 * Keeps a checkout's dependencies, caches and databases in line after it moves,
 * and owns the test database's prepare, migrate and rebuild. Used by Git actions,
 * commit tests and environment jobs.
 */
export class LabServantSync extends Context.Service<
  LabServantSync,
  {
    /**
     * After the checkout moved from `before`: refresh autoload, frontend packages and
     * caches as the changed files need, and migrate when asked. `always` runs every
     * step even after a stop (cleanup).
     */
    readonly syncAfterChange: (
      env: StoredEnvironment,
      ctx: JobContext,
      before: string,
      options: { readonly migrate: boolean; readonly always?: boolean },
    ) => Effect.Effect<void, LabServantJobError>;
    /** Migrates the environment's own test database; refuses when .env.testing points elsewhere. */
    readonly migrateTestDatabase: (
      env: StoredEnvironment,
      output?: (chunk: string) => Effect.Effect<void>,
    ) => Effect.Effect<string, LabServantError>;
    /**
     * An optional step that migrates the test database. Returns the text for the job
     * summary, which says plainly when the test database was not migrated.
     */
    readonly migrateTestsStep: (
      env: StoredEnvironment,
      ctx: JobContext,
    ) => Effect.Effect<string, LabServantJobError>;
    /** `composer test-prepare-database` against the owned test database. */
    readonly prepareTestDatabase: (
      env: StoredEnvironment,
      output?: (chunk: string) => Effect.Effect<void>,
    ) => Effect.Effect<string, LabServantError>;
    /** A step that rebuilds the test database from scratch for the checkout's schema. */
    readonly rebuildTestDatabase: (
      env: StoredEnvironment,
      ctx: JobContext,
      options?: { readonly always?: boolean },
    ) => Effect.Effect<void, LabServantJobError>;
  }
>()("t3/labservant/LabServantSync") {}

const PHP_PREFIXES = ["vendor/", "composer.", "app/Providers", "config/"];

const make = Effect.gen(function* () {
  const core = yield* LabServantCore.LabServantCore;
  const exec = yield* LabServantExec.LabServantExec;
  const git = yield* LabServantGit.LabServantGit;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;

  const migrateTestDatabase = Effect.fn("LabServantSync.migrateTestDatabase")(function* (
    env: StoredEnvironment,
    output?: (chunk: string) => Effect.Effect<void>,
  ) {
    yield* core.assertTestDatabase(env);
    // Cached configuration would ignore .env.testing and migrate the application database again.
    yield* exec.artisan(env.path, ["config:clear"]);
    return yield* exec.artisan(env.path, ["migrate", "--force", "--env=testing"], {
      appEnv: "testing",
      ...(output === undefined ? {} : { onOutput: output }),
    });
  });

  const migrateTestsStep = Effect.fn("LabServantSync.migrateTestsStep")(function* (
    env: StoredEnvironment,
    ctx: JobContext,
  ) {
    let migrated = false;
    let reason = "";
    yield* ctx.step(
      "Migrate the test database",
      (step) =>
        migrateTestDatabase(env, step.output).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              migrated = true;
            }),
          ),
          Effect.tapError((error) =>
            Effect.sync(() => {
              reason = exec.redactor.scrub(stripAnsi(error.message)).split("\n")[0]!.slice(0, 200);
            }),
          ),
        ),
      { optional: true },
    );
    const city = shortName(env.name);
    return migrated
      ? "test database migrated"
      : `WARNING: the test database was NOT migrated (${reason || "see the failed step"}); tests may run on an old schema. Reset it with t3 labservant env ${city} reset-tests --confirm ${env.name}`;
  });

  const prepareTestDatabase = Effect.fn("LabServantSync.prepareTestDatabase")(function* (
    env: StoredEnvironment,
    output?: (chunk: string) => Effect.Effect<void>,
  ) {
    yield* core.ownedPath(env);
    yield* core.assertTestDatabase(env);
    yield* exec.artisan(env.path, ["config:clear"]);
    return yield* exec.run(["composer", "test-prepare-database"], {
      cwd: env.path,
      env: { APP_ENV: "testing" },
      ...(output === undefined ? {} : { onOutput: output }),
    });
  });

  const rebuildTestDatabase = Effect.fn("LabServantSync.rebuildTestDatabase")(function* (
    env: StoredEnvironment,
    ctx: JobContext,
    options: { readonly always?: boolean } = {},
  ) {
    yield* ctx.step(
      "Rebuild the test database",
      (step) => prepareTestDatabase(env, step.output),
      options.always === undefined ? {} : { always: options.always },
    );
  });

  const sameLockFile = (source: string, checkout: string) =>
    Effect.all([
      fileSystem.readFile(path.join(source, "package-lock.json")),
      fileSystem.readFile(path.join(checkout, "package-lock.json")),
    ]).pipe(
      Effect.map(([a, b]) => a.length === b.length && a.every((byte, index) => byte === b[index])),
      Effect.orElseSucceed(() => false),
    );

  const syncAfterChange = Effect.fn("LabServantSync.syncAfterChange")(function* (
    env: StoredEnvironment,
    ctx: JobContext,
    before: string,
    options: { readonly migrate: boolean; readonly always?: boolean },
  ) {
    yield* core.assertApplicationDatabase(env);
    const after = yield* git.headOf(env.path);
    const files = yield* git.changedBetween(env.path, before, after);
    if (files.length === 0) {
      yield* ctx.summary("Already up to date");
      return;
    }
    const php = files.some((file) => PHP_PREFIXES.some((prefix) => file.startsWith(prefix)));
    const npm = files.includes("package-lock.json");
    const migrations = files.filter((file) => file.startsWith("database/migrations/")).length;
    const step = options.always === undefined ? {} : { always: options.always };
    if (php) {
      yield* ctx.step(
        "Regenerate Composer autoload files",
        (handle) =>
          exec.run(["composer", "dump-autoload", "--no-interaction", "--no-scripts"], {
            cwd: env.path,
            env: { APP_ENV: "local" },
            onOutput: handle.output,
          }),
        step,
      );
      yield* ctx.step(
        "Discover PHP packages",
        () => exec.artisan(env.path, ["package:discover"]),
        step,
      );
      yield* git.restoreGenerated(env.path);
    }
    if (npm) {
      const { sourcePath } = yield* core.context;
      yield* ctx.step(
        "Update frontend dependencies",
        (handle) =>
          Effect.gen(function* () {
            if (yield* sameLockFile(sourcePath, env.path)) {
              const modules = path.join(env.path, "node_modules");
              yield* fileSystem
                .remove(modules, { recursive: true, force: true })
                .pipe(Effect.ignore);
              yield* cloneTree(
                { exec, fileSystem },
                path.join(sourcePath, "node_modules"),
                modules,
                platform,
              );
              return "Cloned node_modules from the source.";
            }
            return yield* exec.run(["npm", "ci", "--no-audit", "--no-fund"], {
              cwd: env.path,
              onOutput: handle.output,
            });
          }),
        step,
      );
    }
    yield* ctx.step(
      "Clear configuration and view caches",
      () =>
        exec
          .artisan(env.path, ["config:clear"])
          .pipe(Effect.andThen(exec.artisan(env.path, ["view:clear"]).pipe(Effect.ignore))),
      step,
    );
    let tests = "";
    if (migrations > 0 && options.migrate) {
      yield* ctx.step("Apply new migrations", (handle) =>
        core
          .assertApplicationDatabase(env)
          .pipe(
            Effect.andThen(
              exec.artisan(env.path, ["migrate", "--force"], { onOutput: handle.output }),
            ),
          ),
      );
      tests = ` · ${yield* migrateTestsStep(env, ctx)}`;
    }
    yield* ctx.summary(
      `${files.length} files changed${php ? " · autoload refreshed" : ""}${npm ? " · npm updated" : ""}${
        migrations > 0
          ? ` · ${migrations} migration file${migrations === 1 ? "" : "s"} changed${options.migrate ? " and migrated" : ""}`
          : ""
      }${tests}`,
    );
  });

  return LabServantSync.of({
    syncAfterChange,
    migrateTestDatabase,
    migrateTestsStep,
    prepareTestDatabase,
    rebuildTestDatabase,
  });
});

export const layer = Layer.effect(LabServantSync, make);
