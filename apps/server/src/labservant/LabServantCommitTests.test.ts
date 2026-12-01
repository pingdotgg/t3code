import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import type { LabServantAction, LabServantUpdate } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as LabServant from "./LabServant.ts";
import { layerTest, makeCheckouts, TestSettings } from "./LabServant.testkit.ts";
import * as LabServantExec from "./LabServantExec.ts";
import * as LabServantJobs from "./LabServantJobs.ts";
import * as LabServantStore from "./LabServantStore.ts";
import { databaseName } from "./lib/names.ts";

const MASTER = "a".repeat(40);
const COMMIT = "b".repeat(40);
const NAME = "labservant.amsterdam";
const ID = "test-owned-id";
const WEB: LabServant.LabServantCaller = { _tag: "web" };

interface RepositoryOptions {
  readonly migrations?: string;
  readonly dirty?: string;
  readonly branch?: string;
  readonly failReturn?: () => boolean;
  readonly localBranch?: string;
}

/** A checkout on master that can check COMMIT out detached; `calls` records every Git command. */
function repository(options: RepositoryOptions = {}) {
  const repo = { branch: options.branch ?? "master", head: MASTER, calls: [] as string[][] };
  const answer = (args: ReadonlyArray<string>): LabServantExec.FakeResult => {
    repo.calls.push([...args]);
    const [, command, ...rest] = args;
    if (command === "branch") return repo.branch;
    if (command === "rev-parse" && rest[0] === "HEAD") return repo.head;
    if (command === "rev-parse" && rest.includes("--verify")) {
      const name = rest.at(-1)!.replace(/\^\{commit\}$/, "");
      return name.startsWith("bbbb") ||
        (options.localBranch !== undefined && name === `refs/heads/${options.localBranch}`)
        ? COMMIT
        : { exitCode: 1 };
    }
    if (command === "status") return args.includes("-z") ? "" : (options.dirty ?? "");
    if (command === "diff")
      return rest.includes("database/migrations")
        ? (options.migrations ?? "")
        : `app/Thing.php\n${options.migrations ?? ""}`;
    if (command === "switch" && rest[0] === "--detach") {
      repo.branch = "";
      repo.head = COMMIT;
      return "";
    }
    if (command === "switch" && rest[0] === "master") {
      if (options.failReturn?.() === true)
        return { exitCode: 1, output: "git switch failed: index.lock exists" };
      repo.branch = "master";
      repo.head = MASTER;
      return "";
    }
    return "";
  };
  const git: LabServantExec.FakeRun = (call) => Effect.sync(() => answer(call.argv));
  return { repo, git };
}

type Respond = (
  call: LabServantExec.FakeCall,
  output: (chunk: string) => Effect.Effect<void>,
) => Effect.Effect<LabServantExec.FakeResult> | undefined;

const PROGRAMS = [
  "composer",
  "npm",
  "artisan config:clear",
  "artisan view:clear",
  "artisan package:discover",
  "artisan migrate",
  "artisan test",
];

const has = (call: LabServantExec.FakeCall, arg: string) => call.argv.includes(arg);
const switches = (calls: ReadonlyArray<ReadonlyArray<string>>) =>
  calls.filter((call) => call[1] === "switch").map((call) => call.slice(2).join(" "));

/**
 * A ready environment with its marker, `.env` and `.env.testing` over a temp source,
 * and `run`, which starts LabServant on that state (call it again to restart).
 */
const fixture = Effect.fn("test.fixture")(function* (
  git: LabServantExec.FakeRun,
  respond: Respond = () => undefined,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const checkouts = yield* makeCheckouts();
  const database = databaseName(NAME, ID);
  const envPath = path.join(checkouts.root, NAME);
  const env: LabServantStore.StoredEnvironment = {
    id: ID,
    name: NAME,
    path: envPath,
    client: "ACME",
    database,
    testDatabase: `${database}_test`,
    ownedDatabases: [database, `${database}_test`],
    status: "ready",
    createdAt: "2026-11-01T00:00:00.000Z",
    linked: false,
    sourceDatabase: "labservant_acme",
  };
  const dbConfig = (name: string) =>
    `DB_HOST=127.0.0.1\nDB_PORT=3306\nDB_USERNAME=root\nDB_CONNECTION=mysql\nDB_SOCKET=\nDB_DATABASE=${name}\n`;
  yield* fileSystem.makeDirectory(envPath, { recursive: true });
  yield* fileSystem.writeFileString(
    path.join(envPath, ".ls-manager.json"),
    JSON.stringify({ id: ID }),
  );
  yield* fileSystem.writeFileString(path.join(envPath, ".env"), dbConfig(database));
  yield* fileSystem.writeFileString(
    path.join(envPath, ".env.testing"),
    dbConfig(`${database}_test`),
  );
  yield* fileSystem.makeDirectory(path.join(checkouts.stateDir, "labservant"), { recursive: true });
  yield* fileSystem.writeFileString(
    path.join(checkouts.stateDir, "labservant", "state.json"),
    JSON.stringify({ version: 4, environments: [env], jobs: [] }),
  );
  const answer: LabServantExec.FakeRun = (call, output) =>
    respond(call, output) ?? Effect.succeed("");
  const fake = LabServantExec.makeFake({
    run: { git, ...Object.fromEntries(PROGRAMS.map((program) => [program, answer])) },
  });

  /** LabServant turned on over this state; ends (and lets go of the state) with `body`. */
  const run = <A, E>(
    body: (services: {
      readonly labservant: LabServant.LabServant["Service"];
      readonly jobs: LabServantJobs.LabServantJobs["Service"];
      readonly store: LabServantStore.LabServantStore["Service"];
    }) => Effect.Effect<A, E>,
  ) =>
    Effect.gen(function* () {
      const labservant = yield* LabServant.LabServant;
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
        if (update._tag === "snapshot" && update.snapshot.enabled) {
          assert.deepEqual(update.snapshot.configured, { ok: true });
          break;
        }
      }
      return yield* body({
        labservant,
        jobs: yield* LabServantJobs.LabServantJobs,
        store: yield* LabServantStore.LabServantStore,
      });
    }).pipe(Effect.provide(layerTest({ home: checkouts.home, exec: fake.layer })), Effect.scoped);

  return { env, calls: fake.calls, run, path: envPath };
});

/** Starts an action's job, waits for every job to end and returns the stored record. */
const finished = Effect.fn("test.finished")(function* (
  services: {
    readonly labservant: LabServant.LabServant["Service"];
    readonly jobs: LabServantJobs.LabServantJobs["Service"];
    readonly store: LabServantStore.LabServantStore["Service"];
  },
  action: LabServantAction,
) {
  const result = yield* services.labservant.act(action, WEB);
  assert.strictEqual(result._tag, "job");
  if (result._tag !== "job") return yield* Effect.die("expected a job");
  yield* services.jobs.awaitIdle;
  const state = yield* services.store.read;
  return state.jobs.find((job) => job.id === result.job.id)!;
});

const refusalText = (labservant: LabServant.LabServant["Service"], action: LabServantAction) =>
  labservant.act(action, WEB).pipe(
    Effect.flip,
    Effect.map((error) => error.message),
  );

const pendingReturn = (store: LabServantStore.LabServantStore["Service"]) =>
  store.read.pipe(
    Effect.map((state) => state.environments.find((env) => env.id === ID)?.pendingReturn),
  );

const testCommit = (input: {
  readonly commit: string;
  readonly files?: ReadonlyArray<string>;
  readonly filter?: string;
}): LabServantAction => ({ _tag: "testCommit", environmentId: ID, ...input });
const gitAction = (
  op: "checkout" | "master",
  extra: { readonly ref?: string; readonly migrate?: boolean } = {},
): LabServantAction => ({ _tag: "git", environmentId: ID, op, ...extra });

const commandFailure = (output: string): LabServantExec.FakeResult => ({ exitCode: 1, output });

describe("LabServantCommitTests", () => {
  it.effect(
    "testing a commit refuses a checkout that is not clean on master, before anything moves",
    () =>
      Effect.gen(function* () {
        for (const [state, expected] of [
          [{ branch: "feature/x" }, "is on feature/x, not master"],
          [{ dirty: "?? notes.txt" }, "uncommitted or untracked files: notes.txt"],
        ] as const) {
          const { repo, git } = repository(state);
          const f = yield* fixture(git);
          yield* f.run(({ labservant, store }) =>
            Effect.gen(function* () {
              expect(yield* refusalText(labservant, testCommit({ commit: COMMIT }))).toContain(
                expected,
              );
              expect(switches(repo.calls)).toEqual([]);
              expect(yield* pendingReturn(store)).toBeUndefined();
            }),
          );
        }
        const { repo, git } = repository();
        const f = yield* fixture(git);
        yield* f.run(({ labservant }) =>
          Effect.gen(function* () {
            expect(yield* refusalText(labservant, testCommit({ commit: "cccccccc" }))).toContain(
              "does not exist in the repository",
            );
            expect(
              yield* refusalText(labservant, testCommit({ commit: "--upload-pack=x" })),
            ).toContain("Pass a commit SHA");
            expect(switches(repo.calls)).toEqual([]);
          }),
        );
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect(
    "a commit without migration changes runs its tests and returns, never migrating either database",
    () =>
      Effect.gen(function* () {
        const { repo, git } = repository();
        const f = yield* fixture(git);
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.makeDirectory(`${f.path}/tests/Unit`, { recursive: true });
        yield* fileSystem.writeFileString(`${f.path}/tests/Unit/ThingTest.php`, "<?php\n");
        yield* f.run((services) =>
          Effect.gen(function* () {
            const job = yield* finished(
              services,
              testCommit({ commit: "bbbbbbbb", files: ["tests/Unit/ThingTest.php"] }),
            );
            expect(job.status).toBe("done");
            expect(job.summary).toBe(
              `PASS ${COMMIT.slice(0, 10)} ${NAME} · tests passed · back on master`,
            );
            expect(switches(repo.calls)).toEqual([`--detach ${COMMIT}`, "master"]);
            expect(f.calls.some((call) => has(call, "migrate"))).toBe(false);
            expect(f.calls.some((call) => has(call, "test-prepare-database"))).toBe(false);
            const run = f.calls.find((call) => has(call, "test"))!;
            expect(run.argv.slice(-3)).toEqual(["test", "--compact", "tests/Unit/ThingTest.php"]);
            expect(run.env.APP_ENV).toBe("testing");
            expect(yield* pendingReturn(services.store)).toBeUndefined();
          }),
        );
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect(
    "a commit with migration changes gets a rebuilt test database, and master gets its own back",
    () =>
      Effect.gen(function* () {
        const { git } = repository({
          migrations: "database/migrations/2026_11_12_000000_add_thing.php\n",
        });
        const f = yield* fixture(git);
        yield* f.run((services) =>
          Effect.gen(function* () {
            const job = yield* finished(services, testCommit({ commit: COMMIT }));
            expect(job.status).toBe("done");
            const order = f.calls
              .filter(
                (call) =>
                  has(call, "test-prepare-database") || call.argv.join(" ") === "composer test",
              )
              .map((call) => call.argv.join(" "));
            expect(order).toEqual([
              "composer test-prepare-database",
              "composer test",
              "composer test-prepare-database",
            ]);
            // The application database is never migrated; only the test database is rebuilt.
            expect(f.calls.some((call) => has(call, "migrate"))).toBe(false);
          }),
        );
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("failing tests still return the checkout to master and report FAIL", () =>
    Effect.gen(function* () {
      const { repo, git } = repository();
      const f = yield* fixture(git, (call, output) =>
        has(call, "test") && has(call, "--compact")
          ? output("  Tests:    1 failed, 2 passed (5 assertions)\n").pipe(
              Effect.as(commandFailure("Tests: 1 failed, 2 passed")),
            )
          : undefined,
      );
      yield* f.run((services) =>
        Effect.gen(function* () {
          const job = yield* finished(services, testCommit({ commit: COMMIT, filter: "Thing" }));
          expect(job.status).toBe("failed");
          expect(job.error).toBe(
            `FAIL ${COMMIT.slice(0, 10)} ${NAME} · 1 failed, 2 passed (5 assertions) · back on master`,
          );
          expect(repo.branch).toBe("master");
          expect(yield* pendingReturn(services.store)).toBeUndefined();
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect(
    "a return that fails keeps the record, and the next start returns the checkout to master",
    () =>
      Effect.gen(function* () {
        let failReturn = true;
        const { repo, git } = repository({
          migrations: "database/migrations/x.php\n",
          failReturn: () => failReturn,
        });
        const f = yield* fixture(git);
        const rebuilds = () => f.calls.filter((call) => has(call, "test-prepare-database")).length;
        yield* f.run((services) =>
          Effect.gen(function* () {
            const job = yield* finished(services, testCommit({ commit: COMMIT }));
            expect(job.status).toBe("failed");
            expect(job.error).toContain(
              `is left on ${COMMIT.slice(0, 10)}: returning to master failed`,
            );
            expect(yield* pendingReturn(services.store)).toEqual({
              commit: COMMIT,
              rebuildTests: true,
              migrate: false,
            });
            expect(repo.branch).toBe("");
          }),
        );

        failReturn = false;
        const before = rebuilds();
        yield* f.run(({ jobs, store }) =>
          Effect.gen(function* () {
            yield* jobs.awaitIdle;
            expect(repo.branch).toBe("master");
            expect(yield* pendingReturn(store)).toBeUndefined();
            expect(rebuilds()).toBe(before + 1);
            const last = (yield* store.read).jobs.at(-1);
            expect(last?.kind).toBe("return-to-master");
            expect(last?.status).toBe("done");
          }),
        );
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("a stopped commit test still returns the checkout to master", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const { repo, git } = repository();
      const f = yield* fixture(git, (call) =>
        has(call, "test")
          ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
          : undefined,
      );
      yield* f.run(({ labservant, jobs, store }) =>
        Effect.gen(function* () {
          const result = yield* labservant.act(
            testCommit({ commit: COMMIT, filter: "Thing" }),
            WEB,
          );
          if (result._tag !== "job") return yield* Effect.die("expected a job");
          yield* Deferred.await(started);
          yield* jobs.stop(result.job.id);
          yield* jobs.awaitIdle;
          const job = (yield* store.read).jobs.find((candidate) => candidate.id === result.job.id);
          expect(job?.status).toBe("cancelled");
          expect(repo.branch).toBe("master");
          expect(switches(repo.calls)).toEqual([`--detach ${COMMIT}`, "master"]);
          expect(yield* pendingReturn(store)).toBeUndefined();
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("a commit test that cannot prepare its run reports that, not failing tests", () =>
    Effect.gen(function* () {
      const { repo, git } = repository();
      const f = yield* fixture(git, (call) =>
        // Only while the commit is checked out, so the return to master still works.
        has(call, "config:clear") && repo.branch === ""
          ? Effect.succeed({ exitCode: 255, output: "PHP Fatal error" })
          : undefined,
      );
      yield* f.run((services) =>
        Effect.gen(function* () {
          const job = yield* finished(services, testCommit({ commit: COMMIT }));
          expect(job.status).toBe("failed");
          expect(job.error?.startsWith(`Could not test ${COMMIT.slice(0, 10)}:`)).toBe(true);
          expect(job.error).toContain("back on master");
          expect(f.calls.some((call) => call.argv.join(" ") === "composer test")).toBe(false);
          expect(repo.branch).toBe("master");
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});

describe("LabServantGitActions checkout and Back to master", () => {
  it.effect(
    "a branch a worktree holds is checked out detached with its migrations, and Back to master keeps them but rebuilds the test database",
    () =>
      Effect.gen(function* () {
        const { repo, git } = repository({
          localBranch: "fix/2311-dialog",
          migrations: "database/migrations/2026_11_12_000000_add_thing.php\n",
        });
        const f = yield* fixture(git);
        yield* f.run((services) =>
          Effect.gen(function* () {
            const checkout = yield* finished(
              services,
              gitAction("checkout", { ref: "fix/2311-dialog" }),
            );
            expect(checkout.status).toBe("done");
            expect(
              checkout.summary?.startsWith(
                `On local branch fix/2311-dialog at ${COMMIT.slice(0, 10)} (detached)`,
              ),
            ).toBe(true);
            expect(switches(repo.calls)).toEqual([`--detach ${COMMIT}`]);
            // The browser check needs the branch's schema: application and test databases are migrated.
            const migrations = f.calls
              .filter((call) => has(call, "migrate"))
              .map((call) => (has(call, "--env=testing") ? "test" : "app"));
            expect(migrations).toEqual(["app", "test"]);

            const back = yield* finished(services, gitAction("master"));
            expect(back.status).toBe("done");
            expect(repo.branch).toBe("master");
            expect(back.summary).toBe("Back on master · test database rebuilt");
            expect(yield* pendingReturn(services.store)).toBeUndefined();
            expect(f.calls.filter((call) => has(call, "test-prepare-database"))).toHaveLength(1);
            // No rollback: the branch's migrations stay in the application database.
            expect(
              f.calls.some((call) => call.argv.some((arg) => arg.startsWith("migrate:rollback"))),
            ).toBe(false);
          }),
        );
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect(
    "checking out refuses uncommitted changes and unknown references without moving the checkout",
    () =>
      Effect.gen(function* () {
        const { repo, git } = repository({ dirty: " M app/Thing.php" });
        const f = yield* fixture(git);
        yield* f.run((services) =>
          Effect.gen(function* () {
            const dirty = yield* finished(services, gitAction("checkout", { ref: "bbbbbbbb" }));
            expect(dirty.status).toBe("failed");
            expect(dirty.error).toContain("uncommitted changes in app/Thing.php");
            expect(
              yield* refusalText(services.labservant, gitAction("checkout", { ref: "--orphan" })),
            ).toContain("branch name or a commit SHA");
          }),
        );

        const clean = repository();
        const second = yield* fixture(clean.git);
        yield* second.run((services) =>
          Effect.gen(function* () {
            const unknown = yield* finished(
              services,
              gitAction("checkout", { ref: "fix/missing" }),
            );
            expect(unknown.status).toBe("failed");
            expect(unknown.error).toContain("fix/missing is not a branch or commit");
          }),
        );
        expect(switches([...repo.calls, ...clean.repo.calls])).toEqual([]);
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect(
    "a Back to master whose test-database rebuild fails is finished by the next Back to master",
    () =>
      Effect.gen(function* () {
        let failRebuild = true;
        const { repo, git } = repository({
          localBranch: "fix/2311-dialog",
          migrations: "database/migrations/x.php\n",
        });
        const f = yield* fixture(git, (call) =>
          has(call, "test-prepare-database") && failRebuild
            ? Effect.succeed(commandFailure("lock wait timeout"))
            : undefined,
        );
        const count = (arg: string) => f.calls.filter((call) => has(call, arg)).length;
        yield* f.run((services) =>
          Effect.gen(function* () {
            yield* finished(services, gitAction("checkout", { ref: "fix/2311-dialog" }));
            const first = yield* finished(services, gitAction("master"));
            expect(first.status).toBe("failed");
            expect(repo.branch).toBe("master");
            expect(yield* pendingReturn(services.store)).toEqual({
              commit: COMMIT,
              rebuildTests: true,
              migrate: true,
            });
            // The checkout must not move while the recorded return describes it.
            expect(
              yield* refusalText(services.labservant, gitAction("checkout", { ref: "bbbbbbbb" })),
            ).toContain(`return to master in ${NAME} did not finish`);

            failRebuild = false;
            const migrationsBefore = count("migrate");
            // The retry keeps the original choice to migrate, whatever it is asked now.
            const second = yield* finished(services, gitAction("master", { migrate: false }));
            expect(second.status).toBe("done");
            expect(count("migrate")).toBeGreaterThan(migrationsBefore);
            expect(yield* pendingReturn(services.store)).toBeUndefined();
            expect(count("test-prepare-database")).toBe(2);
            expect(yield* refusalText(services.labservant, gitAction("master"))).toContain(
              "already on master",
            );
          }),
        );
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});
