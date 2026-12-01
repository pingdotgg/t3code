import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, LabServantCommandError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as LabServantCore from "./LabServantCore.ts";
import * as LabServantExec from "./LabServantExec.ts";
import * as LabServantGit from "./LabServantGit.ts";
import * as LabServantJobs from "./LabServantJobs.ts";
import * as LabServantStore from "./LabServantStore.ts";

const IDENTITY = {
  GIT_AUTHOR_NAME: "Manager Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Manager Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};

/** Commands the service ran, and a switch that makes every fetch fail as if offline. */
interface Tracker {
  offline: boolean;
  readonly cwds: Array<string>;
}

/** Real Git over the real exec, with the tracker in front of it. */
const trackedExec = (tracker: Tracker) =>
  Layer.effect(
    LabServantExec.LabServantExec,
    Effect.gen(function* () {
      const real = yield* LabServantExec.LabServantExec;
      return LabServantExec.LabServantExec.of({
        ...real,
        run: (argv, options) => {
          tracker.cwds.push(options.cwd);
          return tracker.offline && argv[1] === "fetch"
            ? Effect.fail(
                new LabServantCommandError({
                  command: "git",
                  exitCode: 128,
                  signal: null,
                  output: "offline",
                }),
              )
            : real.run(argv, options);
        },
      });
    }),
  ).pipe(Layer.provide(LabServantExec.layer));

/**
 * LS Manager's fixture: an upstream repository, its bare remote, a full source clone and
 * a shallow environment clone on master.
 */
const setup = Effect.fn("test.setup")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const exec = yield* LabServantExec.LabServantExec;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-labservant-git-" });
  const upstream = path.join(root, "upstream");
  yield* fileSystem.makeDirectory(upstream);
  const git = (args: ReadonlyArray<string>, cwd = upstream) =>
    exec.run(["git", ...args], { cwd, env: IDENTITY }).pipe(Effect.map((out) => out.trimEnd()));
  const write = (file: string, text: string) =>
    fileSystem
      .makeDirectory(path.dirname(file), { recursive: true })
      .pipe(Effect.andThen(fileSystem.writeFileString(file, text)));
  const read = (file: string) => fileSystem.readFileString(file);
  yield* git(["init", "-b", "master"]);
  yield* write(path.join(upstream, "file.txt"), "first");
  yield* git(["add", "."]);
  yield* git(["commit", "-m", "initial"]);
  const remote = path.join(root, "remote.git");
  yield* git(["clone", "--bare", upstream, remote]);
  yield* git(["remote", "add", "origin", remote]);
  const source = path.join(root, "source");
  yield* git(["clone", remote, source]);
  const environment = path.join(root, "environment");
  yield* git(["clone", "--depth", "1", `file://${remote}`, environment]);
  const env: LabServantStore.StoredEnvironment = {
    id: "fixture",
    name: "labservant.fixture",
    path: environment,
    client: "ACME",
    database: "",
    testDatabase: "",
    ownedDatabases: [],
    status: "ready",
    createdAt: "2026-11-01T00:00:00.000Z",
    linked: false,
    sourceDatabase: "",
  };
  return { root, upstream, remote, source, environment, env, git, write, read, path };
});

type Fixture = Effect.Success<ReturnType<typeof setup>>;

/** The Git service over the fixture's source, with `env` as the only environment. */
const withGit = <A, E>(
  body: (input: {
    readonly f: Fixture;
    readonly service: LabServantGit.LabServantGit["Service"];
    readonly tracker: Tracker;
  }) => Effect.Effect<A, E, FileSystem.FileSystem | LabServantExec.LabServantExec>,
) =>
  Effect.gen(function* () {
    const f = yield* setup();
    const tracker: Tracker = { offline: false, cwds: [] };
    const state: LabServantStore.LabServantState = {
      version: 4,
      environments: [f.env],
      jobs: [],
    };
    const dependencies = Layer.mergeAll(
      Layer.mock(LabServantCore.LabServantCore)({
        context: Effect.succeed({
          sourcePath: f.source,
          root: f.root,
          prefs: DEFAULT_SERVER_SETTINGS.labservant,
          sourceEnv: {},
        }),
      }),
      Layer.mock(LabServantStore.LabServantStore)({
        directory: f.root,
        read: Effect.succeed(state),
      }),
      Layer.mock(LabServantJobs.LabServantJobs)({
        lock: (_name, _limit, effect) => effect,
      }),
      trackedExec(tracker),
    ).pipe(Layer.provideMerge(NodeServices.layer));
    return yield* LabServantGit.LabServantGit.pipe(
      Effect.flatMap((service) => body({ f, service, tracker })),
      Effect.provide(LabServantGit.layer.pipe(Layer.provide(dependencies))),
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        LabServantExec.layer.pipe(Layer.provide(NodeServices.layer)),
      ),
    ),
    Effect.scoped,
  );

const failureMessage = <A, E extends { readonly message: string }, R>(
  effect: Effect.Effect<A, E, R>,
) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.message),
  );

/** A development clone of master (or `branch`) next to the fixture. */
const developmentClone = Effect.fn("test.developmentClone")(function* (
  f: Fixture,
  service: LabServantGit.LabServantGit["Service"],
  branch = "master",
) {
  const target = f.path.join(f.root, `development-${branch.replace(/\W/g, "-")}`);
  yield* service.clone({ source: f.source, target, branch, log: () => Effect.void });
  return target;
});

describe("LabServantGit", () => {
  it.live(
    "compares shallow checkouts and local unpushed commits accurately without changing their branches or shallow metadata",
    () =>
      withGit(({ f, service }) =>
        Effect.gen(function* () {
          const shallow = yield* f.read(f.path.join(f.environment, ".git/shallow"));
          yield* f.git(["switch", "-c", "feature/local"], f.environment);
          yield* f.write(f.path.join(f.environment, "local.txt"), "local");
          yield* f.git(["add", "."], f.environment);
          yield* f.git(["commit", "-m", "local work"], f.environment);
          yield* f.write(f.path.join(f.upstream, "file.txt"), "second");
          yield* f.git(["add", "."]);
          yield* f.git(["commit", "-m", "master advanced"]);
          yield* f.git(["push", "origin", "master"]);
          yield* f.write(f.path.join(f.environment, "untracked.txt"), "dirty");
          const state = yield* service.snapshot();
          expect(state.environments.fixture).toMatchObject({
            branch: "feature/local",
            ahead: 1,
            behind: 1,
            changedFiles: 1,
          });
          expect(state.source).toMatchObject({ ahead: 0, behind: 1, changedFiles: 0 });
          expect(yield* f.read(f.path.join(f.environment, ".git/shallow"))).toBe(shallow);
          expect(yield* f.git(["branch", "--show-current"], f.environment)).toBe("feature/local");
        }),
      ),
  );

  it.live("missing remote access retains the last known comparison with an explicit warning", () =>
    withGit(({ service, tracker }) =>
      Effect.gen(function* () {
        const first = yield* service.snapshot();
        tracker.offline = true;
        const second = yield* service.snapshot({ remote: true });
        expect(second.checkedAt).toBe(first.checkedAt);
        expect(second.remoteError).toContain("last successful fetch");
        expect(second.environments.fixture?.behind).toBe(0);
      }),
    ),
  );

  it.live("skips Git inspection during setup and checks the checkout once ready", () =>
    withGit(({ f, service, tracker }) =>
      Effect.gen(function* () {
        f.env.status = "creating";
        expect((yield* service.snapshot()).environments.fixture).toBeUndefined();
        expect(tracker.cwds).not.toContain(f.environment);
        f.env.status = "ready";
        expect((yield* service.snapshot()).environments.fixture?.branch).toBe("master");
        expect(tracker.cwds).toContain(f.environment);
      }),
    ),
  );

  it.live(
    "development clones have complete independent history and fast-forward a stale source",
    () =>
      withGit(({ f, service }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const sourceHead = yield* f.git(["rev-parse", "HEAD"], f.source);
          yield* f.write(f.path.join(f.upstream, "file.txt"), "remote advanced");
          yield* f.git(["commit", "-am", "advance master"]);
          yield* f.git(["push", "origin", "master"]);
          const target = yield* developmentClone(f, service);
          expect(yield* f.git(["rev-parse", "--is-shallow-repository"], target)).toBe("false");
          expect(
            yield* f.git(["rev-list", "--left-right", "--count", "HEAD...origin/master"], target),
          ).toBe("0\t0");
          expect(yield* f.git(["rev-list", "--count", "HEAD"], target)).toBe("2");
          expect(yield* f.git(["remote", "get-url", "origin"], target)).toBe(f.remote);
          expect(yield* f.git(["rev-parse", "--abbrev-ref", "@{upstream}"], target)).toBe(
            "origin/master",
          );
          expect(yield* f.git(["status", "--porcelain"], target)).toBe("");
          expect(yield* f.git(["rev-parse", "HEAD"], f.source)).toBe(sourceHead);
          yield* fileSystem.remove(f.source, { recursive: true });
          yield* f.git(["fsck", "--full"], target);
          expect(yield* f.git(["show", "HEAD~1:file.txt"], target)).toBe("first");
        }),
      ),
  );

  it.live("existing remote branches are checked out with their history and upstream", () =>
    withGit(({ f, service }) =>
      Effect.gen(function* () {
        yield* f.git(["switch", "-c", "feature/existing"]);
        yield* f.write(f.path.join(f.upstream, "feature.txt"), "remote feature");
        yield* f.git(["add", "."]);
        yield* f.git(["commit", "-m", "feature work"]);
        yield* f.git(["push", "origin", "feature/existing"]);
        const target = yield* developmentClone(f, service, "feature/existing");
        expect(yield* f.read(f.path.join(target, "feature.txt"))).toBe("remote feature");
        expect(yield* f.git(["rev-parse", "--abbrev-ref", "@{upstream}"], target)).toBe(
          "origin/feature/existing",
        );
        expect(yield* f.git(["merge-base", "HEAD", "origin/master"], target)).toBe(
          yield* f.git(["rev-parse", "origin/master"], target),
        );
      }),
    ),
  );

  it.live("new feature branches do not inherit master as their push upstream", () =>
    withGit(({ f, service }) =>
      Effect.gen(function* () {
        const target = yield* developmentClone(f, service, "fix/new");
        expect(yield* f.git(["branch", "--show-current"], target)).toBe("fix/new");
        expect(
          yield* f.git(["for-each-ref", "--format=%(upstream)", "refs/heads/fix/new"], target),
        ).toBe("");
        expect(yield* f.git(["rev-parse", "HEAD"], target)).toBe(
          yield* f.git(["rev-parse", "origin/master"], target),
        );
      }),
    ),
  );

  it.live("cloning refuses unpublished source commits and preserves the source", () =>
    withGit(({ f, service }) =>
      Effect.gen(function* () {
        yield* f.write(f.path.join(f.source, "private.txt"), "unpublished");
        yield* f.git(["add", "."], f.source);
        yield* f.git(["commit", "-m", "unpublished work"], f.source);
        const head = yield* f.git(["rev-parse", "HEAD"], f.source);
        expect(yield* failureMessage(developmentClone(f, service))).toContain(
          "unpublished commits",
        );
        expect(yield* f.git(["rev-parse", "HEAD"], f.source)).toBe(head);
        expect(yield* f.git(["rev-parse", "master"], f.remote)).not.toBe(head);
      }),
    ),
  );

  it.live("cloning rejects dirty, shallow and non-master sources before creating a checkout", () =>
    withGit(({ f, service }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const target = f.path.join(f.root, "development");
        const clone = (source: string) =>
          failureMessage(
            service.clone({ source, target, branch: "master", log: () => Effect.void }),
          );
        expect(yield* clone(f.environment)).toContain("incomplete");
        yield* f.write(f.path.join(f.source, "untracked.txt"), "keep me");
        expect(yield* clone(f.source)).toContain("local changes");
        yield* fileSystem.remove(f.path.join(f.source, "untracked.txt"));
        yield* f.git(["switch", "-c", "feature/source"], f.source);
        expect(yield* clone(f.source)).toContain("stay on master");
        expect(yield* fileSystem.exists(f.path.join(target, ".git/HEAD"))).toBe(false);
      }),
    ),
  );

  it.live("switching creates new branches from origin/master and refuses uncommitted work", () =>
    withGit(({ f, service }) =>
      Effect.gen(function* () {
        const target = yield* developmentClone(f, service);
        yield* service.switchBranch(target, "feature/new-thing", { create: true });
        expect(yield* f.git(["branch", "--show-current"], target)).toBe("feature/new-thing");
        expect(
          yield* failureMessage(
            service.switchBranch(target, "feature/new-thing", { create: true }),
          ),
        ).toContain("already exists");
        yield* f.write(f.path.join(target, "file.txt"), "edited");
        expect(yield* failureMessage(service.switchBranch(target, "master"))).toContain(
          "uncommitted changes",
        );
        expect(yield* f.git(["branch", "--show-current"], target)).toBe("feature/new-thing");
      }),
    ),
  );

  it.live("switching to a remote branch tracks it, and pull only fast-forwards", () =>
    withGit(({ f, service }) =>
      Effect.gen(function* () {
        yield* f.git(["switch", "-c", "feature/remote"]);
        yield* f.write(f.path.join(f.upstream, "remote.txt"), "one");
        yield* f.git(["add", "."]);
        yield* f.git(["commit", "-m", "remote one"]);
        yield* f.git(["push", "origin", "feature/remote"]);
        const target = yield* developmentClone(f, service);
        yield* service.switchBranch(target, "feature/remote");
        expect(yield* f.git(["rev-parse", "--abbrev-ref", "@{upstream}"], target)).toBe(
          "origin/feature/remote",
        );
        yield* f.write(f.path.join(f.upstream, "remote.txt"), "two");
        yield* f.git(["commit", "-am", "remote two"]);
        yield* f.git(["push", "origin", "feature/remote"]);
        yield* service.pull(target);
        expect(yield* f.read(f.path.join(target, "remote.txt"))).toBe("two");
        yield* service.switchBranch(target, "feature/local-only", { create: true });
        expect(yield* failureMessage(service.pull(target))).toContain("no upstream");
      }),
    ),
  );

  it.live("merging master with conflicts is aborted and leaves the branch unchanged", () =>
    withGit(({ f, service }) =>
      Effect.gen(function* () {
        const target = yield* developmentClone(f, service);
        yield* service.switchBranch(target, "feature/conflict", { create: true });
        yield* f.write(f.path.join(target, "file.txt"), "branch version");
        yield* f.git(["commit", "-am", "branch change"], target);
        const head = yield* f.git(["rev-parse", "HEAD"], target);
        yield* f.write(f.path.join(f.upstream, "file.txt"), "master version");
        yield* f.git(["commit", "-am", "master change"]);
        yield* f.git(["push", "origin", "master"]);
        expect(yield* failureMessage(service.mergeMaster(target))).toContain("aborted");
        expect(yield* f.git(["rev-parse", "HEAD"], target)).toBe(head);
        expect(yield* f.git(["status", "--porcelain"], target)).toBe("");
      }),
    ),
  );

  it.live("generated vendor files are restored while other changes are kept", () =>
    withGit(({ f, service }) =>
      Effect.gen(function* () {
        const artifact = "vendor/composer/autoload_static.php";
        yield* f.write(f.path.join(f.upstream, artifact), "committed");
        yield* f.git(["add", "."]);
        yield* f.git(["commit", "-m", "vendor"]);
        yield* f.git(["push", "origin", "master"]);
        const target = yield* developmentClone(f, service);
        yield* f.write(f.path.join(target, artifact), "regenerated");
        yield* f.write(f.path.join(target, "file.txt"), "my work");
        expect(yield* service.restoreGenerated(target)).toEqual([artifact]);
        expect(yield* f.read(f.path.join(target, artifact))).toBe("committed");
        expect(yield* f.read(f.path.join(target, "file.txt"))).toBe("my work");
      }),
    ),
  );

  it.live(
    "names the migration files another commit adds, which health reports as from other commits",
    () =>
      withGit(({ f, service }) =>
        Effect.gen(function* () {
          const base = yield* f.git(["rev-parse", "HEAD"]);
          yield* f.write(f.path.join(f.upstream, "app/Thing.php"), "<?php\n");
          yield* f.git(["add", "."]);
          yield* f.git(["commit", "-m", "code only"]);
          const codeOnly = yield* f.git(["rev-parse", "HEAD"]);
          const migration = "database/migrations/2026_11_12_000000_from_branch.php";
          yield* f.write(f.path.join(f.upstream, migration), "<?php\n");
          yield* f.git(["add", "."]);
          yield* f.git(["commit", "-m", "branch migration"]);
          const withMigration = yield* f.git(["rev-parse", "HEAD"]);
          expect(yield* service.migrationsDiffer(f.upstream, base, codeOnly)).toBe(false);
          expect(yield* service.migrationsDiffer(f.upstream, codeOnly, withMigration)).toBe(true);
          expect(yield* service.migrationsDiffer(f.upstream, withMigration, withMigration)).toBe(
            false,
          );
          expect(yield* service.changedBetween(f.upstream, base, withMigration)).toEqual([
            "app/Thing.php",
            migration,
          ]);
        }),
      ),
  );

  it.live("lists remote branches newest first from the source", () =>
    withGit(({ f, service }) =>
      Effect.gen(function* () {
        yield* f.git(["switch", "-c", "feature/listed"]);
        yield* f.git(["push", "origin", "feature/listed"]);
        yield* f.git(["fetch", "origin"], f.source);
        const names = (yield* service.branches({})).branches.map((branch) => branch.name);
        expect(names).toContain("master");
        expect(names).toContain("feature/listed");
        expect(names).not.toContain("HEAD");
        expect(
          (yield* service.branches({ search: "LISTED" })).branches.map((branch) => branch.name),
        ).toEqual(["feature/listed"]);
      }),
    ),
  );
});
