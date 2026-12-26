import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";

interface WorktreeSetupKey {
  readonly projectId: string;
  readonly worktreePath: string;
}

/**
 * Which worktrees a project's setup script has succeeded in, so a later thread there does not run
 * it again. No call waits for the disk: a thread's start runs through them.
 */
export class WorktreeSetupRecords extends Context.Service<
  WorktreeSetupRecords,
  {
    /** True while this project's setup runs in the worktree, and after this command succeeded there. */
    readonly has: (
      input: WorktreeSetupKey & { readonly command: string },
    ) => Effect.Effect<boolean>;
    readonly begin: (input: WorktreeSetupKey) => Effect.Effect<void>;
    readonly settle: (
      input: WorktreeSetupKey & { readonly command: string; readonly succeeded: boolean },
    ) => Effect.Effect<void>;
    /** Whatever may have undone the setup (a settle script, a freed install) calls this. */
    readonly forget: (worktreePath: string) => Effect.Effect<void>;
  }
>()("t3/project/WorktreeSetupRecords") {}

const PersistedRecords = Schema.Struct({
  version: Schema.Literal(1),
  records: Schema.Array(
    Schema.Struct({
      worktreePath: Schema.String,
      projectId: Schema.String,
      command: Schema.String,
    }),
  ),
});
const PersistedRecordsJson = Schema.fromJsonString(PersistedRecords);
const decodePersistedRecords = Schema.decodeUnknownEffect(PersistedRecordsJson);
const encodePersistedRecords = Schema.encodeSync(PersistedRecordsJson);

const RUNNING = Symbol("running");
// Nothing removes the record of a worktree deleted outside T3, so the oldest worktrees go first.
const MAX_WORKTREES = 1_000;

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const scope = yield* Effect.scope;
  const filePath = path.join(stateDir, "worktree-setup-records.json");
  const records = new Map<string, Map<string, string | typeof RUNNING>>();
  const writing = yield* Semaphore.make(1);
  const loaded = yield* Deferred.make<void>();
  // Worktrees changed while the file was still being read: what the file says of them is older.
  const changedBeforeLoad = new Set<string>();
  let unsaved = false;

  const projectsAt = (key: string) => {
    let projects = records.get(key);
    if (projects === undefined) {
      records.set(key, (projects = new Map()));
      for (const oldest of records.keys()) {
        if (records.size <= MAX_WORKTREES) break;
        records.delete(oldest);
      }
    }
    return projects;
  };

  const write = Effect.suspend(() => {
    if (!unsaved) return Effect.void;
    unsaved = false;
    const contents = encodePersistedRecords({
      version: 1,
      records: [...records].flatMap(([worktreePath, projects]) =>
        [...projects].flatMap(([projectId, command]) =>
          command === RUNNING ? [] : [{ worktreePath, projectId, command }],
        ),
      ),
    });
    return writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.Platform, platform),
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          unsaved = true;
        }),
      ),
      Effect.catch((cause) => Effect.logWarning("failed to save worktree setup records", cause)),
    );
  }).pipe(writing.withPermits(1));
  // Nobody waits for the file: a setup the agent waits for ends when its script does.
  const change = (worktreePath: string, mutate: (key: string) => boolean) =>
    Effect.suspend(() => {
      const key = path.resolve(worktreePath);
      if (!Deferred.isDoneUnsafe(loaded)) changedBeforeLoad.add(key);
      if (!mutate(key)) return Effect.void;
      unsaved = true;
      return Deferred.await(loaded).pipe(
        Effect.andThen(write),
        Effect.forkIn(scope),
        Effect.asVoid,
      );
    });
  // A server that stops before the file was read has nothing it can safely write over it.
  yield* Effect.addFinalizer(() => (Deferred.isDoneUnsafe(loaded) ? write : Effect.void));

  yield* fileSystem.readFileString(filePath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(null),
    ),
    Effect.flatMap((contents) =>
      contents === null ? Effect.succeed(null) : decodePersistedRecords(contents),
    ),
    Effect.map((persisted) => {
      for (const { worktreePath, projectId, command } of persisted?.records ?? []) {
        if (!changedBeforeLoad.has(worktreePath)) projectsAt(worktreePath).set(projectId, command);
      }
      changedBeforeLoad.clear();
    }),
    Effect.catch((cause) => Effect.logWarning("failed to read worktree setup records", cause)),
    Effect.ensuring(Deferred.succeed(loaded, undefined)),
    Effect.forkIn(scope),
  );

  // Until the file is read nothing is known, and setup runs as it would without a record.
  const has: WorktreeSetupRecords["Service"]["has"] = (input) =>
    Effect.sync(() => {
      const record = records.get(path.resolve(input.worktreePath))?.get(input.projectId);
      return record === RUNNING || record === input.command;
    });

  const begin: WorktreeSetupRecords["Service"]["begin"] = (input) =>
    change(input.worktreePath, (key) => {
      const projects = projectsAt(key);
      const replaced = projects.get(input.projectId);
      projects.set(input.projectId, RUNNING);
      return replaced !== undefined && replaced !== RUNNING;
    });

  const settle: WorktreeSetupRecords["Service"]["settle"] = (input) =>
    change(input.worktreePath, (key) => {
      const projects = projectsAt(key);
      if (input.succeeded) projects.set(input.projectId, input.command);
      else projects.delete(input.projectId);
      if (projects.size === 0) records.delete(key);
      return input.succeeded;
    });

  const forget: WorktreeSetupRecords["Service"]["forget"] = (worktreePath) =>
    change(worktreePath, (key) => records.delete(key));

  return WorktreeSetupRecords.of({ has, begin, settle, forget });
});

export const layer = Layer.effect(WorktreeSetupRecords, make);
