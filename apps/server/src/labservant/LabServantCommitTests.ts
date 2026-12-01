import {
  isLabServantRefusal,
  type LabServantError,
  type LabServantJobSummary,
  LabServantRefusal,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as LabServantCore from "./LabServantCore.ts";
import * as LabServantExec from "./LabServantExec.ts";
import { LabServantGit } from "./LabServantGit.ts";
import * as LabServantJobs from "./LabServantJobs.ts";
import { summarizeOutput } from "./LabServantMaintenance.ts";
import * as LabServantStore from "./LabServantStore.ts";
import type { StoredEnvironment } from "./LabServantStore.ts";
import * as LabServantSync from "./LabServantSync.ts";
import { shortName } from "./lib/names.ts";
import { stripAnsi } from "./lib/redaction.ts";

/** Tests on another commit and the return to master. Port of LS Manager's `commit-tests.ts`. */
export class LabServantCommitTests extends Context.Service<
  LabServantCommitTests,
  {
    /** Checks out `commit`, runs the tests and returns to master; records `pendingReturn` first. */
    readonly run: (
      environmentId: string,
      input: {
        readonly commit: string;
        readonly files?: ReadonlyArray<string>;
        readonly filter?: string;
      },
    ) => Effect.Effect<LabServantJobSummary, LabServantError>;
    readonly backToMaster: (
      environmentId: string,
      input: { readonly migrate?: boolean },
    ) => Effect.Effect<LabServantJobSummary, LabServantError>;
    /** Repair pass: finishes a `pendingReturn` left by a stop or crash. */
    readonly recover: (
      env: StoredEnvironment,
    ) => Effect.Effect<LabServantJobSummary, LabServantError>;
  }
>()("t3/labservant/LabServantCommitTests") {}

type PendingReturn = NonNullable<StoredEnvironment["pendingReturn"]>;

const NO_TESTS = /No tests (?:found|executed)/i;
const short = (sha: string) => sha.slice(0, 10);
const list = (items: ReadonlyArray<string>) =>
  `${items.slice(0, 10).join(", ")}${items.length > 10 ? ` and ${items.length - 10} more` : ""}`;
const messageOf = (error: { readonly message: string }) => stripAnsi(error.message);

/** Accepts a SHA or another commit reference, but nothing Git could read as an option or a range. */
function commitReference(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][\w./^~@-]{0,199}$/.test(value) ||
    value.includes("..") ||
    value.includes("@{")
  )
    throw new LabServantRefusal({
      reason: "invalid-input",
      detail: "Pass a commit SHA, for example t3 labservant test ghent --commit 1a2b3c4d.",
    });
  return value;
}

/** Test files inside tests/, as Pest takes them. */
function testFiles(value: unknown): ReadonlyArray<string> {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 50)
    throw new LabServantRefusal({ reason: "invalid-input", detail: "Pass up to 50 test files." });
  return value.map((file: unknown) => {
    if (typeof file !== "string" || !/^tests\/[\w./-]+\.php$/.test(file) || file.includes(".."))
      throw new LabServantRefusal({
        reason: "invalid-input",
        detail: `Choose test files inside tests/, not ${String(file)}.`,
      });
    return file;
  });
}

const validated = <A>(parse: () => A) =>
  Effect.try({
    try: parse,
    catch: (error) =>
      isLabServantRefusal(error)
        ? error
        : new LabServantRefusal({ reason: "invalid-input", detail: String(error) }),
  });

const make = Effect.gen(function* () {
  const core = yield* LabServantCore.LabServantCore;
  const exec = yield* LabServantExec.LabServantExec;
  const jobs = yield* LabServantJobs.LabServantJobs;
  const store = yield* LabServantStore.LabServantStore;
  const sync = yield* LabServantSync.LabServantSync;
  const git = yield* LabServantGit;
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;

  const always = { always: true } as const;

  const pendingOf = (environmentId: string) =>
    store.read.pipe(
      Effect.map(
        (state) => state.environments.find((env) => env.id === environmentId)?.pendingReturn,
      ),
    );

  /** On disk before the caller moves the checkout, so a crash leaves a return to finish (A3). */
  const setPending = (environmentId: string, value: PendingReturn | undefined) =>
    store.commit({ environments: [environmentId] }, (state) => {
      const env = state.environments.find((candidate) => candidate.id === environmentId);
      if (env === undefined) return;
      if (value === undefined) delete env.pendingReturn;
      else env.pendingReturn = value;
    });

  /** Changed and untracked files after restoring composer-generated ones; Finder's .DS_Store doesn't count. */
  const dirtyFiles = (path: string) =>
    git.restoreGenerated(path).pipe(
      Effect.andThen(git.changes(path)),
      Effect.map((changes) =>
        changes.map((change) => change.path).filter((file) => !/(^|\/)\.DS_Store$/.test(file)),
      ),
    );

  const assertOnCleanMaster = Effect.fn("LabServantCommitTests.assertOnCleanMaster")(function* (
    env: StoredEnvironment,
    path: string,
  ) {
    const branch = yield* git.currentBranch(path);
    if (branch !== "master")
      return yield* new LabServantRefusal({
        reason: "dirty-checkout",
        detail: `${env.name} is ${branch === null ? "on a detached commit" : `on ${branch}`}, not master. Switch it to master first (t3 labservant git ${shortName(env.name)} switch master); nothing was changed.`,
        environmentName: env.name,
      });
    const dirty = yield* dirtyFiles(path);
    if (dirty.length > 0)
      return yield* new LabServantRefusal({
        reason: "dirty-checkout",
        detail: `${env.name} has uncommitted or untracked files: ${list(dirty)}. Commit, move or discard them in ${path} first; nothing was changed.`,
        environmentName: env.name,
      });
  });

  /**
   * Puts the checkout back on master with the same refresh, and rebuilds the test
   * database when the run rebuilt it. Every step runs after a stop too; it checks the
   * current state first, so it can be repeated after an interruption.
   */
  const returnToMaster = Effect.fn("LabServantCommitTests.returnToMaster")(function* (
    env: StoredEnvironment,
    path: string,
    ctx: LabServantJobs.JobContext,
  ) {
    const testing = yield* pendingOf(env.id);
    if (testing === undefined) return;
    if ((yield* git.currentBranch(path)) !== "master") {
      const changed = yield* git.trackedChanges(path);
      if (changed.length > 0)
        return yield* new LabServantRefusal({
          reason: "dirty-checkout",
          detail: `uncommitted changes in ${list(changed)} would be carried to master. Discard them in ${path} first.`,
          environmentName: env.name,
        });
      yield* ctx.step("Return the checkout to master", () => git.checkoutMaster(path), always);
    }
    yield* sync.syncAfterChange(env, ctx, testing.commit, {
      migrate: testing.migrate === true,
      always: true,
    });
    if (testing.rebuildTests)
      yield* ctx.step(
        "Rebuild the test database for master",
        (step) => sync.prepareTestDatabase(env, step.output),
        always,
      );
    yield* setPending(env.id, undefined);
  });

  const runTests = Effect.fn("LabServantCommitTests.runTests")(function* (
    env: StoredEnvironment,
    path: string,
    ctx: LabServantJobs.JobContext,
    sha: string,
    files: ReadonlyArray<string>,
    filter: string,
  ) {
    // Pest skips test impact analysis only for a path it can find.
    for (const file of files)
      if (
        !(yield* fileSystem
          .exists(pathService.join(path, file))
          .pipe(Effect.orElseSucceed(() => false)))
      )
        return yield* new LabServantRefusal({
          reason: "invalid-input",
          detail: `${file} does not exist at ${short(sha)}.`,
          environmentName: env.name,
        });
    const named = files.length > 0 || filter !== "";
    const filterArgs = filter === "" ? [] : [`--filter=${filter}`];
    // Errors here mean the commit could not be tested, not that its tests failed.
    yield* ctx.step("Prepare the test run", () =>
      core.assertTestDatabase(env).pipe(
        // Cached configuration would ignore .env.testing.
        Effect.andThen(exec.artisan(path, ["config:clear"])),
      ),
    );
    let output = "";
    let passed = false;
    yield* ctx.step(
      named
        ? `Run ${[...files, ...filterArgs].join(" ")}`
        : "Run composer test (LabServant's default set)",
      (step) => {
        const onOutput = (chunk: string) =>
          Effect.suspend(() => {
            output += chunk;
            return step.output(chunk);
          });
        const command = named
          ? exec.artisan(path, ["test", "--compact", ...files, ...filterArgs], {
              appEnv: "testing",
              onOutput,
            })
          : exec.run(["composer", "test"], { cwd: path, env: { APP_ENV: "testing" }, onOutput });
        return command.pipe(
          Effect.andThen(
            Effect.suspend(() =>
              NO_TESTS.test(stripAnsi(output))
                ? Effect.fail(
                    new LabServantRefusal({
                      reason: "invalid-input",
                      detail: "No tests matched the files or filter.",
                    }),
                  )
                : Effect.sync(() => {
                    passed = true;
                  }),
            ),
          ),
        );
      },
      // A failing suite is the result, not an error: the job goes on to return to master.
      { optional: true },
    );
    const noTests = NO_TESTS.test(stripAnsi(output));
    return {
      passed,
      summary: noTests
        ? "no tests matched"
        : (summarizeOutput(output) ?? (passed ? "tests passed" : "tests failed")),
    };
  });

  const run = Effect.fn("LabServantCommitTests.run")(function* (
    environmentId: string,
    input: {
      readonly commit: string;
      readonly files?: ReadonlyArray<string>;
      readonly filter?: string;
    },
  ) {
    const reference = yield* validated(() => commitReference(input.commit));
    const files = yield* validated(() => testFiles(input.files));
    const filter = input.filter?.trim() ?? "";
    if (filter.length > 200 || /[\r\n]/.test(filter))
      return yield* new LabServantRefusal({
        reason: "invalid-input",
        detail: "Provide a test name filter of at most 200 characters.",
      });
    const env = yield* core.environment(environmentId);
    const { path } = yield* core.workingPath(env.id, { allowBusy: true });
    yield* core.assertApplicationDatabase(env);
    yield* core.assertTestDatabase(env);
    // Refuse early when nothing runs; otherwise the job checks once it starts (an unfinished run is returned first).
    if (env.pendingReturn === undefined && Option.isNone(yield* jobs.active(env.id)))
      yield* assertOnCleanMaster(env, path);
    const sha = yield* git.resolveCommit(path, reference);
    if (sha === null)
      return yield* new LabServantRefusal({
        reason: "not-found",
        detail: `Commit ${reference} does not exist in the repository of ${env.name}. Commit it in a worktree of ${path} (worktrees share its repository) or fetch it there.`,
        environmentName: env.name,
      });

    const program = (ctx: LabServantJobs.JobContext) =>
      // Only the test part can be stopped; the return to master always runs to the end.
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          yield* returnToMaster(env, path, ctx);
          yield* restore(assertOnCleanMaster(env, path));
          const base = yield* git.headOf(path);
          const migrations = yield* git.migrationsDiffer(path, base, sha);
          yield* setPending(env.id, { commit: sha, rebuildTests: false, migrate: false });

          let outcome: { readonly passed: boolean; readonly summary: string } | undefined;
          const tested = yield* restore(
            Effect.gen(function* () {
              yield* ctx.step(`Check out ${short(sha)} detached`, () =>
                git.checkoutDetached(path, sha),
              );
              yield* sync.syncAfterChange(env, ctx, base, { migrate: false });
              if (migrations) {
                // Recorded first: a partly rebuilt test database must be rebuilt for master too.
                yield* setPending(env.id, { commit: sha, rebuildTests: true, migrate: false });
                yield* ctx.step("Rebuild the test database for this commit's migrations", (step) =>
                  sync.prepareTestDatabase(env, step.output),
                );
              }
              outcome = yield* runTests(env, path, ctx, sha, files, filter);
            }),
          ).pipe(Effect.exit);

          const result =
            outcome === undefined
              ? ""
              : `${outcome.passed ? "PASS" : "FAIL"} ${short(sha)} ${env.name} · ${outcome.summary}`;
          const returned = yield* returnToMaster(env, path, ctx).pipe(Effect.exit);
          // The refresh steps leave their own summary; the result replaces it.
          yield* ctx.summary("");
          if (Exit.isFailure(returned)) {
            const error = Exit.findErrorOption(returned);
            const reason = Option.isSome(error) ? messageOf(error.value) : "it was interrupted.";
            return yield* new LabServantRefusal({
              reason: "pending-return",
              detail: `${result === "" ? "" : `${result} · `}${env.name} is left on ${short(sha)}: returning to master failed: ${reason} Run the test command again to finish the return, or switch to master in the Git tab and reset the test database.`,
              environmentName: env.name,
            });
          }
          if (Exit.isFailure(tested)) {
            const error = Exit.findErrorOption(tested);
            if (
              Exit.hasInterrupts(tested) ||
              (Option.isSome(error) && error.value._tag === "LabServantJobStopped")
            )
              return yield* Effect.interrupt;
            const reason = Option.isSome(error) ? messageOf(error.value) : "unexpected error.";
            return yield* new LabServantRefusal({
              reason: "invalid-input",
              detail: `Could not test ${short(sha)}: ${reason} ${env.name} is back on master.`,
              environmentName: env.name,
            });
          }
          if (outcome !== undefined && !outcome.passed)
            return yield* new LabServantRefusal({
              reason: "invalid-input",
              detail: `${result} · back on master`,
              environmentName: env.name,
            });
          yield* ctx.summary(`${result} · back on master`);
        }),
      );

    return yield* jobs.enqueue(
      env.id,
      {
        kind: "test-commit",
        title: `Test ${short(sha)} · ${shortName(env.name)}`,
        interruptible: true,
      },
      program,
    );
  });

  /**
   * The commit it leaves is recorded first, so the next Back to master, commit test or
   * start finishes an interrupted return. The application database keeps that commit's
   * migrations (no rollback); the test database is rebuilt when the migrations differ.
   */
  const backToMaster = Effect.fn("LabServantCommitTests.backToMaster")(function* (
    environmentId: string,
    input: { readonly migrate?: boolean },
  ) {
    const env = yield* core.environment(environmentId);
    const { path } = yield* core.workingPath(env.id);
    yield* core.assertApplicationDatabase(env);
    if (env.pendingReturn === undefined && (yield* git.currentBranch(path)) === "master")
      return yield* new LabServantRefusal({
        reason: "invalid-input",
        detail: `${env.name} is already on master.`,
        environmentName: env.name,
      });
    return yield* jobs.enqueue(
      env.id,
      { kind: "git:master", title: `Back to master · ${shortName(env.name)}` },
      (ctx) =>
        Effect.gen(function* () {
          let pending = yield* pendingOf(env.id);
          if (pending === undefined) {
            const changed = yield* git.trackedChanges(path);
            if (changed.length > 0)
              return yield* new LabServantRefusal({
                reason: "dirty-checkout",
                detail: `${env.name} has uncommitted changes in ${list(changed)}. Commit or discard them first; nothing was changed.`,
                environmentName: env.name,
              });
            const commit = yield* git.headOf(path);
            pending = {
              commit,
              rebuildTests: yield* git.migrationsDiffer(path, commit, "master"),
              migrate: input.migrate !== false,
            };
            yield* setPending(env.id, pending);
          }
          // A pending return keeps the choices it was started with.
          yield* returnToMaster(env, path, ctx);
          yield* ctx.summary(
            `Back on master${pending.rebuildTests ? " · test database rebuilt" : ""}`,
          );
        }),
    );
  });

  /** Finishes a return to master that could not finish, for example after a restart. */
  const recover = Effect.fn("LabServantCommitTests.recover")(function* (env: StoredEnvironment) {
    const path = yield* core.ownedPath(env);
    return yield* jobs.enqueue(
      env.id,
      {
        kind: "return-to-master",
        title: `Return ${shortName(env.name)} to master after an interrupted run`,
      },
      (ctx) => returnToMaster(env, path, ctx),
    );
  });

  return LabServantCommitTests.of({ run, backToMaster, recover });
});

export const layer = Layer.effect(LabServantCommitTests, make);
