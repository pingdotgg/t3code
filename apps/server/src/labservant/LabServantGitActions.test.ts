import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import type { LabServantAction, LabServantUpdate } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as LabServant from "./LabServant.ts";
import { layerTest, makeCheckouts, TestSettings } from "./LabServant.testkit.ts";
import * as LabServantExec from "./LabServantExec.ts";
import * as LabServantJobs from "./LabServantJobs.ts";
import * as LabServantStore from "./LabServantStore.ts";
import { databaseName } from "./lib/names.ts";

const NAME = "labservant.amsterdam";
const ID = "git-actions-id";
const WEB: LabServant.LabServantCaller = { _tag: "web" };
const database = databaseName(NAME, ID);
const dbConfig = (name: string) =>
  `DB_HOST=127.0.0.1\nDB_PORT=3306\nDB_USERNAME=root\nDB_CONNECTION=mysql\nDB_SOCKET=\nDB_DATABASE=${name}\n`;

const realExec = Effect.service(LabServantExec.LabServantExec).pipe(
  Effect.provide(LabServantExec.layer.pipe(Layer.provide(NodeServices.layer))),
);

/** Git runs for real; everything a sync runs afterwards (composer, artisan) is recorded. */
const realGit: LabServantExec.FakeRun = (call) =>
  realExec.pipe(
    Effect.flatMap((exec) => exec.run(call.argv, { cwd: call.cwd })),
    Effect.catchTags({
      LabServantCommandError: (error) =>
        Effect.succeed({ exitCode: error.exitCode ?? 1, output: error.output }),
    }),
  );

const SYNC_PROGRAMS = [
  "composer",
  "artisan config:clear",
  "artisan view:clear",
  "artisan package:discover",
  "artisan migrate",
];

/**
 * An upstream repository pushed to a bare remote, and a ready environment cloned from
 * it with its marker and `.env` files. `advance` commits upstream and pushes, as
 * another developer merging to master.
 */
const fixture = Effect.fn("test.fixture")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const exec = yield* realExec;
  const checkouts = yield* makeCheckouts();
  const upstream = path.join(checkouts.base, "upstream");
  const remote = path.join(checkouts.base, "remote.git");
  const envPath = path.join(checkouts.root, NAME);
  const git = (args: ReadonlyArray<string>, cwd = upstream) =>
    exec.run(["git", ...args], { cwd }).pipe(Effect.map((out) => out.trim()));
  const write = (file: string, text: string) =>
    fileSystem
      .makeDirectory(path.dirname(file), { recursive: true })
      .pipe(Effect.andThen(fileSystem.writeFileString(file, text)));
  const identify = (cwd: string) =>
    git(["config", "user.name", "LabServant Test"], cwd).pipe(
      Effect.andThen(git(["config", "user.email", "test@example.invalid"], cwd)),
    );
  const commit = (cwd: string, files: Record<string, string>, message: string) =>
    Effect.gen(function* () {
      for (const [file, text] of Object.entries(files)) yield* write(path.join(cwd, file), text);
      yield* git(["add", "-A"], cwd);
      yield* git(["commit", "-m", message], cwd);
    });

  yield* fileSystem.makeDirectory(upstream, { recursive: true });
  yield* git(["init", "-b", "master"]);
  yield* identify(upstream);
  yield* commit(
    upstream,
    { "app/Thing.php": "<?php // one\n", ".gitignore": ".env\n.env.testing\n.ls-manager.json\n" },
    "initial",
  );
  yield* git(["clone", "--bare", upstream, remote]);
  yield* git(["remote", "add", "origin", remote]);
  yield* git(["clone", remote, envPath], checkouts.base);
  yield* identify(envPath);
  yield* write(path.join(envPath, ".ls-manager.json"), JSON.stringify({ id: ID }));
  yield* write(path.join(envPath, ".env"), dbConfig(database));
  yield* write(path.join(envPath, ".env.testing"), dbConfig(`${database}_test`));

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
  yield* write(
    path.join(checkouts.stateDir, "labservant", "state.json"),
    JSON.stringify({ version: 4, environments: [env], jobs: [] }),
  );
  const fake = LabServantExec.makeFake({
    run: {
      git: realGit,
      ...Object.fromEntries(SYNC_PROGRAMS.map((program) => [program, () => Effect.succeed("")])),
    },
  });

  const advance = (files: Record<string, string>, message: string) =>
    commit(upstream, files, message).pipe(Effect.andThen(git(["push", "origin", "master"])));

  /** LabServant turned on over this state for the length of `body`. */
  const run = <A, E>(
    body: (services: {
      readonly act: (action: LabServantAction) => ReturnType<typeof finished>;
      readonly refusal: (action: LabServantAction) => Effect.Effect<string>;
    }) => Effect.Effect<A, E>,
  ) =>
    Effect.gen(function* () {
      const labservant = yield* LabServant.LabServant;
      const jobs = yield* LabServantJobs.LabServantJobs;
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
        if (update._tag === "snapshot" && update.snapshot.enabled) break;
      }
      return yield* body({
        act: (action) => finished(labservant, jobs, action),
        refusal: (action) =>
          labservant.act(action, WEB).pipe(
            Effect.flip,
            Effect.map((error) => (error._tag === "LabServantRefusal" ? error.reason : error._tag)),
            Effect.orElseSucceed(() => "no refusal"),
          ),
      });
    }).pipe(Effect.provide(layerTest({ home: checkouts.home, exec: fake.layer })), Effect.scoped);

  const migrations = () =>
    fake.calls
      .filter((call) => LabServantExec.commandLabel(call.argv) === "artisan migrate")
      .map((call) => (call.argv.includes("--env=testing") ? "test" : "app"));

  return { env, envPath, upstream, git, commit, advance, run, migrations };
});

/** Starts an action's job and returns its detail once every job has ended. */
const finished = Effect.fn("test.finished")(function* (
  labservant: LabServant.LabServant["Service"],
  jobs: LabServantJobs.LabServantJobs["Service"],
  action: LabServantAction,
) {
  const result = yield* labservant.act(action, WEB);
  assert.strictEqual(result._tag, "job");
  if (result._tag !== "job") return yield* Effect.die("expected a job");
  yield* jobs.awaitIdle;
  return yield* jobs.detail(result.job.id);
});

const git = (op: "pull" | "merge-master" | "switch", extra: Record<string, unknown> = {}) =>
  ({ _tag: "git", environmentId: ID, op, ...extra }) as LabServantAction;

describe("LabServantGitActions jobs", () => {
  it.effect("pull fast-forwards the branch, then migrates both databases for new migrations", () =>
    Effect.gen(function* () {
      const repo = yield* fixture();
      yield* repo.advance(
        { "database/migrations/2026_11_01_000000_add_notes.php": "<?php\n" },
        "add notes",
      );
      yield* repo.run(({ act }) =>
        Effect.gen(function* () {
          const job = yield* act(git("pull"));
          expect(job.error).toBeUndefined();
          expect(job.status).toBe("done");
          expect(job.summary).toContain("1 migration file changed and migrated");
          expect(yield* repo.git(["rev-parse", "HEAD"], repo.envPath)).toBe(
            yield* repo.git(["rev-parse", "HEAD"]),
          );
          expect(repo.migrations()).toEqual(["app", "test"]);

          const again = yield* act(git("pull"));
          expect(again.summary).toBe("Already up to date");
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect(
    "pull without migrating leaves the schema alone, and a branch without upstream fails",
    () =>
      Effect.gen(function* () {
        const repo = yield* fixture();
        yield* repo.advance(
          { "database/migrations/2026_11_02_000000_more.php": "<?php\n" },
          "more",
        );
        yield* repo.git(["switch", "-c", "feature/local-only"], repo.envPath);
        yield* repo.run(({ act }) =>
          Effect.gen(function* () {
            const orphan = yield* act(git("pull"));
            expect(orphan.status).toBe("failed");
            expect(orphan.error).toContain("has no upstream branch");
            yield* repo.git(["switch", "master"], repo.envPath);
            const job = yield* act(git("pull", { migrate: false }));
            expect(job.status).toBe("done");
            expect(job.summary).toContain("1 migration file changed");
            expect(job.summary).not.toContain("migrated");
            expect(repo.migrations()).toEqual([]);
          }),
        );
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("merge master brings master into the branch, and aborts a conflict untouched", () =>
    Effect.gen(function* () {
      const repo = yield* fixture();
      yield* repo.git(["switch", "-c", "feature/notes"], repo.envPath);
      yield* repo.commit(repo.envPath, { "app/Notes.php": "<?php // notes\n" }, "notes");
      yield* repo.advance({ "app/Other.php": "<?php // other\n" }, "other");
      yield* repo.run(({ act }) =>
        Effect.gen(function* () {
          const merged = yield* act(git("merge-master"));
          expect(merged.error).toBeUndefined();
          expect(merged.status).toBe("done");
          expect(yield* repo.git(["branch", "--show-current"], repo.envPath)).toBe("feature/notes");
          expect(
            yield* repo.git(["ls-files", "app/Other.php", "app/Notes.php"], repo.envPath),
          ).toBe("app/Notes.php\napp/Other.php");

          yield* repo.commit(repo.envPath, { "app/Thing.php": "<?php // mine\n" }, "mine");
          yield* repo.advance({ "app/Thing.php": "<?php // theirs\n" }, "theirs");
          const head = yield* repo.git(["rev-parse", "HEAD"], repo.envPath);
          const conflict = yield* act(git("merge-master"));
          expect(conflict.status).toBe("failed");
          expect(conflict.error).toContain("stopped on conflicts and was aborted");
          expect(yield* repo.git(["rev-parse", "HEAD"], repo.envPath)).toBe(head);
          expect(yield* repo.git(["status", "--porcelain"], repo.envPath)).toBe("");
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect(
    "switch moves to a pushed branch or creates one from master, and refuses a taken name",
    () =>
      Effect.gen(function* () {
        const repo = yield* fixture();
        // Another developer pushes a branch.
        yield* repo.git(["switch", "-c", "feature/pushed"]);
        yield* repo.commit(repo.upstream, { "app/Pushed.php": "<?php\n" }, "pushed");
        yield* repo.git(["push", "origin", "feature/pushed"]);
        yield* repo.git(["switch", "master"]);
        yield* repo.run(({ act, refusal }) =>
          Effect.gen(function* () {
            const switched = yield* act(git("switch", { branch: "feature/pushed" }));
            expect(switched.error).toBeUndefined();
            expect(switched.status).toBe("done");
            expect(yield* repo.git(["branch", "--show-current"], repo.envPath)).toBe(
              "feature/pushed",
            );

            const created = yield* act(git("switch", { branch: "feature/new-work", create: true }));
            expect(created.status).toBe("done");
            expect(yield* repo.git(["branch", "--show-current"], repo.envPath)).toBe(
              "feature/new-work",
            );

            const taken = yield* act(git("switch", { branch: "feature/pushed", create: true }));
            expect(taken.status).toBe("failed");
            expect(taken.error).toContain("already exists");
            expect(yield* refusal(git("switch", { branch: "-x" }))).toBe("invalid-branch");
          }),
        );
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});
