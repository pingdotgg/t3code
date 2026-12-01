import {
  type LabServantClient,
  type LabServantCloneProfile,
  type LabServantError,
  type LabServantJobSummary,
  type LabServantRecovery,
  LabServantRefusal,
  isLabServantRefusal,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as LabServantCore from "./LabServantCore.ts";
import * as LabServantDevStacks from "./LabServantDevStacks.ts";
import * as LabServantExec from "./LabServantExec.ts";
import * as LabServantGit from "./LabServantGit.ts";
import * as LabServantInventory from "./LabServantInventory.ts";
import type { JobContext, StepHandle } from "./LabServantJobs.ts";
import * as LabServantJobs from "./LabServantJobs.ts";
import * as LabServantMysql from "./LabServantMysql.ts";
import * as LabServantSettings from "./LabServantSettings.ts";
import * as LabServantStore from "./LabServantStore.ts";
import type { StoredEnvironment } from "./LabServantStore.ts";
import * as LabServantSync from "./LabServantSync.ts";
import { copyDatabase } from "./lib/dbcopy.ts";
import { clientMappings, isolatedEnv, updateEnv } from "./lib/envfile.ts";
import { cloneTree, mergeTree } from "./lib/fsclone.ts";
import {
  identifier,
  literal,
  schemaObjectsQuery,
  tableCountQuery,
  tableNamesQuery,
} from "./lib/mysql.ts";
import {
  branchName,
  canonicalEnvironmentName,
  databaseName,
  managedPath,
  ownsDatabase,
} from "./lib/names.ts";

/**
 * Creating, resuming, removing and re-pointing environments, plus their repairs.
 * Port of LS Manager's `environments.ts`. Destructive calls arrive already confirmed
 * and authorized by the facade; they still check the confirmation themselves.
 */
export class LabServantEnvironments extends Context.Service<
  LabServantEnvironments,
  {
    readonly create: (input: {
      readonly name: string;
      readonly client: string;
      readonly branch?: string;
      readonly profile?: LabServantCloneProfile;
      readonly start?: boolean;
    }) => Effect.Effect<LabServantJobSummary, LabServantError>;
    readonly resume: (
      environmentId: string,
    ) => Effect.Effect<LabServantJobSummary, LabServantError>;
    readonly remove: (
      environmentId: string,
      confirm: string,
    ) => Effect.Effect<LabServantJobSummary, LabServantError>;
    readonly resetTests: (
      environmentId: string,
      confirm: string,
    ) => Effect.Effect<LabServantJobSummary, LabServantError>;
    readonly switchClient: (
      environmentId: string,
      input: {
        readonly client: string;
        readonly profile?: LabServantCloneProfile;
        readonly confirm: string;
      },
    ) => Effect.Effect<LabServantJobSummary, LabServantError>;
    /** Moves a suffixed database to the stable name (stopping and restarting the dev stack). */
    readonly stableDatabase: (
      environmentId: string,
    ) => Effect.Effect<LabServantJobSummary, LabServantError>;
    /** What a failed environment needs, for the snapshot; undefined when nothing is known. */
    readonly recovery: (env: StoredEnvironment) => Effect.Effect<LabServantRecovery | undefined>;
    /** Repair pass: rolls back a client switch's interrupted database swap. */
    readonly repairPendingDatabase: (
      env: StoredEnvironment,
    ) => Effect.Effect<void, LabServantError>;
    /** Repair pass: finishes an interrupted move to the stable database name. */
    readonly repairMovingFrom: (env: StoredEnvironment) => Effect.Effect<void, LabServantError>;
    /** Drops leftover `labservant_isolated_test_*` schemas; returns their names. */
    readonly sweepIsolatedTestDatabases: Effect.Effect<ReadonlyArray<string>, LabServantError>;
  }
>()("t3/labservant/LabServantEnvironments") {}

/** Setup steps in order; each key is recorded so an interrupted setup resumes after it. */
const SETUP_KEYS = [
  "checkout",
  "databases",
  "copy",
  "configure",
  "php",
  "frontend",
  "files",
  "migrate",
  "tests",
  "herd",
] as const;
type SetupKey = (typeof SETUP_KEYS)[number];

const MARKER_FILE = ".ls-manager.json";
const encodeMarker = Schema.encodeSync(Schema.fromJsonString(Schema.Struct({ id: Schema.String })));
const STAGE_DIR = ".checkout";
const BACKUP_SUFFIX = ".lsm-backup";
const CONFIG_FILES = [".env", ".env.testing"] as const;
const DB_KEYS = ["DB_HOST", "DB_PORT", "DB_USERNAME", "DB_PASSWORD", "DB_SOCKET"] as const;
const ISOLATED_TEST_DATABASE = /^labservant_isolated_test_[0-9a-f]{16}$/;
const HERD_LINK_TIMEOUT = "2 minutes";
const DEV_RESTART_WAIT = "24 hours";
const DATABASE_COPY_LOCK = "database-copy";

export const HERD_UNAVAILABLE_MESSAGE =
  "Herd isn't available on this machine; the site wasn't linked.";
const ROLLED_BACK_SUMMARY =
  "The database change failed; the previous configuration and database were restored.";

function copyBytes(
  client: Pick<LabServantClient, "bytes" | "telemetryBytes">,
  profile: LabServantCloneProfile,
) {
  return Math.max(0, client.bytes - (profile === "development" ? client.telemetryBytes : 0));
}

/** Space for the database copy plus a checkout; copies need no temporary export. */
function requiredBytes(
  client: Pick<LabServantClient, "bytes" | "telemetryBytes">,
  profile: LabServantCloneProfile,
) {
  return copyBytes(client, profile) * 1.3 + 4e9;
}

/** The application database name an environment keeps for its whole life. */
const stableDatabaseName = (env: Pick<StoredEnvironment, "name" | "id">) =>
  databaseName(env.name, env.id);

const refusal = (
  reason: LabServantRefusal["reason"],
  env?: Pick<StoredEnvironment, "name">,
  detail?: string,
) =>
  new LabServantRefusal({
    reason,
    ...(env === undefined ? {} : { environmentName: env.name }),
    ...(detail === undefined ? {} : { detail }),
  });

/** Runs a pure helper that throws LabServantRefusal (names, .env edits) as a typed failure. */
const attempt = <A>(run: () => A) =>
  Effect.try({
    try: run,
    catch: (error) =>
      isLabServantRefusal(error) ? error : new LabServantRefusal({ reason: "invalid-input" }),
  });

const make = Effect.gen(function* () {
  const core = yield* LabServantCore.LabServantCore;
  const store = yield* LabServantStore.LabServantStore;
  const jobs = yield* LabServantJobs.LabServantJobs;
  const exec = yield* LabServantExec.LabServantExec;
  const mysql = yield* LabServantMysql.LabServantMysql;
  const inventory = yield* LabServantInventory.LabServantInventory;
  const git = yield* LabServantGit.LabServantGit;
  const sync = yield* LabServantSync.LabServantSync;
  const devStacks = yield* LabServantDevStacks.LabServantDevStacks;
  const settings = yield* LabServantSettings.LabServantSettings;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const platform = yield* HostProcess.Platform;
  const scope = yield* Effect.scope;
  let sweptCandidates = new Set<string>();

  // ── Small helpers ──

  /** Changes a record and waits until it is on disk (A3: intent before side effects). */
  const record = (env: StoredEnvironment, change: (env: StoredEnvironment) => void) =>
    store.commit({ environments: [env.id] }, () => change(env));

  const notSaved = <A, R>(
    effect: Effect.Effect<A, LabServantError | LabServantStore.LabServantStoreError, R>,
  ) =>
    effect.pipe(
      Effect.catchTags({
        LabServantStoreError: () =>
          Effect.fail(new LabServantRefusal({ reason: "state-not-saved" })),
      }),
    );

  const exists = (target: string) =>
    fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false));
  const present = (target: string) =>
    fileSystem.lstat(target).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
  const readText = (target: string, env?: StoredEnvironment) =>
    fileSystem
      .readFileString(target)
      .pipe(Effect.mapError(() => refusal("database-config-changed", env)));

  /** Fails a step with a refusal and leaves the specific reason in the step's output. */
  const explain = (
    handle: StepHandle | undefined,
    text: string,
    reason: LabServantRefusal["reason"],
    env?: StoredEnvironment,
  ) =>
    (handle === undefined ? Effect.void : handle.output(`${text}\n`)).pipe(
      Effect.andThen(Effect.fail(refusal(reason, env, text))),
    );

  const confirmName = (env: StoredEnvironment, confirm: string) =>
    confirm === env.name ? Effect.void : Effect.fail(refusal("confirm-mismatch", env));

  const assertStopped = Effect.fn("LabServantEnvironments.assertStopped")(function* (
    env: StoredEnvironment,
  ) {
    if (yield* devStacks.running(env.id)) return yield* refusal("dev-running", env);
  });

  const lastJob = (state: LabServantStore.LabServantState, env: StoredEnvironment) =>
    state.jobs.findLast((job) => job.environmentId === env.id);

  const isSwitchJob = (job: LabServantStore.StoredJob | undefined, env: StoredEnvironment) =>
    job !== undefined &&
    (job.kind === "switch-client" ||
      job.title === `switch-client: ${env.name}` ||
      job.title.startsWith("switch-client"));

  const markFailed = (env: StoredEnvironment) =>
    store
      .update({ environments: [env.id] }, () => {
        if (env.status !== "ready" && env.status !== "removed") env.status = "failed";
      })
      .pipe(Effect.ignore);

  // ── Databases ──

  const createDatabase = Effect.fn("LabServantEnvironments.createDatabase")(function* (
    env: StoredEnvironment,
    name: string,
  ) {
    if (!ownsDatabase(env.name, env.id, name))
      return yield* refusal("database-config-changed", env);
    yield* mysql.query(
      `CREATE DATABASE ${identifier(name)} CHARACTER SET utf8mb3 COLLATE utf8mb3_general_ci`,
    );
    yield* record(env, (value) => {
      if (!value.ownedDatabases.includes(name)) value.ownedDatabases.push(name);
    });
  });

  /** Drops a database only when this environment record created it. */
  const dropOwnedDatabase = Effect.fn("LabServantEnvironments.dropOwnedDatabase")(function* (
    env: StoredEnvironment,
    name: string,
  ) {
    if (!ownsDatabase(env.name, env.id, name) || !env.ownedDatabases.includes(name))
      return yield* refusal("database-config-changed", env);
    yield* mysql.query(`DROP DATABASE IF EXISTS ${identifier(name)}`);
    yield* record(env, (value) => {
      value.ownedDatabases = value.ownedDatabases.filter((database) => database !== name);
    });
  });

  const tables = (database: string) =>
    mysql
      .query(tableNamesQuery(database))
      .pipe(Effect.map((rows) => rows.flatMap((row) => (row[0] == null ? [] : [row[0]]))));

  /** Creates the owned target if needed and fills it from another schema on the same server. */
  const cloneInto = Effect.fn("LabServantEnvironments.cloneInto")(function* (
    env: StoredEnvironment,
    ctx: JobContext,
    input: {
      readonly source: string;
      readonly target: string;
      readonly profile: LabServantCloneProfile;
      readonly handle: StepHandle;
    },
  ) {
    if (!env.ownedDatabases.includes(input.target)) yield* createDatabase(env, input.target);
    const result = yield* jobs.lock(
      DATABASE_COPY_LOCK,
      2,
      copyDatabase(
        { mysql, exec },
        {
          source: input.source,
          target: input.target,
          skipData: input.profile === "development" ? LabServantInventory.TELEMETRY_TABLES : [],
          checkpoint: ctx.checkpoint,
          progress: input.handle.detail,
          log: (line) => input.handle.output(`${line}\n`),
        },
      ),
    );
    const size = result.bytes ? ` · ${(result.bytes / 1e9).toFixed(2)} GB` : "";
    return `${input.profile === "development" ? "Development copy" : "Full copy"} of ${input.source}: ${result.tables || "all"} tables in ${result.seconds}s${size}.${result.empty ? " Telescope tables are present with empty history." : ""}`;
  });

  // ── Source and configuration ──

  const assertCreationSource = Effect.gen(function* () {
    const { sourcePath } = yield* core.context;
    if (Option.isSome(yield* jobs.active("source")))
      return yield* new LabServantRefusal({
        reason: "busy",
        environmentName: "source",
        detail: "Wait for the source update to finish before creating an environment.",
      });
    const gitIn = (args: ReadonlyArray<string>) =>
      exec.run(["git", ...args], { cwd: sourcePath }).pipe(Effect.map((out) => out.trim()));
    // Reads wait for a running source update, like the clone that follows.
    const [status, shallow, branch] = yield* jobs.lock(
      LabServantGit.SOURCE_CHECKOUT_LOCK,
      1,
      Effect.all([
        gitIn(["status", "--porcelain", "--untracked-files=normal"]),
        gitIn(["rev-parse", "--is-shallow-repository"]),
        gitIn(["branch", "--show-current"]),
      ]),
    );
    if (status !== "")
      return yield* new LabServantRefusal({ reason: "dirty-checkout", environmentName: "source" });
    if (branch !== "master") return yield* new LabServantRefusal({ reason: "source-not-master" });
    if (shallow === "true")
      return yield* new LabServantRefusal({
        reason: "source-not-ready",
        detail:
          "The source Git history is incomplete. Fetch its full history before creating an environment.",
      });
  }).pipe(Effect.withSpan("LabServantEnvironments.assertCreationSource"));

  /** Writes .env and .env.testing for a client and database, keeping the test database local. */
  const configure = Effect.fn("LabServantEnvironments.configure")(function* (
    env: StoredEnvironment,
    client: string,
    database: string,
  ) {
    const { sourcePath, sourceEnv } = yield* core.context;
    const template = yield* readText(path.join(sourcePath, ".env"));
    const key = clientMappings(template).get(client);
    if (key === undefined)
      return yield* refusal(
        "client-unavailable",
        env,
        "The source .env has no configuration for this client.",
      );
    yield* core.writeConfiguration(
      path.join(env.path, ".env"),
      yield* attempt(() => isolatedEnv(template, { name: env.name, client, key, database })),
    );
    const testTemplate = yield* fileSystem
      .readFileString(path.join(sourcePath, ".env.testing"))
      .pipe(Effect.orElseSucceed(() => template));
    // Both databases live on the same local server, even when the source's testing config differs.
    const testing = yield* attempt(() =>
      updateEnv(
        isolatedEnv(testTemplate, {
          name: env.name,
          client,
          key,
          database: env.testDatabase,
          testing: true,
        }),
        Object.fromEntries(DB_KEYS.map((name) => [name, sourceEnv[name] ?? ""])),
      ),
    );
    yield* core.writeConfiguration(path.join(env.path, ".env.testing"), testing);
  });

  const setDatabaseInEnv = Effect.fn("LabServantEnvironments.setDatabaseInEnv")(function* (
    env: StoredEnvironment,
    database: string,
  ) {
    const target = path.join(env.path, ".env");
    const text = yield* readText(target, env);
    yield* core.writeConfiguration(
      target,
      yield* attempt(() => updateEnv(text, { DB_DATABASE: database })),
    );
  });

  const sameSourceFile = Effect.fn("LabServantEnvironments.sameSourceFile")(
    function* (checkout: string, file: string) {
      const { sourcePath } = yield* core.context;
      const [a, b] = yield* Effect.all([
        fileSystem.readFile(path.join(sourcePath, file)),
        fileSystem.readFile(path.join(checkout, file)),
      ]);
      return a.length === b.length && a.every((byte, index) => byte === b[index]);
    },
    Effect.orElseSucceed(() => false),
  );

  const requireFile = (env: StoredEnvironment, handle: StepHandle | undefined, file: string) =>
    exists(path.join(env.path, file)).pipe(
      Effect.flatMap((found) =>
        found
          ? Effect.void
          : explain(handle, `${file} is missing from the checkout.`, "not-ready", env),
      ),
    );

  // ── Setup ──

  const cloneCheckout = Effect.fn("LabServantEnvironments.cloneCheckout")(function* (
    env: StoredEnvironment,
    branch: string,
    handle: StepHandle,
  ) {
    const { sourcePath } = yield* core.context;
    yield* assertCreationSource;
    const target = env.path;
    yield* fileSystem
      .makeDirectory(target, { recursive: true })
      .pipe(Effect.mapError(() => refusal("redirected-path", env)));
    const listing = () =>
      fileSystem.readDirectory(target).pipe(Effect.mapError(() => refusal("redirected-path", env)));
    if (Option.isSome(yield* fileSystem.readLink(target).pipe(Effect.option)))
      return yield* refusal("redirected-path", env);
    const existing = yield* listing();
    if (existing.includes(MARKER_FILE)) yield* core.ownedPath(env);
    else if (existing.length > 0)
      return yield* explain(
        handle,
        "The setup folder contains unexpected files. Inspect it before retrying.",
        "redirected-path",
        env,
      );
    yield* fileSystem
      .writeFileString(path.join(target, MARKER_FILE), encodeMarker({ id: env.id }), {
        mode: 0o600,
      })
      .pipe(Effect.mapError(() => refusal("redirected-path", env)));
    // Clone into a staging child so ownership survives an interrupted clone.
    const stage = path.join(target, STAGE_DIR);
    if (env.setup?.cloneReady !== true) {
      if (existing.some((file) => file !== MARKER_FILE && file !== STAGE_DIR))
        return yield* explain(
          handle,
          "The interrupted checkout contains files. Remove the failed environment and create it again.",
          "redirected-path",
          env,
        );
      yield* fileSystem.remove(stage, { recursive: true, force: true }).pipe(Effect.ignore);
      // `clone` takes the source-checkout lock itself; it isn't re-entrant.
      yield* git.clone({
        source: sourcePath,
        target: stage,
        branch,
        log: (line) => handle.output(`${line}\n`),
      });
      yield* record(env, (value) => {
        value.setup ??= { completed: [] };
        value.setup.cloneReady = true;
      });
    }
    if ((yield* listing()).includes(STAGE_DIR)) {
      const entries = yield* fileSystem
        .readDirectory(stage)
        .pipe(Effect.mapError(() => refusal("redirected-path", env)));
      for (const entry of entries)
        yield* fileSystem
          .rename(path.join(stage, entry), path.join(target, entry))
          .pipe(Effect.mapError(() => refusal("redirected-path", env)));
      yield* fileSystem.remove(stage, { recursive: true }).pipe(Effect.ignore);
    }
    yield* exec.run(["git", "config", "--local", "core.hooksPath", "/dev/null"], { cwd: target });
    const exclude = path.join(target, ".git/info/exclude");
    const text = yield* fileSystem.readFileString(exclude).pipe(Effect.orElseSucceed(() => ""));
    // `php artisan test` in LabServant writes a literal "--cache-result" folder.
    const missing = [MARKER_FILE, "--cache-result/", `*${BACKUP_SUFFIX}`].filter(
      (line) => !text.split("\n").includes(line),
    );
    if (missing.length > 0)
      yield* fileSystem.makeDirectory(path.dirname(exclude), { recursive: true }).pipe(
        Effect.andThen(
          fileSystem.writeFileString(exclude, `${text.trimEnd()}\n${missing.join("\n")}\n`),
        ),
        Effect.mapError(() => refusal("redirected-path", env)),
      );
    return `Checked out ${branch}.`;
  });

  const preparePhp = Effect.fn("LabServantEnvironments.preparePhp")(function* (
    env: StoredEnvironment,
    handle: StepHandle,
  ) {
    // Each branch commits its own vendor tree; the lock file can lag behind it.
    yield* requireFile(env, handle, "vendor/composer/installed.json");
    yield* exec.run(["composer", "dump-autoload", "--no-interaction", "--no-scripts"], {
      cwd: env.path,
      env: { APP_ENV: "local" },
      onOutput: handle.output,
    });
    yield* exec.artisan(env.path, ["package:discover"], { onOutput: handle.output });
  });

  const installFrontend = Effect.fn("LabServantEnvironments.installFrontend")(function* (
    env: StoredEnvironment,
    handle: StepHandle,
  ) {
    const { sourcePath } = yield* core.context;
    yield* fileSystem
      .copyFile(path.join(sourcePath, ".npmrc"), path.join(env.path, ".npmrc"))
      .pipe(Effect.ignore);
    if (yield* sameSourceFile(env.path, "package-lock.json")) {
      const modules = path.join(env.path, "node_modules");
      yield* fileSystem.remove(modules, { recursive: true, force: true }).pipe(Effect.ignore);
      const method = yield* cloneTree(
        { exec, fileSystem },
        path.join(sourcePath, "node_modules"),
        modules,
        platform,
      );
      return method === "clone"
        ? "Cloned node_modules from the source (copy-on-write)."
        : "Copied node_modules from the source.";
    }
    yield* exec.run(["npm", "ci", "--no-audit", "--no-fund"], {
      cwd: env.path,
      onOutput: handle.output,
    });
    return "Installed with npm ci because this branch has a different package-lock.json.";
  });

  const copyFiles = Effect.fn("LabServantEnvironments.copyFiles")(function* (
    env: StoredEnvironment,
  ) {
    const { sourcePath } = yield* core.context;
    yield* mergeTree(
      { exec, fileSystem },
      path.join(sourcePath, "storage/app"),
      path.join(env.path, "storage/app"),
      platform,
    );
    // public/build is committed; only fill it in when this branch lacks it.
    if (!(yield* exists(path.join(env.path, "public/build/manifest.json"))))
      yield* fileSystem
        .copy(path.join(sourcePath, "public/build"), path.join(env.path, "public/build"), {
          overwrite: true,
        })
        .pipe(Effect.mapError(() => refusal("not-ready", env)));
    yield* fileSystem
      .remove(path.join(env.path, "public/hot"), { force: true })
      .pipe(Effect.ignore);
  });

  const migrateAndLink = Effect.fn("LabServantEnvironments.migrateAndLink")(function* (
    env: StoredEnvironment,
    handle: StepHandle,
  ) {
    yield* exec.artisan(env.path, ["config:clear"]);
    yield* exec.artisan(env.path, ["migrate", "--force"], { onOutput: handle.output });
    if (
      !(yield* exists(path.join(env.path, "public/storage/.gitignore"))) &&
      !(yield* present(path.join(env.path, "public/storage")))
    )
      yield* exec.artisan(env.path, ["storage:link"]);
  });

  /** Herd's HTTPS site; on machines without Herd the step records why the site isn't linked. */
  const linkHerdSite = Effect.fn("LabServantEnvironments.linkHerdSite")(function* (
    env: StoredEnvironment,
    handle: StepHandle,
  ) {
    const capabilities = yield* settings.capabilities;
    if (!capabilities.herd) {
      yield* record(env, (value) => {
        value.linked = false;
      });
      return HERD_UNAVAILABLE_MESSAGE;
    }
    const current = yield* inventory.collect(true);
    const site = current.sites.find((candidate) => candidate.name === env.name);
    if (site !== undefined) {
      const [sitePath, checkout] = yield* Effect.all([
        fileSystem.realPath(site.path).pipe(Effect.orElseSucceed(() => site.path)),
        fileSystem.realPath(env.path).pipe(Effect.orElseSucceed(() => env.path)),
      ]);
      if (sitePath !== checkout)
        return yield* explain(
          handle,
          "The Herd site name is already used by another checkout.",
          "name-taken",
          env,
        );
    }
    yield* exec.run(
      ["herd", "link", env.name, "--secure", `--isolate=${env.php || "8.4"}`, "--no-interaction"],
      { cwd: env.path, timeout: HERD_LINK_TIMEOUT },
    );
    yield* record(env, (value) => {
      value.linked = true;
    });
    yield* inventory.invalidate;
    return `Linked https://${env.name}.test`;
  });

  const finishSetup = Effect.fn("LabServantEnvironments.finishSetup")(function* (
    env: StoredEnvironment,
    ctx: JobContext,
  ) {
    yield* core.ownedPath(env);
    if (
      !env.ownedDatabases.includes(env.database) ||
      !env.ownedDatabases.includes(env.testDatabase)
    )
      return yield* refusal("not-ready", env);
    yield* requireFile(env, undefined, "vendor/autoload.php");
    yield* requireFile(env, undefined, "node_modules");
    yield* core.assertApplicationDatabase(env);
    const setup = (setupKey: SetupKey) => ({ setupKey });
    yield* ctx.parallel([
      ctx.step(
        "Apply migrations and link storage",
        (handle) => migrateAndLink(env, handle),
        setup("migrate"),
      ),
      ctx.step(
        "Prepare the test database",
        (handle) => sync.prepareTestDatabase(env, handle.output),
        setup("tests"),
      ),
      ctx.step(
        "Register the HTTPS site in Herd",
        (handle) => linkHerdSite(env, handle),
        setup("herd"),
      ),
    ]);
  });

  const makeAdmin = Effect.fn("LabServantEnvironments.makeAdmin")(function* (
    env: StoredEnvironment,
    ctx: JobContext,
  ) {
    const user = (yield* core.context).prefs.adminUser;
    if (!user || !/^[\w.@+-]{1,100}$/.test(user)) return;
    yield* ctx.step(
      `Make ${user} an administrator`,
      (handle) =>
        exec.artisan(env.path, ["labservant:users:makeadmin", user], { onOutput: handle.output }),
      { optional: true },
    );
  });

  const availableClient = (name: string, refresh: boolean) =>
    inventory.collect(refresh).pipe(
      Effect.flatMap((current) => {
        const client = current.clients.find(
          (candidate) => candidate.name === name && candidate.available,
        );
        return client === undefined
          ? Effect.fail(new LabServantRefusal({ reason: "client-unavailable" }))
          : Effect.succeed({ client, inventory: current });
      }),
    );

  const provision = Effect.fn("LabServantEnvironments.provision")(function* (
    env: StoredEnvironment,
    ctx: JobContext,
  ) {
    const branch = env.setupBranch ?? "master";
    const { client } = yield* availableClient(env.client, true);
    if ((yield* store.read).sourceReady === false)
      return yield* new LabServantRefusal({ reason: "source-not-ready" });
    const setup = (setupKey: SetupKey) => ({ setupKey });

    yield* ctx.parallel([
      ctx.step(
        "Clone the source checkout",
        (handle) => cloneCheckout(env, branch, handle),
        setup("checkout"),
      ),
      Effect.gen(function* () {
        yield* ctx.step(
          "Create application and test databases",
          () =>
            Effect.gen(function* () {
              if (!env.ownedDatabases.includes(env.database))
                yield* createDatabase(env, env.database);
              if (!env.ownedDatabases.includes(env.testDatabase))
                yield* createDatabase(env, env.testDatabase);
            }),
          setup("databases"),
        );
        yield* ctx.step(
          `Copy ${client.database} into the application database`,
          (handle) =>
            Effect.gen(function* () {
              // A resumed copy starts again from an empty database.
              if (Number(yield* mysql.value(tableCountQuery(env.database))) > 0) {
                yield* mysql.query(`DROP DATABASE ${identifier(env.database)}`);
                yield* mysql.query(
                  `CREATE DATABASE ${identifier(env.database)} CHARACTER SET utf8mb3 COLLATE utf8mb3_general_ci`,
                );
              }
              return yield* cloneInto(env, ctx, {
                source: client.database,
                target: env.database,
                profile: env.cloneProfile ?? "full",
                handle,
              });
            }),
          setup("copy"),
        );
      }),
    ]);

    yield* ctx.step(
      "Configure client, database and session isolation",
      () => configure(env, client.name, env.database),
      setup("configure"),
    );

    yield* ctx.parallel([
      ctx.step("Prepare PHP dependencies", (handle) => preparePhp(env, handle), setup("php")),
      ctx.step(
        "Install frontend dependencies",
        (handle) => installFrontend(env, handle),
        setup("frontend"),
      ),
      ctx.step("Copy uploaded files and compiled assets", () => copyFiles(env), setup("files")),
    ]);

    yield* finishSetup(env, ctx);
    yield* git.restoreGenerated(env.path);
    yield* record(env, (value) => {
      value.status = "ready";
      value.setup ??= { completed: [] };
      value.setup.complete = true;
    });
    yield* ctx.summary(`${env.name} is ready at https://${env.name}.test`);
    yield* makeAdmin(env, ctx);
  });

  /** Starts the dev stack once `job` ends, when `when` approves of how it ended. */
  const startDevAfter = (
    job: LabServantJobSummary,
    when: (finished: LabServantJobSummary) => boolean,
  ) =>
    jobs.wait(job.id, DEV_RESTART_WAIT).pipe(
      Effect.flatMap((finished) => (when(finished) ? devStacks.start(job.target) : Effect.void)),
      Effect.ignore,
      Effect.forkIn(scope),
      Effect.asVoid,
    );

  // ── Actions ──

  // Two requests for one free name must not both pass the checks before either is saved.
  const creating = yield* Semaphore.make(1);

  const createReserved = Effect.fn("LabServantEnvironments.create")(function* (input: {
    readonly name: string;
    readonly client: string;
    readonly branch?: string;
    readonly profile?: LabServantCloneProfile;
    readonly start?: boolean;
  }) {
    const context = yield* core.context;
    const state = yield* store.read;
    if (state.sourceReady === false)
      return yield* new LabServantRefusal({ reason: "source-not-ready" });
    const profile = input.profile ?? context.prefs.cloneProfile;
    const name = yield* attempt(() => canonicalEnvironmentName(input.name));
    const branch = yield* attempt(() => branchName(input.branch || "master"));
    yield* assertCreationSource;
    const { client, inventory: current } = yield* availableClient(input.client, true);
    if (current.freeBytes !== null && current.freeBytes < requiredBytes(client, profile))
      return yield* new LabServantRefusal({ reason: "not-enough-space" });
    const target = yield* attempt(() => managedPath(context.root, name));
    const taken = (detail: string) =>
      new LabServantRefusal({ reason: "name-taken", environmentName: name, detail });
    if (current.sites.some((site) => site.name === name))
      return yield* taken("That Herd site already exists. Choose another name.");
    if (state.environments.some((env) => env.name === name && env.status !== "removed"))
      return yield* taken(`${name} already exists. Choose another name.`);
    if (yield* present(target))
      return yield* taken(`The folder ${target} already exists. Choose another name.`);
    const id = yield* random.uuidV4();
    const sourcePhp =
      current.sites.find((site) => site.path === context.sourcePath)?.php ??
      current.sites.find((site) => site.name === "labservant")?.php ??
      "";
    const env: StoredEnvironment = {
      id,
      name,
      path: target,
      client: client.name,
      ...(branch !== "master" ? { setupBranch: branch } : {}),
      database: databaseName(name, id),
      testDatabase: databaseName(name, id, "_test"),
      ownedDatabases: [],
      cloneProfile: profile,
      setup: { completed: [] },
      status: "creating",
      createdAt: DateTime.formatIso(yield* DateTime.now),
      linked: false,
      sourceDatabase: client.database,
      php: context.prefs.phpVersion || sourcePhp || "8.4",
    };
    yield* notSaved(
      store.commit({ environments: [id] }, (value) => {
        value.environments.push(env);
      }),
    );
    const job = yield* jobs
      .enqueue(env.id, { kind: "create", title: `Create ${name}`, cancellable: true }, (ctx) =>
        provision(env, ctx).pipe(Effect.onError(() => markFailed(env))),
      )
      .pipe(
        Effect.tapError(() =>
          store
            .commit({ environments: [id] }, (value) => {
              value.environments = value.environments.filter((candidate) => candidate.id !== id);
            })
            .pipe(Effect.ignore),
        ),
      );
    if (input.start ?? context.prefs.startAfterCreate)
      yield* startDevAfter(job, (finished) => finished.status === "done");
    return job;
  });

  const create = (input: Parameters<typeof createReserved>[0]) =>
    creating.withPermits(1)(createReserved(input));

  const recovery = Effect.fn("LabServantEnvironments.recovery")(function* (env: StoredEnvironment) {
    if (env.status !== "failed") return undefined;
    const legacy = env.setup?.completed.some(
      (key) => !(SETUP_KEYS as ReadonlyArray<string>).includes(key),
    );
    if (env.setup !== undefined && env.setup.complete !== true && !legacy)
      return {
        action: "resume",
        reason: "Continue from the last completed setup step.",
      } satisfies LabServantRecovery;
    const incomplete: LabServantRecovery = {
      action: "remove",
      reason: "The checkout is incomplete. Remove this failed attempt and create it again.",
    };
    if (Option.isNone(yield* core.ownedPath(env).pipe(Effect.option))) return incomplete;
    if (
      !env.ownedDatabases.includes(env.database) ||
      !env.ownedDatabases.includes(env.testDatabase)
    )
      return {
        action: "remove",
        reason: "The databases were not created. Remove this failed attempt and create it again.",
      } satisfies LabServantRecovery;
    for (const file of ["vendor/autoload.php", "node_modules", ".env", ".env.testing"])
      if (!(yield* exists(path.join(env.path, file)))) return incomplete;
    const state = yield* store.read.pipe(Effect.option);
    if (Option.isSome(state) && isSwitchJob(lastJob(state.value, env), env))
      return {
        action: "inspect",
        reason:
          "Client switching did not finish. Choose a client to retry, or remove this environment.",
      } satisfies LabServantRecovery;
    return {
      action: "resume",
      reason: "Dependencies and databases are present. Resume the remaining setup steps.",
    } satisfies LabServantRecovery;
  });

  const resume = Effect.fn("LabServantEnvironments.resume")(function* (environmentId: string) {
    const env = yield* core.environment(environmentId);
    if (env.status !== "failed")
      return yield* refusal(
        "invalid-input",
        env,
        "Only an incomplete environment needs setup recovery.",
      );
    const found = yield* recovery(env);
    if (found?.action !== "resume") return yield* refusal("not-ready", env, found?.reason);
    const unprovisioned =
      env.setup !== undefined &&
      env.setup.completed.length === 0 &&
      (yield* core.missingUnprovisionedPath(env));
    if (!unprovisioned) yield* core.ownedPath(env);
    return yield* jobs.enqueue(
      env.id,
      { kind: "finish-setup", title: `Resume ${env.name}`, cancellable: true },
      (ctx) =>
        (env.setup !== undefined && env.setup.complete !== true
          ? provision(env, ctx)
          : finishSetup(env, ctx).pipe(
              Effect.andThen(
                record(env, (value) => {
                  value.status = "ready";
                }),
              ),
            )
        ).pipe(Effect.onError(() => markFailed(env))),
    );
  });

  const removeHerdSite = Effect.fn("LabServantEnvironments.removeHerdSite")(function* (
    env: StoredEnvironment,
    handle: StepHandle,
  ) {
    const capabilities = yield* settings.capabilities;
    if (capabilities.herd) {
      const current = yield* inventory.collect(true);
      if (current.herd === "unreadable")
        return yield* explain(
          handle,
          "Herd's sites could not be read, so the site link can't be checked. Retry when Herd responds.",
          "unavailable-on-machine",
          env,
        );
      const site = current.sites.find((candidate) => candidate.name === env.name);
      if (site !== undefined) {
        const [sitePath, checkout] = yield* Effect.all([
          fileSystem.realPath(site.path).pipe(Effect.orElseSucceed(() => site.path)),
          fileSystem.realPath(env.path).pipe(Effect.orElseSucceed(() => env.path)),
        ]);
        if (sitePath !== checkout)
          return yield* explain(
            handle,
            "The Herd site now points elsewhere; refusing to unlink it.",
            "redirected-path",
            env,
          );
        yield* exec.run(["herd", "unlink", env.name, "--no-interaction"], { cwd: env.path });
      }
    }
    yield* record(env, (value) => {
      value.linked = false;
    });
    return capabilities.herd
      ? undefined
      : "Herd isn't available on this machine; nothing to unlink.";
  });

  // The ownership marker goes last, so a delete that fails halfway can be retried.
  const removeCheckout = Effect.fn("LabServantEnvironments.removeCheckout")(function* (
    env: StoredEnvironment,
  ) {
    const failed = (error: PlatformError.PlatformError) =>
      refusal(
        "busy",
        env,
        `Couldn't delete ${env.path}: ${error.message}. Something may still be using the folder; stop it and remove again.`,
      );
    const entries = yield* fileSystem.readDirectory(env.path).pipe(Effect.mapError(failed));
    yield* Effect.forEach(
      entries.filter((entry) => entry !== MARKER_FILE),
      (entry) => fileSystem.remove(path.join(env.path, entry), { recursive: true, force: true }),
      { discard: true },
    ).pipe(Effect.mapError(failed));
    yield* fileSystem.remove(env.path, { recursive: true }).pipe(Effect.mapError(failed));
  });

  const remove = Effect.fn("LabServantEnvironments.remove")(function* (
    environmentId: string,
    confirm: string,
  ) {
    const env = yield* core.environment(environmentId);
    yield* confirmName(env, confirm);
    if (!(yield* core.missingUnprovisionedPath(env))) yield* core.ownedPath(env);
    return yield* jobs.enqueue(env.id, { kind: "remove", title: `Remove ${env.name}` }, (ctx) =>
      Effect.gen(function* () {
        const missing = yield* core.missingUnprovisionedPath(env);
        if (!missing) yield* core.ownedPath(env);
        // The person confirmed the removal by name; a running stack would hold the checkout.
        if (yield* devStacks.running(env.id))
          yield* ctx.step("Stop the dev stack", () => devStacks.stop(env.id));
        yield* record(env, (value) => {
          value.status = "removing";
        });
        yield* ctx.step("Remove the Herd site", (handle) => removeHerdSite(env, handle));
        yield* ctx.step("Delete all databases owned by this environment", (handle) =>
          Effect.gen(function* () {
            const foreign = env.ownedDatabases.filter(
              (database) => !ownsDatabase(env.name, env.id, database),
            );
            if (foreign.length > 0)
              return yield* explain(
                handle,
                `Not LabServant's databases: ${foreign.join(", ")}. Nothing was dropped.`,
                "database-config-changed",
                env,
              );
            for (const database of env.ownedDatabases) yield* dropOwnedDatabase(env, database);
          }),
        );
        // Herd or a terminal may run vite or artisan in the checkout, even
        // after the site is gone; they would block the delete.
        if (!missing)
          yield* ctx.step("Stop processes started outside LabServant", (handle) =>
            devStacks
              .stopExternalIn(env.path)
              .pipe(
                Effect.flatMap((stopped) =>
                  handle.output(
                    stopped.length === 0
                      ? "None running.\n"
                      : stopped.map((process) => `${process.pid} ${process.command}\n`).join(""),
                  ),
                ),
              ),
          );
        yield* ctx.step("Remove the managed checkout", () =>
          Effect.gen(function* () {
            if (yield* core.missingUnprovisionedPath(env)) return;
            yield* core.ownedPath(env);
            yield* removeCheckout(env);
          }),
        );
        yield* record(env, (value) => {
          value.status = "removed";
        });
        yield* inventory.invalidate;
      }).pipe(
        Effect.onError(() =>
          store
            .update({ environments: [env.id] }, () => {
              if (env.status === "removing") env.status = "failed";
            })
            .pipe(Effect.ignore),
        ),
      ),
    );
  });

  const assertReady = Effect.fn("LabServantEnvironments.assertReady")(function* (
    env: StoredEnvironment,
    allowFailedSwitch = false,
  ) {
    const state = yield* store.read;
    const retryingSwitch =
      allowFailedSwitch && env.status === "failed" && isSwitchJob(lastJob(state, env), env);
    if (env.status !== "ready" && !retryingSwitch) return yield* refusal("not-ready", env);
    yield* core.ownedPath(env);
  });

  const resetTests = Effect.fn("LabServantEnvironments.resetTests")(function* (
    environmentId: string,
    confirm: string,
  ) {
    const env = yield* core.environment(environmentId);
    yield* confirmName(env, confirm);
    yield* assertReady(env);
    yield* core.assertTestDatabase(env);
    return yield* jobs.enqueue(
      env.id,
      { kind: "prepare-tests", title: `Reset test database · ${env.name}` },
      (ctx) =>
        ctx
          .step("Reset test database from repository fixtures", (handle) =>
            sync.prepareTestDatabase(env, handle.output),
          )
          .pipe(Effect.asVoid),
    );
  });

  const removeBackups = (env: StoredEnvironment) =>
    Effect.forEach(
      CONFIG_FILES,
      (file) =>
        fileSystem
          .remove(path.join(env.path, `${file}${BACKUP_SUFFIX}`), { force: true })
          .pipe(Effect.ignore),
      { discard: true },
    );

  /**
   * Rolls back a database swap that did not finish: restores the .env backups, points
   * the record at its previous database and drops the half-made copy.
   */
  const repairInterruptedSwap = Effect.fn("LabServantEnvironments.repairInterruptedSwap")(
    function* (env: StoredEnvironment, created?: string) {
      const pending = env.pendingDatabase ?? created;
      if (pending === undefined) return false;
      if (pending === env.database) return yield* refusal("database-config-changed", env);
      yield* core.ownedPath(env);
      for (const file of CONFIG_FILES) {
        const backup = path.join(env.path, `${file}${BACKUP_SUFFIX}`);
        if (!(yield* exists(backup))) continue;
        yield* core.writeConfiguration(path.join(env.path, file), yield* readText(backup, env));
        yield* fileSystem.remove(backup, { force: true }).pipe(Effect.ignore);
      }
      const values = yield* core
        .readEnv(env)
        .pipe(Effect.orElseSucceed(() => ({}) as Record<string, string>));
      if (values.DB_DATABASE === pending) yield* setDatabaseInEnv(env, env.database);
      yield* exec.artisan(env.path, ["config:clear"]).pipe(Effect.ignore);
      if (env.ownedDatabases.includes(pending)) yield* dropOwnedDatabase(env, pending);
      if (env.pendingDatabase !== undefined)
        yield* record(env, (value) => {
          delete value.pendingDatabase;
        });
      return true;
    },
  );

  /**
   * Moves every table to the fixed name with one atomic RENAME TABLE, points .env at
   * it and drops the emptied schema. `movingFrom` is on disk before the tables move and
   * cleared after cleanup, so a retry or restart finishes an interrupted move.
   */
  const moveToStableDatabase = Effect.fn("LabServantEnvironments.moveToStableDatabase")(function* (
    env: StoredEnvironment,
    handle?: StepHandle,
  ) {
    const to = stableDatabaseName(env);
    const from = env.movingFrom ?? env.database;
    if (from === to) return `Already uses ${to}.`;
    const finish = record(env, (value) => {
      delete value.movingFrom;
      // Only a completed client switch or a ready environment starts a move.
      if (value.status === "failed") value.status = "ready";
    });
    if (env.movingFrom !== undefined && env.database === to && !env.ownedDatabases.includes(from)) {
      yield* finish;
      return `Finished moving to ${to}.`;
    }
    if (!ownsDatabase(env.name, env.id, from) || !env.ownedDatabases.includes(from))
      return yield* refusal("database-config-changed", env);
    const values = yield* core.readEnv(env);
    yield* core.assertDatabaseConfig(values);
    if (values.DB_DATABASE !== from && values.DB_DATABASE !== to)
      return yield* refusal("database-config-changed", env);
    if (Number(yield* mysql.value(schemaObjectsQuery(from))) > 0)
      return yield* explain(
        handle,
        `${from} has views, triggers, routines or events, which can't move between databases.`,
        "database-not-movable",
        env,
      );
    const targetExists =
      (yield* mysql.value(
        `SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name=${literal(to)}`,
      )) === "1";
    const moving = yield* tables(from);
    if (targetExists && moving.length > 0 && (yield* tables(to)).length > 0)
      return yield* explain(
        handle,
        `${to} already contains tables. Inspect both databases before retrying.`,
        "database-not-movable",
        env,
      );
    if (!targetExists) yield* createDatabase(env, to);
    else if (!env.ownedDatabases.includes(to)) {
      // Created by this record just before an interruption, before it was recorded.
      if ((yield* tables(to)).length > 0)
        return yield* explain(
          handle,
          `${to} exists but isn't recorded as this environment's.`,
          "database-not-movable",
          env,
        );
      yield* record(env, (value) => {
        value.ownedDatabases.push(to);
      });
    }
    yield* record(env, (value) => {
      value.movingFrom = from;
    });
    if (moving.length > 0) {
      const renames = moving
        .map(
          (table) =>
            `${identifier(from)}.${identifier(table)} TO ${identifier(to)}.${identifier(table)}`,
        )
        .join(", ");
      // Give up quickly rather than queue behind a long query and block the tables.
      yield* mysql.query(`SET SESSION lock_wait_timeout=10;\nRENAME TABLE ${renames}`).pipe(
        Effect.tapError(() =>
          // RENAME TABLE is atomic: when nothing arrived, nothing moved.
          tables(to).pipe(
            Effect.flatMap((arrived) =>
              arrived.length === 0
                ? record(env, (value) => {
                    delete value.movingFrom;
                  })
                : Effect.void,
            ),
            Effect.ignore,
          ),
        ),
      );
    }
    if (values.DB_DATABASE !== to) yield* setDatabaseInEnv(env, to);
    yield* exec.artisan(env.path, ["config:clear"]);
    yield* record(env, (value) => {
      value.database = to;
    });
    if ((yield* tables(from)).length > 0)
      return yield* explain(
        handle,
        `${from} received new tables during the move; it was kept for inspection.`,
        "database-not-movable",
        env,
      );
    yield* dropOwnedDatabase(env, from);
    yield* finish;
    return `Moved ${moving.length} tables from ${from} to ${to}.`;
  });

  /**
   * Fills a fresh owned database, points the checkout at it, migrates, and only then
   * drops the old one. The pending swap and .env backups are on disk first, so a
   * failure or a restart can always roll back.
   */
  const replaceDatabase = Effect.fn("LabServantEnvironments.replaceDatabase")(function* (
    env: StoredEnvironment,
    ctx: JobContext,
    options: {
      readonly title: string;
      readonly source: string;
      readonly profile: LabServantCloneProfile;
      readonly client?: LabServantClient;
    },
  ) {
    yield* repairInterruptedSwap(env);
    const next = databaseName(env.name, env.id, `_${(yield* random.uuidV4()).slice(0, 6)}`);
    const previous = env.database;
    const client = options.client;
    const swap = Effect.gen(function* () {
      yield* ctx.step(options.title, (handle) =>
        cloneInto(env, ctx, {
          source: options.source,
          target: next,
          profile: options.profile,
          handle,
        }),
      );
      yield* ctx.step(
        client !== undefined
          ? "Update the client and apply migrations"
          : "Switch to the restored database",
        (handle) =>
          Effect.gen(function* () {
            // Back up both files and record the swap before changing anything.
            for (const file of CONFIG_FILES)
              yield* core.writeConfiguration(
                path.join(env.path, `${file}${BACKUP_SUFFIX}`),
                yield* readText(path.join(env.path, file), env),
              );
            yield* record(env, (value) => {
              value.pendingDatabase = next;
            });
            if (client !== undefined) yield* configure(env, client.name, next);
            else yield* setDatabaseInEnv(env, next);
            yield* exec.artisan(env.path, ["config:clear"]);
            const output = yield* exec.artisan(env.path, ["migrate", "--force"], {
              onOutput: handle.output,
            });
            // A failed write puts the record back: still on `previous`, swap pending.
            yield* record(env, (value) => {
              value.database = next;
              delete value.pendingDatabase;
              if (client !== undefined) {
                value.client = client.name;
                value.sourceDatabase = client.database;
                value.cloneProfile = options.profile;
              }
            });
            yield* removeBackups(env);
            return output;
          }),
      );
    });
    yield* swap.pipe(
      Effect.tapError(() =>
        ctx
          .step(
            "Roll back the database change",
            () =>
              repairInterruptedSwap(env, next).pipe(
                Effect.as("The previous configuration and database were restored."),
              ),
            { always: true },
          )
          .pipe(Effect.andThen(ctx.summary(ROLLED_BACK_SUMMARY))),
      ),
    );
    yield* ctx.step("Delete the previous application database", () =>
      dropOwnedDatabase(env, previous),
    );
    yield* ctx.step(`Rename the application database to ${stableDatabaseName(env)}`, (handle) =>
      moveToStableDatabase(env, handle).pipe(
        // Once tables have moved the rename must finish; before that the switch stands on the temporary name.
        Effect.catch((error) =>
          env.movingFrom !== undefined
            ? Effect.fail(error)
            : Effect.succeed(`Kept ${env.database}: ${error.message}`),
        ),
      ),
    );
  });

  const switchClient = Effect.fn("LabServantEnvironments.switchClient")(function* (
    environmentId: string,
    input: {
      readonly client: string;
      readonly profile?: LabServantCloneProfile;
      readonly confirm: string;
    },
  ) {
    const env = yield* core.environment(environmentId);
    yield* confirmName(env, input.confirm);
    yield* assertStopped(env);
    yield* assertReady(env, true);
    if (env.movingFrom !== undefined) return yield* refusal("rename-unfinished", env);
    const { client, inventory: current } = yield* availableClient(input.client, true);
    if (client.name === env.client && env.status === "ready")
      return yield* refusal("already-current", env, `${env.name} already uses ${client.name}.`);
    const profile = input.profile ?? "development";
    if (current.freeBytes !== null && current.freeBytes < requiredBytes(client, profile))
      return yield* refusal(
        "not-enough-space",
        env,
        "Not enough free disk space to copy this client database.",
      );
    return yield* jobs.enqueue(
      env.id,
      { kind: "switch-client", title: `Change client · ${env.name}` },
      (ctx) =>
        Effect.gen(function* () {
          if (yield* repairInterruptedSwap(env))
            yield* ctx.summary("Rolled back the interrupted switch first");
          yield* core.assertApplicationDatabase(env);
          yield* replaceDatabase(env, ctx, {
            title: `Copy ${client.database} for ${client.name}`,
            source: client.database,
            profile,
            client,
          });
          yield* record(env, (value) => {
            value.status = "ready";
          });
        }).pipe(Effect.onError(() => markFailed(env))),
    );
  });

  const stableDatabase = Effect.fn("LabServantEnvironments.stableDatabase")(function* (
    environmentId: string,
  ) {
    const env = yield* core.environment(environmentId);
    // Processes started outside LabServant keep the old database open.
    if (((yield* devStacks.external)[env.id]?.length ?? 0) > 0)
      return yield* refusal("dev-running-elsewhere", env);
    if (env.movingFrom !== undefined) yield* core.ownedPath(env);
    else {
      yield* assertReady(env);
      if (env.database === stableDatabaseName(env))
        return yield* refusal("already-current", env, `${env.name} already uses ${env.database}.`);
      if (env.pendingDatabase !== undefined)
        return yield* refusal(
          "rename-unfinished",
          env,
          "A database swap did not finish. Retry the client switch first.",
        );
    }
    const from = env.movingFrom ?? env.database;
    // Long-running workers keep the old database selected, so the stack restarts around the move.
    const restart = yield* devStacks.running(env.id);
    if (restart) yield* devStacks.stop(env.id);
    const job = yield* jobs
      .enqueue(
        env.id,
        { kind: "stable-database", title: `Rename application database · ${env.name}` },
        (ctx) =>
          ctx
            .step(`Move ${from} to ${stableDatabaseName(env)}`, (handle) =>
              moveToStableDatabase(env, handle),
            )
            .pipe(Effect.andThen(inventory.invalidate)),
      )
      .pipe(
        Effect.tapError(() =>
          restart ? devStacks.start(env.id).pipe(Effect.ignore) : Effect.void,
        ),
      );
    // Restart after success or a clean failure; an unfinished move must not run against the wrong database.
    if (restart) yield* startDevAfter(job, () => env.movingFrom === undefined);
    return job;
  });

  /**
   * LabServant's browser workflow tests create `labservant_isolated_test_*` schemas and
   * drop them only when PHP shuts down cleanly. Drops the ones nobody is connected to
   * that are older than six hours, or that stayed empty across two sweeps.
   */
  const sweepIsolatedTestDatabases = Effect.gen(function* () {
    const rows = yield* mysql.query(
      "SELECT s.schema_name, COUNT(t.table_name), COALESCE(MAX(t.create_time) < NOW() - INTERVAL 6 HOUR, 0) FROM information_schema.schemata s LEFT JOIN information_schema.tables t ON t.table_schema = s.schema_name WHERE s.schema_name LIKE 'labservant_isolated_test_%' GROUP BY s.schema_name",
    );
    const busy = new Set(
      (yield* mysql.query(
        "SELECT DISTINCT db FROM information_schema.processlist WHERE db IS NOT NULL",
      )).map((row) => row[0]),
    );
    const empty = new Set<string>();
    const dropped: string[] = [];
    for (const [name, count, old] of rows) {
      if (name == null || !ISOLATED_TEST_DATABASE.test(name) || busy.has(name)) continue;
      if (Number(count) === 0) {
        empty.add(name);
        // An empty schema may be a run that is just starting; it goes on the next sweep.
        if (!sweptCandidates.has(name)) continue;
      } else if (old !== "1") continue;
      yield* mysql.query(`DROP DATABASE IF EXISTS ${identifier(name)}`);
      dropped.push(name);
    }
    sweptCandidates = empty;
    if (dropped.length > 0) {
      yield* Effect.logInfo(`Dropped leftover browser test databases: ${dropped.join(", ")}`);
      yield* inventory.invalidate;
    }
    return dropped;
  }).pipe(Effect.withSpan("LabServantEnvironments.sweepIsolatedTestDatabases"));

  return LabServantEnvironments.of({
    create,
    resume,
    remove,
    resetTests,
    switchClient,
    stableDatabase,
    recovery,
    repairPendingDatabase: Effect.fn("LabServantEnvironments.repairPendingDatabase")(function* (
      env: StoredEnvironment,
    ) {
      yield* core.validateRecord(env);
      yield* notSaved(repairInterruptedSwap(env));
    }),
    repairMovingFrom: Effect.fn("LabServantEnvironments.repairMovingFrom")(function* (
      env: StoredEnvironment,
    ) {
      yield* core.validateRecord(env);
      yield* notSaved(moveToStableDatabase(env));
    }),
    sweepIsolatedTestDatabases,
  });
});

export const layer = Layer.effect(LabServantEnvironments, make);
