import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

/** One run of a project's setup script in a worktree, from before its terminal opens until it ends. */
export interface WorktreeSetupClaim {
  readonly projectId: string;
  readonly worktreePath: string;
  readonly command: string;
}

/**
 * Which checkouts a project's setup script has succeeded in, so a later thread there does not run
 * it again. The record is a file in the checkout's own Git directory, or in the folder itself
 * where T3 made a plain folder for the thread: it survives a restart and goes when the checkout
 * is removed, so a new checkout at the same path starts without one.
 */
export class WorktreeSetupRecords extends Context.Service<
  WorktreeSetupRecords,
  {
    /**
     * Claims the worktree for one setup run. With `unlessAlreadyRun`, null where this project's
     * setup is running or this command has succeeded. Every claim is ended by one `settle`.
     */
    readonly reserve: (
      input: WorktreeSetupClaim & { readonly unlessAlreadyRun?: boolean },
    ) => Effect.Effect<WorktreeSetupClaim | null>;
    readonly settle: (claim: WorktreeSetupClaim, succeeded: boolean) => Effect.Effect<void>;
    /**
     * Whatever may have undone the setup (a settle script, a freed install, a moved checkout)
     * calls this. A run still going there no longer counts, and its success is not recorded.
     */
    readonly forget: (worktreePath: string) => Effect.Effect<void>;
  }
>()("t3/project/WorktreeSetupRecords") {}

const RecordJson = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    commands: Schema.Record(Schema.String, Schema.String),
  }),
);
const decodeRecord = Schema.decodeUnknownEffect(RecordJson);
const encodeRecord = Schema.encodeSync(RecordJson);

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const writing = yield* Semaphore.make(1);
  const running = new Map<string, Map<string, Set<WorktreeSetupClaim>>>();

  const claimsOf = (claim: WorktreeSetupClaim) =>
    running.get(path.resolve(claim.worktreePath))?.get(claim.projectId);
  const drop = (claim: WorktreeSetupClaim) => {
    const key = path.resolve(claim.worktreePath);
    const projects = running.get(key);
    const claims = projects?.get(claim.projectId);
    if (claims?.delete(claim) !== true) return false;
    if (claims.size === 0) projects?.delete(claim.projectId);
    if (projects?.size === 0) running.delete(key);
    return true;
  };

  const recordFile = Effect.fn("WorktreeSetupRecords.recordFile")(function* (worktreePath: string) {
    const dotGit = path.join(worktreePath, ".git");
    // A linked worktree's `.git` is a file naming its directory; a repository's is the directory.
    const gitDir = yield* fileSystem.readFileString(dotGit).pipe(
      Effect.map((contents) => {
        const linked = /^gitdir: (.+)$/m.exec(contents)?.[1]?.trim();
        return linked === undefined ? dotGit : path.resolve(worktreePath, linked);
      }),
      Effect.catch((error) => Effect.succeed(error.reason._tag === "NotFound" ? null : dotGit)),
    );
    return gitDir === null
      ? // The plain folder of a multi-repository thread is made and removed with its task folder.
        path.join(worktreePath, ".t3-setup.json")
      : path.join(gitDir, "t3-setup.json");
  });

  const readCommands = (file: string) =>
    fileSystem.readFileString(file).pipe(
      Effect.flatMap(decodeRecord),
      Effect.map((record) => record.commands),
      Effect.orElseSucceed((): Readonly<Record<string, string>> => ({})),
    );

  // The claim is taken before anything is awaited, so two threads cannot both find the worktree free.
  const reserve: WorktreeSetupRecords["Service"]["reserve"] = Effect.fn(
    "WorktreeSetupRecords.reserve",
  )(function* ({ unlessAlreadyRun, ...claim }) {
    if (unlessAlreadyRun && claimsOf(claim) !== undefined) return null;
    const key = path.resolve(claim.worktreePath);
    let projects = running.get(key);
    if (projects === undefined) running.set(key, (projects = new Map()));
    let claims = projects.get(claim.projectId);
    if (claims === undefined) projects.set(claim.projectId, (claims = new Set()));
    claims.add(claim);
    if (!unlessAlreadyRun) return claim;
    const commands = yield* recordFile(claim.worktreePath).pipe(
      Effect.flatMap(readCommands),
      Effect.onInterrupt(() => Effect.sync(() => drop(claim))),
    );
    if (commands[claim.projectId] !== claim.command) return claim;
    drop(claim);
    return null;
  });

  const record = Effect.fn("WorktreeSetupRecords.record")(
    function* (claim: WorktreeSetupClaim, succeeded: boolean) {
      const file = yield* recordFile(claim.worktreePath);
      const { [claim.projectId]: previous, ...others } = yield* readCommands(file);
      if (!succeeded && previous === undefined) return;
      yield* fileSystem.writeFileString(
        file,
        encodeRecord({
          version: 1,
          commands: succeeded ? { ...others, [claim.projectId]: claim.command } : others,
        }),
      );
    },
    writing.withPermits(1),
    Effect.catch((cause) => Effect.logWarning("worktree setup record was not written", cause)),
  );

  const settle: WorktreeSetupRecords["Service"]["settle"] = (claim, succeeded) =>
    Effect.suspend(() => {
      // A failure also takes back an earlier success: nobody knows what the run left behind.
      if (!succeeded) return drop(claim) ? record(claim, false) : Effect.void;
      if (claimsOf(claim)?.has(claim) !== true) return Effect.void;
      // A success keeps its claim until the record is written, so no thread joins in between.
      return Effect.ensuring(
        record(claim, true),
        Effect.sync(() => drop(claim)),
      );
    });

  const forget: WorktreeSetupRecords["Service"]["forget"] = Effect.fn(
    "WorktreeSetupRecords.forget",
  )(
    function* (worktreePath) {
      running.delete(path.resolve(worktreePath));
      yield* fileSystem
        .remove(yield* recordFile(worktreePath), { force: true })
        .pipe(writing.withPermits(1));
    },
    Effect.catch((cause) => Effect.logWarning("worktree setup record was not removed", cause)),
  );

  return WorktreeSetupRecords.of({ reserve, settle, forget });
});

export const layer = Layer.effect(WorktreeSetupRecords, make);
