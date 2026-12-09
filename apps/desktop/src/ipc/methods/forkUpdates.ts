// @effect-diagnostics nodeBuiltinImport:off - Runs git in the user's NoeHarness source checkout.
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";

import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

/**
 * NoeHarness is a fork: these steps bring upstream T3 Code into the user's source checkout. Every
 * step is plain git on branches and worktrees, so main moves only on Apply, and only forward.
 */
const UPSTREAM_URL = "https://github.com/pingdotgg/t3code.git";
const BASE_BRANCH = "main";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

class ForkUpdateError extends Schema.TaggedError<ForkUpdateError>()("ForkUpdateError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

const outputOf = (cause: unknown) => {
  const failure = cause as { stdout?: string; stderr?: string; message?: string };
  const output = `${failure.stdout ?? ""}\n${failure.stderr ?? failure.message ?? ""}`.trim();
  return output.length > 0 ? output : "git failed";
};

const git = (cwd: string, args: ReadonlyArray<string>, allowFailure = false) =>
  Effect.tryPromise({
    try: () =>
      execFile("git", ["-C", cwd, ...args], { maxBuffer: 32 * 1024 * 1024, timeout: 600_000 }),
    catch: (cause) => new ForkUpdateError({ detail: outputOf(cause) }),
  }).pipe(
    Effect.map((result) => ({ ok: true, stdout: result.stdout.trim() })),
    Effect.catch((error) =>
      allowFailure ? Effect.succeed({ ok: false, stdout: error.detail }) : Effect.fail(error),
    ),
  );

const ensureUpstream = Effect.fn("ensureUpstream")(function* (repo: string) {
  const remotes = yield* git(repo, ["remote"]);
  if (!remotes.stdout.split("\n").includes("upstream")) {
    yield* git(repo, ["remote", "add", "upstream", UPSTREAM_URL]);
    // The fork never pushes to T3 Code.
    yield* git(repo, ["remote", "set-url", "--push", "upstream", "no-push"]);
  }
  yield* git(repo, ["fetch", "upstream", BASE_BRANCH, "--no-tags"]);
  // Brings a local main that is not checked out up to origin's, forward only.
  yield* git(repo, ["fetch", "origin", `${BASE_BRANCH}:${BASE_BRANCH}`, "--no-tags"], true);
});

/** Files a merge of `ours` and `theirs` would leave in conflict, without touching the checkout. */
const predictedConflicts = (repo: string, ours: string, theirs: string) =>
  git(repo, ["merge-tree", "--write-tree", "--name-only", ours, theirs], true).pipe(
    Effect.map((result) =>
      result.ok
        ? []
        : (result.stdout.split("\n\n")[0] ?? "")
            .split("\n")
            .slice(1)
            .filter((line) => line.length > 0),
    ),
  );

const Result = <A extends Schema.Struct.Fields>(fields: A) =>
  Schema.Union([
    Schema.Struct({ ok: Schema.Literal(true), ...fields }),
    Schema.Struct({ ok: Schema.Literal(false), error: Schema.String }),
  ]);

const asResult = <A extends object, E extends { readonly message: string }, R>(
  effect: Effect.Effect<A, E, R>,
) =>
  effect.pipe(
    Effect.map((value) => ({ ok: true as const, ...value })),
    Effect.catch((error) =>
      Effect.succeed({ ok: false as const, error: error.message.slice(0, 4_000) }),
    ),
  );

export const checkForkUpdates = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CHECK_FORK_UPDATES_CHANNEL,
  payload: Schema.Struct({ repo: Schema.String }),
  result: Result({
    behind: Schema.Number,
    ahead: Schema.Number,
    titles: Schema.Array(Schema.String),
    conflicts: Schema.Array(Schema.String),
  }),
  handler: Effect.fn("desktop.ipc.forkUpdates.check")(function* ({ repo }) {
    return yield* asResult(
      Effect.gen(function* () {
        yield* ensureUpstream(repo);
        const range = `${BASE_BRANCH}..upstream/${BASE_BRANCH}`;
        const behind = Number((yield* git(repo, ["rev-list", "--count", range])).stdout);
        const ahead = Number(
          (yield* git(repo, ["rev-list", "--count", `upstream/${BASE_BRANCH}..${BASE_BRANCH}`]))
            .stdout,
        );
        const log = yield* git(repo, ["log", "--no-merges", "--format=%s", "-n", "200", range]);
        const conflicts = yield* predictedConflicts(repo, BASE_BRANCH, `upstream/${BASE_BRANCH}`);
        return {
          behind,
          ahead,
          titles: log.stdout.length === 0 ? [] : log.stdout.split("\n"),
          conflicts,
        };
      }),
    );
  }),
});

export const prepareForkUpdate = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREPARE_FORK_UPDATE_CHANNEL,
  payload: Schema.Struct({ repo: Schema.String }),
  result: Result({
    branch: Schema.String,
    worktreePath: Schema.String,
    backupPath: Schema.String,
    conflicts: Schema.Array(Schema.String),
  }),
  handler: Effect.fn("desktop.ipc.forkUpdates.prepare")(function* ({ repo }) {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* asResult(
      Effect.gen(function* () {
        yield* ensureUpstream(repo);
        const now = DateTime.formatIso(yield* DateTime.now);
        const stamp = now.replaceAll(":", "-").replace(/\..*$/u, "");
        // The new version may migrate the database on its first start; this copy is the way back.
        const backupPath = `${environment.stateDir}-backup-${stamp}`;
        yield* fileSystem.copy(environment.stateDir, backupPath);
        const branch = `sync/upstream-${stamp.slice(0, 10)}-${stamp.slice(11, 16)}`;
        const worktreePath = path.join(
          path.dirname(repo),
          `${path.basename(repo)}-sync-${stamp.slice(0, 10)}`,
        );
        yield* git(repo, ["worktree", "add", "-b", branch, worktreePath, BASE_BRANCH]);
        const merge = yield* git(
          worktreePath,
          ["merge", "--no-edit", `upstream/${BASE_BRANCH}`],
          true,
        );
        const conflicts = merge.ok
          ? []
          : (yield* git(worktreePath, ["diff", "--name-only", "--diff-filter=U"])).stdout
              .split("\n")
              .filter((line) => line.length > 0);
        return { branch, worktreePath, backupPath, conflicts };
      }),
    );
  }),
});

export const applyForkUpdate = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.APPLY_FORK_UPDATE_CHANNEL,
  payload: Schema.Struct({ repo: Schema.String, branch: Schema.String }),
  result: Result({}),
  handler: Effect.fn("desktop.ipc.forkUpdates.apply")(function* ({ repo, branch }) {
    return yield* asResult(
      Effect.gen(function* () {
        const current = (yield* git(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout;
        const dirty = (yield* git(repo, ["status", "--porcelain", "--untracked-files=no"])).stdout;
        if (current === BASE_BRANCH) {
          if (dirty.length > 0) {
            return yield* new ForkUpdateError({ detail: `${repo} has uncommitted changes.` });
          }
          yield* git(repo, ["merge", "--ff-only", branch]);
        } else {
          // Moves main forward only; refuses anything else.
          yield* git(repo, ["fetch", ".", `${branch}:${BASE_BRANCH}`]);
        }
        return {};
      }),
    );
  }),
});

export const cancelForkUpdate = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CANCEL_FORK_UPDATE_CHANNEL,
  payload: Schema.Struct({
    repo: Schema.String,
    branch: Schema.String,
    worktreePath: Schema.String,
  }),
  result: Result({}),
  handler: Effect.fn("desktop.ipc.forkUpdates.cancel")(function* (input) {
    return yield* asResult(
      Effect.gen(function* () {
        yield* git(input.worktreePath, ["merge", "--abort"], true);
        yield* git(input.repo, ["worktree", "remove", "--force", input.worktreePath], true);
        yield* git(input.repo, ["branch", "-D", input.branch], true);
        return {};
      }),
    );
  }),
});
