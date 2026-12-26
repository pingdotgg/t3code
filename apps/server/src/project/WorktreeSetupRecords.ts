import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

interface WorktreeSetupKey {
  readonly projectId: string;
  readonly worktreePath: string;
}

/**
 * Which checkouts a project's setup script has succeeded in, so a later thread there does not run
 * it again. The record is a file in the checkout's own Git directory: it survives a restart and
 * goes when the checkout is removed, so a new checkout at the same path starts without one.
 */
export class WorktreeSetupRecords extends Context.Service<
  WorktreeSetupRecords,
  {
    /** True while this project's setup runs in the worktree, and after this command succeeded there. */
    readonly has: (
      input: WorktreeSetupKey & { readonly command: string },
    ) => Effect.Effect<boolean>;
    /** Every `begin` is ended by one `settle`. */
    readonly begin: (input: WorktreeSetupKey) => Effect.Effect<void>;
    readonly settle: (
      input: WorktreeSetupKey & { readonly command: string; readonly succeeded: boolean },
    ) => Effect.Effect<void>;
    /** Whatever may have undone the setup (a settle script, a freed install, a moved checkout) calls this. */
    readonly forget: (worktreePath: string) => Effect.Effect<void>;
  }
>()("t3/project/WorktreeSetupRecords") {}

const RECORD_FILE = "t3-setup.json";
const RecordJson = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    commands: Schema.Record(Schema.String, Schema.String),
  }),
);
const decodeRecord = Schema.decodeUnknownEffect(RecordJson);
const encodeRecord = Schema.encodeSync(RecordJson);

// A linked worktree's `.git` is a file naming its directory; anything else is the directory.
const recordFile = Effect.fn("WorktreeSetupRecords.recordFile")(function* (worktreePath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dotGit = path.join(worktreePath, ".git");
  const gitDir = yield* fileSystem.readFileString(dotGit).pipe(
    Effect.map((contents) => /^gitdir: (.+)$/m.exec(contents)?.[1]?.trim()),
    Effect.orElseSucceed(() => undefined),
  );
  return path.join(gitDir === undefined ? dotGit : path.resolve(worktreePath, gitDir), RECORD_FILE);
});

/** For a caller that holds no `WorktreeSetupRecords`: the record is only this file. */
export const forgetWorktreeSetup = Effect.fn("WorktreeSetupRecords.forgetWorktreeSetup")(
  function* (worktreePath: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    yield* fileSystem.remove(yield* recordFile(worktreePath), { force: true });
  },
  Effect.catch((cause) => Effect.logWarning("worktree setup record was not removed", cause)),
);

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const writing = yield* Semaphore.make(1);
  const running = new Map<string, number>();
  const claim = (input: WorktreeSetupKey) =>
    `${path.resolve(input.worktreePath)}\0${input.projectId}`;
  const withFiles = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  const readCommands = (file: string) =>
    fileSystem.readFileString(file).pipe(
      Effect.flatMap(decodeRecord),
      Effect.map((record) => record.commands),
      Effect.orElseSucceed((): Readonly<Record<string, string>> => ({})),
    );

  const has: WorktreeSetupRecords["Service"]["has"] = Effect.fn("WorktreeSetupRecords.has")(
    function* (input) {
      if (running.has(claim(input))) return true;
      const commands = yield* readCommands(yield* withFiles(recordFile(input.worktreePath)));
      return commands[input.projectId] === input.command;
    },
  );

  const begin: WorktreeSetupRecords["Service"]["begin"] = (input) =>
    Effect.sync(() => {
      running.set(claim(input), (running.get(claim(input)) ?? 0) + 1);
    });

  const release = (input: WorktreeSetupKey) =>
    Effect.sync(() => {
      const count = (running.get(claim(input)) ?? 1) - 1;
      if (count > 0) running.set(claim(input), count);
      else running.delete(claim(input));
    });

  const record = Effect.fn("WorktreeSetupRecords.record")(
    function* (input: WorktreeSetupKey, command: string | undefined) {
      const file = yield* withFiles(recordFile(input.worktreePath));
      const { [input.projectId]: previous, ...others } = yield* readCommands(file);
      if (command === undefined && previous === undefined) return;
      yield* fileSystem.writeFileString(
        file,
        encodeRecord({
          version: 1,
          commands: command === undefined ? others : { ...others, [input.projectId]: command },
        }),
      );
    },
    writing.withPermits(1),
    // A folder with no Git directory keeps no record, and setup runs there every time.
    Effect.catch((cause) => Effect.logDebug("worktree setup record was not written", cause)),
  );

  // A success keeps its claim until the record is written, so no thread joins in between.
  const settle: WorktreeSetupRecords["Service"]["settle"] = (input) =>
    input.succeeded
      ? Effect.ensuring(record(input, input.command), release(input))
      : Effect.andThen(release(input), record(input, undefined));

  const forget: WorktreeSetupRecords["Service"]["forget"] = (worktreePath) =>
    writing.withPermits(1)(withFiles(forgetWorktreeSetup(worktreePath)));

  return WorktreeSetupRecords.of({ has, begin, settle, forget });
});

export const layer = Layer.effect(WorktreeSetupRecords, make);
