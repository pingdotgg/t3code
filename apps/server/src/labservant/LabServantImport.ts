// @effect-diagnostics nodeBuiltinImport:off - LS Manager's state lives under the home folder; its lock names a pid.
import * as NodeOS from "node:os";

import {
  type LabServantError,
  type LabServantImportCandidate,
  type LabServantImportReport,
  isLabServantRefusal,
  LabServantRefusal,
  type LabServantSettingsPatch,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerSettingsModule from "../serverSettings.ts";
import * as LabServantCore from "./LabServantCore.ts";
import * as LabServantExec from "./LabServantExec.ts";
import * as LabServantStore from "./LabServantStore.ts";
import { managedPath, ownsDatabase } from "./lib/names.ts";

/**
 * Adopts LS Manager's state file. The old file is only read. Imported state goes
 * through `LabServantStore.migrateState` and `recoverInterruptedJobs` like native
 * state (A9), and import refuses while LS Manager runs or state already exists.
 */
export class LabServantImport extends Context.Service<
  LabServantImport,
  {
    readonly candidates: (paths?: ReadonlyArray<string>) => Effect.Effect<
      {
        readonly candidates: ReadonlyArray<LabServantImportCandidate>;
        readonly defaultPath: string | null;
      },
      LabServantError
    >;
    readonly run: (input: {
      readonly stateFile: string;
      readonly dryRun: boolean;
    }) => Effect.Effect<LabServantImportReport, LabServantError>;
  }
>()("t3/labservant/LabServantImport") {}

export interface ImportOptions {
  /** LS Manager state files offered before any path the user types. */
  readonly stateFiles: ReadonlyArray<string>;
}

const STATE_VERSION = 4;
const SOURCE_FOLDER = "labservant";

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const decodeLsManagerSettings = Schema.decodeUnknownOption(
  Schema.Struct({
    defaultClient: Schema.optionalKey(Schema.String),
    cloneProfile: Schema.optionalKey(Schema.Literals(["development", "full"])),
    phpVersion: Schema.optionalKey(Schema.String),
    adminUser: Schema.optionalKey(Schema.String),
    startAfterCreate: Schema.optionalKey(Schema.Boolean),
    notifications: Schema.optionalKey(Schema.Boolean),
  }),
);

/** LS Manager's settings as Labs keeps them; the editor and terminal are T3's own. */
function mapSettings(settings: unknown): LabServantSettingsPatch {
  const decoded = Option.getOrUndefined(decodeLsManagerSettings(settings));
  if (decoded === undefined) return {};
  const text = (value: string | undefined) =>
    value === undefined ? undefined : value.trim().slice(0, 1024);
  const patch: { -readonly [K in keyof LabServantSettingsPatch]: LabServantSettingsPatch[K] } = {};
  const defaultClient = text(decoded.defaultClient);
  const phpVersion = text(decoded.phpVersion);
  const adminUser = text(decoded.adminUser);
  if (defaultClient !== undefined) patch.defaultClient = defaultClient;
  if (decoded.cloneProfile !== undefined) patch.cloneProfile = decoded.cloneProfile;
  if (phpVersion !== undefined) patch.phpVersion = phpVersion;
  if (adminUser !== undefined) patch.adminUser = adminUser;
  if (decoded.startAfterCreate !== undefined) patch.startAfterCreate = decoded.startAfterCreate;
  if (decoded.notifications !== undefined) patch.notifyOnJobEnd = decoded.notifications;
  return patch;
}

const processAlive = (pid: number) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** The deepest folder that holds every path. */
function commonParent(paths: ReadonlyArray<string>, path: Path.Path): string | null {
  if (paths.length === 0) return null;
  let parent = path.dirname(paths[0]!);
  for (const candidate of paths.slice(1))
    while (parent !== path.dirname(parent) && !candidate.startsWith(`${parent}${path.sep}`))
      parent = path.dirname(parent);
  return parent === path.dirname(parent) ? null : parent;
}

const isString = (value: unknown): value is string => typeof value === "string";

/** Records carry the fields every check reads; anything else is a damaged file. */
const wellFormed = (state: LabServantStore.LabServantState) =>
  Array.isArray(state.environments) &&
  Array.isArray(state.jobs) &&
  state.environments.every(
    (env) =>
      Predicate.isObject(env) &&
      [env.id, env.name, env.path, env.database, env.testDatabase].every(isString) &&
      Array.isArray(env.ownedDatabases) &&
      env.ownedDatabases.every(isString),
  ) &&
  state.jobs.every(
    (job) =>
      Predicate.isObject(job) &&
      isString(job.id) &&
      isString(job.environmentId) &&
      Array.isArray(job.steps),
  );

const liveEnvironments = (state: LabServantStore.LabServantState) =>
  state.environments.filter((env) => env.status !== "removed");

const makeWith = Effect.fn("LabServantImport.make")(function* (options: ImportOptions) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const exec = yield* LabServantExec.LabServantExec;
  const store = yield* LabServantStore.LabServantStore;
  const core = yield* LabServantCore.LabServantCore;
  const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
  const importing = yield* Semaphore.make(1);

  /** True while the `manager.lock` beside a state file names a live LS Manager. */
  const lockHeld = Effect.fn("LabServantImport.lockHeld")(function* (stateFile: string) {
    const text = yield* fileSystem
      .readFileString(path.join(path.dirname(stateFile), "manager.lock"))
      .pipe(Effect.orElseSucceed(() => ""));
    const pid = Number(text.trim());
    if (!processAlive(pid) || pid === process.pid) return false;
    const command = yield* exec
      .run(["ps", "-o", "command=", "-p", String(pid)], { cwd: "/" })
      .pipe(Effect.orElseSucceed(() => ""));
    return /bun|ls-manager|server\/index/.test(command);
  });

  /** Reads a state file without ever opening it for writing. */
  const readState = Effect.fn("LabServantImport.readState")(function* (stateFile: string) {
    const text = yield* fileSystem.readFileString(stateFile).pipe(
      Effect.mapError(
        (error) =>
          new LabServantRefusal({
            reason: error.reason._tag === "NotFound" ? "not-found" : "state-unreadable",
          }),
      ),
    );
    const decoded = Option.getOrUndefined(decodeJson(text));
    if (!Predicate.isObject(decoded) || Array.isArray(decoded))
      return yield* new LabServantRefusal({ reason: "state-unreadable" });
    const state = decoded as unknown as LabServantStore.LabServantState;
    state.jobs ??= [];
    if (!wellFormed(state)) return yield* new LabServantRefusal({ reason: "state-unreadable" });
    return state;
  });

  const describe = Effect.fn("LabServantImport.describe")(function* (stateFile: string) {
    const info = yield* fileSystem.stat(stateFile);
    const state = yield* readState(stateFile);
    const environments = liveEnvironments(state);
    const inferredRoot = commonParent(
      environments.map((env) => env.path).filter((value) => typeof value === "string"),
      path,
    );
    const sourceCandidate = inferredRoot === null ? null : path.join(inferredRoot, SOURCE_FOLDER);
    const inferredSource =
      sourceCandidate !== null &&
      (yield* fileSystem
        .exists(path.join(sourceCandidate, ".git"))
        .pipe(Effect.orElseSucceed(() => false)))
        ? sourceCandidate
        : null;
    const modifiedAt = Option.match(info.mtime, {
      onNone: () => DateTime.makeUnsafe(0),
      onSome: (date) => DateTime.makeUnsafe(date),
    });
    return {
      path: stateFile,
      version: state.version ?? 1,
      modifiedAt: DateTime.formatIso(modifiedAt),
      environments: environments.length,
      inferredRoot,
      inferredSource,
      lockHeld: yield* lockHeld(stateFile),
    } satisfies LabServantImportCandidate;
  });

  const candidates = Effect.fn("LabServantImport.candidates")(function* (
    paths: ReadonlyArray<string> = [],
  ) {
    const unique = [...new Set([...options.stateFiles, ...paths])].filter((value) =>
      path.isAbsolute(value),
    );
    // Files that are missing or unreadable are simply not offered.
    const found = yield* Effect.forEach(unique, (stateFile) =>
      describe(stateFile).pipe(Effect.option),
    );
    const offered = found.flatMap((candidate) => Option.toArray(candidate));
    const newest = (list: ReadonlyArray<LabServantImportCandidate>) =>
      list.toSorted((a, b) => b.modifiedAt.localeCompare(a.modifiedAt))[0]?.path ?? null;
    const defaultPath =
      newest(offered.filter((candidate) => candidate.version === STATE_VERSION)) ??
      newest(offered.filter((candidate) => candidate.version < STATE_VERSION));
    return { candidates: offered, defaultPath };
  });

  /** Path, marker and database checks; the reason a record can't be trusted, if any. */
  const untrusted = Effect.fn("LabServantImport.untrusted")(function* (
    env: LabServantStore.StoredEnvironment,
  ) {
    const checkout = yield* core.ownedPath(env).pipe(Effect.flip, Effect.option);
    if (Option.isSome(checkout)) return checkout.value.reason;
    const databases: ReadonlyArray<unknown> = [
      env.database,
      env.testDatabase,
      ...env.ownedDatabases,
      ...(env.pendingDatabase === undefined ? [] : [env.pendingDatabase]),
      ...(env.movingFrom === undefined ? [] : [env.movingFrom]),
    ];
    const owned = (database: unknown) =>
      isString(database) &&
      Option.getOrElse(
        Option.liftThrowable(() => ownsDatabase(env.name, env.id, database))(),
        () => false,
      );
    if (!databases.every(owned)) return "database-config-changed";
    return undefined;
  });

  const run = Effect.fn("LabServantImport.run")(function* (input: {
    readonly stateFile: string;
    readonly dryRun: boolean;
  }) {
    yield* Effect.annotateCurrentSpan("labservant.import_dry_run", input.dryRun);
    const stateFile = path.resolve(input.stateFile);
    const { root } = yield* core.context;
    const current = yield* store.read;
    if (current.environments.length > 0 || current.importedFrom !== undefined)
      return yield* new LabServantRefusal({ reason: "already-imported" });
    if ((yield* lockHeld(stateFile)) || (yield* store.lsManagerRunning))
      return yield* new LabServantRefusal({ reason: "ls-manager-running" });

    const imported = yield* readState(stateFile);
    const version = yield* Effect.try({
      try: () => LabServantStore.migrateState(imported),
      catch: (error) =>
        isLabServantRefusal(error) ? error : new LabServantRefusal({ reason: "state-unreadable" }),
    });
    const now = DateTime.formatIso(yield* DateTime.now);
    LabServantStore.recoverInterruptedJobs(imported, now);

    const environments = liveEnvironments(imported);
    const mismatches = environments.flatMap((env) => {
      const expected = Option.getOrElse(
        Option.liftThrowable(() => managedPath(root, env.name))(),
        () => "",
      );
      return env.path === expected ? [] : [{ name: env.name, path: env.path, expected }];
    });
    const distrusted = new Map<LabServantStore.StoredEnvironment, string>();
    if (mismatches.length === 0)
      for (const env of environments) {
        const reason = yield* untrusted(env);
        if (reason !== undefined) distrusted.set(env, reason);
      }
    const settings = mapSettings(imported.settings);
    const report = {
      stateFile,
      version,
      dryRun: input.dryRun,
      imported: false,
      environments: environments.length,
      jobs: imported.jobs.length,
      mismatches,
      failedMarkers: [...distrusted.keys()].map((env) => env.name),
      settings: Object.keys(settings),
    } satisfies LabServantImportReport;
    if (input.dryRun) return report;
    if (mismatches.length > 0)
      return yield* new LabServantRefusal({
        reason: "redirected-path",
        environmentName: mismatches.map((mismatch) => mismatch.name).join(", "),
      });

    // A record whose checkout can't be trusted is kept for the user to inspect, never repaired.
    for (const [env, reason] of distrusted) {
      env.status = "failed";
      env.quarantine = { reason: `${reason} (imported)`, at: now };
    }
    yield* importing.withPermits(1)(
      Effect.gen(function* () {
        const state = yield* store.read;
        if (state.environments.length > 0 || state.importedFrom !== undefined)
          return yield* new LabServantRefusal({ reason: "already-imported" });
        if (Object.keys(settings).length > 0)
          yield* serverSettings
            .updateSettings({ labservant: settings })
            .pipe(Effect.mapError(() => new LabServantRefusal({ reason: "state-not-saved" })));
        yield* store
          .commit(
            {
              environments: imported.environments.map((env) => env.id),
              jobs: imported.jobs.map((job) => job.id),
              source: true,
            },
            (value) => {
              value.environments = imported.environments;
              value.jobs = imported.jobs;
              if (imported.sourceReady === undefined) delete value.sourceReady;
              else value.sourceReady = imported.sourceReady;
              if (imported.settings !== undefined) value.settings = imported.settings;
              value.importedFrom = { path: stateFile, version, at: now };
            },
          )
          .pipe(
            Effect.catchTags({
              LabServantStoreError: () =>
                Effect.fail(new LabServantRefusal({ reason: "state-not-saved" })),
            }),
          );
      }),
    );
    return { ...report, imported: true } satisfies LabServantImportReport;
  });

  return LabServantImport.of({ candidates, run });
});

const defaultStateFiles = (home = NodeOS.homedir()) => [
  `${home}/Library/Application Support/LS Manager Projects/state.json`,
  `${home}/Library/Application Support/LS Manager/state.json`,
];

export const layerWith = (options: ImportOptions) =>
  Layer.effect(LabServantImport, makeWith(options));

export const layer = layerWith({ stateFiles: defaultStateFiles() });
