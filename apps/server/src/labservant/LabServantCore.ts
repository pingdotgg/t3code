import type { LabServantSettings as LabServantSettingsValue } from "@t3tools/contracts";
import { LABSERVANT_SOURCE_TARGET, LabServantRefusal } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as LabServantExec from "./LabServantExec.ts";
import * as LabServantJobs from "./LabServantJobs.ts";
import * as LabServantMysql from "./LabServantMysql.ts";
import type * as LabServantSettings from "./LabServantSettings.ts";
import * as LabServantStore from "./LabServantStore.ts";
import { clientMappings, parseEnv } from "./lib/envfile.ts";
import { managedPath, ownsDatabase } from "./lib/names.ts";

/** The checkout marker; the name stays LS Manager's so adopted environments keep working. */
const MARKER_FILE = ".ls-manager.json";

export const LabServantConfigProblemKind = Schema.Literals([
  "source-unset",
  "root-unset",
  "source-missing",
  "source-not-git",
  "source-no-env",
  "root-missing",
  "database-not-local",
]);

const CONFIG_PROBLEM_MESSAGES: Record<typeof LabServantConfigProblemKind.Type, string> = {
  "source-unset": "Choose the source checkout folder.",
  "root-unset": "Choose the environments folder.",
  "source-missing": "The source checkout folder doesn't exist.",
  "source-not-git": "The source checkout folder isn't a Git checkout.",
  "source-no-env": "The source checkout has no .env file.",
  "root-missing": "The environments folder doesn't exist.",
  "database-not-local":
    "The source checkout's database isn't on this machine. Only a local database server is supported.",
};

/** Why the configured folders can't be used; the message is what Labs shows. */
export class LabServantConfigProblem extends Schema.TaggedError<LabServantConfigProblem>()(
  "LabServantConfigProblem",
  { kind: LabServantConfigProblemKind },
) {
  override get message(): string {
    return CONFIG_PROBLEM_MESSAGES[this.kind];
  }
}

export interface CoreContext {
  readonly sourcePath: string;
  readonly root: string;
  readonly prefs: LabServantSettingsValue;
  /** The source checkout's .env values. */
  readonly sourceEnv: Readonly<Record<string, string>>;
}

type EnabledLabServant = Extract<LabServantSettings.ResolvedLabServant, { readonly enabled: true }>;

export class LabServantCore extends Context.Service<
  LabServantCore,
  {
    /**
     * Checks the folders and loads the source's credentials, the redaction set and
     * the MySQL configuration. Nothing else in LabServant reads the source before this.
     */
    readonly activate: (
      resolved: EnabledLabServant,
    ) => Effect.Effect<CoreContext, LabServantConfigProblem>;
    readonly deactivate: Effect.Effect<void>;
    /** Fails `not-configured` while inactive. */
    readonly context: Effect.Effect<CoreContext, LabServantRefusal>;
    /** A record by id or name that is not removed. */
    readonly environment: (
      idOrName: string,
    ) => Effect.Effect<LabServantStore.StoredEnvironment, LabServantRefusal>;
    /** The checkout path after verifying it is a real, owned folder directly inside the root. */
    readonly ownedPath: (
      env: LabServantStore.StoredEnvironment,
    ) => Effect.Effect<string, LabServantRefusal>;
    /**
     * Path, marker and database ownership checks for a repair. Run it right before
     * acting; a failure quarantines the record so no later repair pass touches it.
     */
    readonly validateRecord: (
      env: LabServantStore.StoredEnvironment,
    ) => Effect.Effect<void, LabServantRefusal>;
    /** True when the checkout folder is missing and nothing was provisioned yet. */
    readonly missingUnprovisionedPath: (
      env: LabServantStore.StoredEnvironment,
    ) => Effect.Effect<boolean, LabServantRefusal>;
    /** Refuses when a checkout's database settings were changed by hand. */
    readonly assertDatabaseConfig: (
      values: Readonly<Record<string, string>>,
    ) => Effect.Effect<void, LabServantRefusal>;
    readonly readEnv: (
      env: LabServantStore.StoredEnvironment,
      file?: ".env" | ".env.testing",
    ) => Effect.Effect<Record<string, string>, LabServantRefusal>;
    /** The application .env still points at the environment's own database. */
    readonly assertApplicationDatabase: (
      env: LabServantStore.StoredEnvironment,
    ) => Effect.Effect<void, LabServantRefusal>;
    /** .env.testing still points at the owned test database. */
    readonly assertTestDatabase: (
      env: LabServantStore.StoredEnvironment,
    ) => Effect.Effect<void, LabServantRefusal>;
    /** Replaces a configuration file atomically, readable only by this user. */
    readonly writeConfiguration: (
      path: string,
      contents: string,
    ) => Effect.Effect<void, LabServantRefusal>;
    /** `source`, or an owned, ready environment without a running job unless `allowBusy`. */
    readonly workingPath: (
      target: string,
      options?: { readonly allowBusy?: boolean },
    ) => Effect.Effect<
      { readonly path: string; readonly env?: LabServantStore.StoredEnvironment },
      LabServantRefusal
    >;
  }
>()("t3/labservant/LabServantCore") {}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const exec = yield* LabServantExec.LabServantExec;
  const store = yield* LabServantStore.LabServantStore;
  const jobs = yield* LabServantJobs.LabServantJobs;
  const mysql = yield* LabServantMysql.LabServantMysql;
  const random = yield* SecureRandom.SecureRandom;
  let active: CoreContext | undefined;

  const problem = (kind: typeof LabServantConfigProblemKind.Type) =>
    new LabServantConfigProblem({ kind });
  const isDirectory = (target: string) =>
    fileSystem.stat(target).pipe(
      Effect.map((info) => info.type === "Directory"),
      Effect.orElseSucceed(() => false),
    );
  const readOptional = (target: string) => fileSystem.readFileString(target).pipe(Effect.option);

  const activate = Effect.fn("LabServantCore.activate")(function* (resolved: EnabledLabServant) {
    const { sourcePath, root } = resolved;
    if (sourcePath === "") return yield* problem("source-unset");
    if (root === "") return yield* problem("root-unset");
    if (!(yield* isDirectory(sourcePath))) return yield* problem("source-missing");
    if (
      !(yield* fileSystem
        .exists(path.join(sourcePath, ".git"))
        .pipe(Effect.orElseSucceed(() => false)))
    )
      return yield* problem("source-not-git");
    if (!(yield* isDirectory(root))) return yield* problem("root-missing");
    const envText = yield* readOptional(path.join(sourcePath, ".env"));
    if (Option.isNone(envText)) return yield* problem("source-no-env");
    const sourceEnv = parseEnv(envText.value);
    if (!LOCAL_HOSTS.has(sourceEnv.DB_HOST || "127.0.0.1"))
      return yield* problem("database-not-local");
    exec.redactor.addFromEnv(sourceEnv);
    exec.redactor.add(clientMappings(envText.value).values());
    const testing = yield* readOptional(path.join(sourcePath, ".env.testing"));
    if (Option.isSome(testing)) exec.redactor.addFromEnv(parseEnv(testing.value));
    const npmrc = yield* readOptional(path.join(sourcePath, ".npmrc"));
    if (Option.isSome(npmrc))
      exec.redactor.add(
        [...npmrc.value.matchAll(/(?:_authToken|_password)=(.+)/g)]
          .map((match) => match[1]!.trim())
          .filter((value) => !value.startsWith("${")),
      );
    yield* mysql.configure({
      host: sourceEnv.DB_HOST || "127.0.0.1",
      port: sourceEnv.DB_PORT || "3306",
      user: sourceEnv.DB_USERNAME || "root",
      password: sourceEnv.DB_PASSWORD || "",
    });
    active = { sourcePath, root, prefs: resolved.prefs, sourceEnv };
    return active;
  });

  const context = Effect.suspend(() =>
    active === undefined
      ? Effect.fail(new LabServantRefusal({ reason: "not-configured" }))
      : Effect.succeed(active),
  );

  const environment = Effect.fn("LabServantCore.environment")(function* (idOrName: string) {
    const state = yield* store.read;
    const env = state.environments.find(
      (candidate) =>
        (candidate.id === idOrName || candidate.name === idOrName) &&
        candidate.status !== "removed",
    );
    if (env === undefined) return yield* new LabServantRefusal({ reason: "not-found" });
    return env;
  });

  const refuse = (reason: LabServantRefusal["reason"], env: LabServantStore.StoredEnvironment) =>
    new LabServantRefusal({ reason, environmentName: env.name });

  const ownedPath = Effect.fn("LabServantCore.ownedPath")(function* (
    env: LabServantStore.StoredEnvironment,
  ) {
    const { root } = yield* context;
    const expected = yield* Effect.try({
      try: () => managedPath(root, env.name),
      catch: () => refuse("redirected-path", env),
    });
    if (env.path !== expected) return yield* refuse("redirected-path", env);
    const link = yield* fileSystem.readLink(expected).pipe(Effect.option);
    if (Option.isSome(link)) return yield* refuse("redirected-path", env);
    if (!(yield* isDirectory(expected))) return yield* refuse("redirected-path", env);
    const [real, realRoot] = yield* Effect.all([
      fileSystem.realPath(expected),
      fileSystem.realPath(root),
    ]).pipe(Effect.mapError(() => refuse("redirected-path", env)));
    if (real !== path.join(realRoot, env.name)) return yield* refuse("redirected-path", env);
    const marker = yield* readOptional(path.join(expected, MARKER_FILE));
    const id = Option.flatMap(marker, (text) =>
      Option.liftThrowable(() => (JSON.parse(text) as { id?: unknown }).id)(),
    );
    if (!Option.exists(id, (value) => value === env.id))
      return yield* refuse("marker-mismatch", env);
    return expected;
  });

  const validateRecord = Effect.fn("LabServantCore.validateRecord")(function* (
    env: LabServantStore.StoredEnvironment,
  ) {
    const owned = (database: string) => ownsDatabase(env.name, env.id, database);
    const check = Effect.gen(function* () {
      if (env.quarantine !== undefined) return yield* refuse("redirected-path", env);
      yield* ownedPath(env);
      const databases = [
        env.database,
        env.testDatabase,
        ...env.ownedDatabases,
        ...(env.pendingDatabase === undefined ? [] : [env.pendingDatabase]),
        ...(env.movingFrom === undefined ? [] : [env.movingFrom]),
      ];
      if (!databases.every(owned)) return yield* refuse("database-config-changed", env);
    });
    yield* check.pipe(
      Effect.tapError((refusal) =>
        env.quarantine !== undefined
          ? Effect.void
          : DateTime.now.pipe(
              Effect.flatMap((now) =>
                store.commit({ environments: [env.id] }, () => {
                  env.quarantine = { reason: refusal.reason, at: DateTime.formatIso(now) };
                }),
              ),
              Effect.ignore,
            ),
      ),
    );
  });

  const missingUnprovisionedPath = Effect.fn("LabServantCore.missingUnprovisionedPath")(function* (
    env: LabServantStore.StoredEnvironment,
  ) {
    if (env.ownedDatabases.length > 0 || env.linked) return false;
    const { root } = yield* context;
    const target = yield* Effect.try({
      try: () => managedPath(root, env.name),
      catch: () => refuse("redirected-path", env),
    });
    return !(yield* fileSystem.exists(target).pipe(Effect.orElseSucceed(() => true)));
  });

  const assertDatabaseConfig = Effect.fn("LabServantCore.assertDatabaseConfig")(function* (
    values: Readonly<Record<string, string>>,
  ) {
    const { sourceEnv } = yield* context;
    if (
      values.DATABASE_URL ||
      values.DB_CONNECTION !== "mysql" ||
      values.DB_HOST !== sourceEnv.DB_HOST ||
      values.DB_PORT !== sourceEnv.DB_PORT ||
      values.DB_USERNAME !== sourceEnv.DB_USERNAME ||
      (values.DB_SOCKET ?? "") !== (sourceEnv.DB_SOCKET || "")
    )
      return yield* new LabServantRefusal({ reason: "database-config-changed" });
  });

  const readEnv = Effect.fn("LabServantCore.readEnv")(function* (
    env: LabServantStore.StoredEnvironment,
    file: ".env" | ".env.testing" = ".env",
  ) {
    const text = yield* fileSystem
      .readFileString(path.join(env.path, file))
      .pipe(Effect.mapError(() => refuse("database-config-changed", env)));
    return parseEnv(text);
  });

  const assertApplicationDatabase = Effect.fn("LabServantCore.assertApplicationDatabase")(
    function* (env: LabServantStore.StoredEnvironment) {
      const values = yield* readEnv(env);
      yield* assertDatabaseConfig(values);
      if (values.DB_DATABASE !== env.database || !env.ownedDatabases.includes(env.database))
        return yield* refuse("database-config-changed", env);
    },
  );

  const assertTestDatabase = Effect.fn("LabServantCore.assertTestDatabase")(function* (
    env: LabServantStore.StoredEnvironment,
  ) {
    const values = yield* readEnv(env, ".env.testing");
    yield* assertDatabaseConfig(values);
    if (values.DB_DATABASE !== env.testDatabase || !env.ownedDatabases.includes(env.testDatabase))
      return yield* refuse("database-config-changed", env);
  });

  const writeConfiguration = Effect.fn("LabServantCore.writeConfiguration")(function* (
    target: string,
    contents: string,
  ) {
    const temporary = `${target}.${yield* random.uuidV4()}.tmp`;
    yield* fileSystem.writeFileString(temporary, contents, { mode: 0o600 }).pipe(
      Effect.andThen(fileSystem.rename(temporary, target)),
      Effect.ensuring(fileSystem.remove(temporary, { force: true }).pipe(Effect.ignore)),
      Effect.mapError(() => new LabServantRefusal({ reason: "database-config-changed" })),
    );
  });

  const workingPath = Effect.fn("LabServantCore.workingPath")(function* (
    target: string,
    options: { readonly allowBusy?: boolean } = {},
  ) {
    if (target === LABSERVANT_SOURCE_TARGET) return { path: (yield* context).sourcePath };
    const env = yield* environment(target);
    if (env.status !== "ready") return yield* refuse("not-ready", env);
    if (options.allowBusy !== true && Option.isSome(yield* jobs.active(env.id)))
      return yield* refuse("busy", env);
    return { path: yield* ownedPath(env), env };
  });

  return LabServantCore.of({
    activate,
    deactivate: Effect.sync(() => {
      active = undefined;
    }),
    context,
    environment,
    ownedPath,
    validateRecord,
    missingUnprovisionedPath,
    assertDatabaseConfig,
    readEnv,
    assertApplicationDatabase,
    assertTestDatabase,
    writeConfiguration,
    workingPath,
  });
});

export const layer = Layer.effect(LabServantCore, make);
