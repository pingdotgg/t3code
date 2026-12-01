import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  type LabServantCommandError,
  type LabServantRefusal,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

import { layerRuntime } from "./LabServant.testkit.ts";
import * as LabServantCore from "./LabServantCore.ts";
import * as LabServantExec from "./LabServantExec.ts";
import * as LabServantJobs from "./LabServantJobs.ts";
import * as LabServantSource from "./LabServantSource.ts";
import * as LabServantStore from "./LabServantStore.ts";

const ARTIFACTS = [
  "vendor/composer/autoload_classmap.php",
  "vendor/composer/autoload_static.php",
  "vendor/composer/installed.php",
  "vendor/pest-plugins.json",
];

const SOURCE_ENV = [
  "APP_ENV=local",
  "DB_CONNECTION=mysql",
  "DB_HOST=127.0.0.1",
  "DB_PORT=3306",
  "DB_DATABASE=labservant_acme",
  "DB_USERNAME=root",
  "DB_PASSWORD=fixture-private-password",
  "",
].join("\n");

const realExec = Effect.service(LabServantExec.LabServantExec).pipe(
  Effect.provide(LabServantExec.layer),
);

/**
 * An upstream repository, its bare remote, the source checkout cloned from it inside
 * the environments folder, and a shallow environment checkout. Git is real.
 */
const makeRepositories = Effect.fn("test.makeRepositories")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const exec = yield* realExec;
  const base = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-labservant-source-" });
  const upstream = path.join(base, "upstream");
  const remote = path.join(base, "remote.git");
  const root = path.join(base, "environments");
  const source = path.join(root, "labservant");
  const environment = path.join(root, "labservant.fixture");
  const home = path.join(base, "t3");
  const git = (args: ReadonlyArray<string>, cwd = upstream) =>
    exec.run(["git", ...args], { cwd }).pipe(Effect.map((out) => out.trim()));
  const write = (file: string, text: string) =>
    fileSystem
      .makeDirectory(path.dirname(file), { recursive: true })
      .pipe(Effect.andThen(fileSystem.writeFileString(file, text)));
  const identify = (cwd: string) =>
    git(["config", "user.name", "Manager Test"], cwd).pipe(
      Effect.andThen(git(["config", "user.email", "test@example.invalid"], cwd)),
    );

  yield* fileSystem.makeDirectory(upstream, { recursive: true });
  yield* fileSystem.makeDirectory(root, { recursive: true });
  yield* fileSystem.makeDirectory(path.join(home, "userdata"), { recursive: true });
  yield* git(["init", "-b", "master"]);
  yield* identify(upstream);
  yield* write(path.join(upstream, "file.txt"), "first");
  yield* write(path.join(upstream, ".gitignore"), ".env\n");
  yield* write(path.join(upstream, "public/build/manifest.json"), "{}");
  yield* git(["add", "."]);
  yield* git(["commit", "-m", "initial"]);
  yield* git(["clone", "--bare", upstream, remote]);
  yield* git(["remote", "add", "origin", remote]);
  yield* git(["clone", remote, source], base);
  yield* identify(source);
  yield* write(path.join(source, ".env"), SOURCE_ENV);
  yield* git(["clone", "--depth", "1", `file://${remote}`, environment], base);

  /** Commits in upstream and pushes, as another developer merging to master. */
  const advance = Effect.fn("test.advance")(function* (
    change: Effect.Effect<void, PlatformError.PlatformError>,
    message: string,
  ) {
    yield* change;
    yield* git(["add", "-A"]);
    yield* git(["commit", "-m", message]);
    yield* git(["push", "origin", "master"]);
  });

  return { base, upstream, remote, root, source, environment, home, git, write, advance };
});

describe("source checkout Git", () => {
  it.effect("source updates fast-forward master and leave existing checkouts untouched", () =>
    Effect.gen(function* () {
      const repos = yield* makeRepositories();
      const path = yield* Path.Path;
      const old = yield* repos.git(["rev-parse", "HEAD"], repos.source);
      yield* repos.advance(
        repos.write(path.join(repos.upstream, "file.txt"), "updated"),
        "remote update",
      );
      const git = LabServantSource.makeSourceGit(yield* realExec, repos.source);
      let intentRecorded = false;
      const result = yield* git.fastForward(
        Effect.sync(() => {
          intentRecorded = true;
        }),
      );
      expect(intentRecorded).toBe(true);
      expect(result.before).toBe(old);
      expect(result.after).not.toBe(old);
      expect(yield* repos.git(["rev-parse", "HEAD"], repos.environment)).toBe(old);
      expect(yield* repos.git(["branch", "--show-current"], repos.source)).toBe("master");
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("restores only tracked generated source artifacts and preserves other changes", () =>
    Effect.gen(function* () {
      const repos = yield* makeRepositories();
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const at = (file: string) => path.join(repos.source, file);
      for (const file of ARTIFACTS) yield* repos.write(at(file), "committed\n");
      yield* repos.git(["add", "vendor"], repos.source);
      yield* repos.git(["commit", "-m", "track generated files"], repos.source);
      const git = LabServantSource.makeSourceGit(yield* realExec, repos.source);

      for (const file of ARTIFACTS) yield* fileSystem.writeFileString(at(file), "generated\n");
      expect(yield* git.restoreArtifacts).toEqual(ARTIFACTS);
      expect(yield* repos.git(["status", "--porcelain"], repos.source)).toBe("");
      for (const file of ARTIFACTS)
        expect(yield* fileSystem.readFileString(at(file))).toBe("committed\n");

      yield* fileSystem.writeFileString(at(ARTIFACTS[0]!), "generated again\n");
      yield* fileSystem.writeFileString(at("file.txt"), "user work\n");
      expect((yield* Effect.flip(git.restoreArtifacts))._tag).toBe("LabServantRefusal");
      expect(yield* fileSystem.readFileString(at(ARTIFACTS[0]!))).toBe("generated again\n");
      expect(yield* fileSystem.readFileString(at("file.txt"))).toBe("user work\n");

      // A staged artifact is the user's change too.
      yield* repos.git(["restore", "file.txt"], repos.source);
      yield* repos.git(["add", ARTIFACTS[0]!], repos.source);
      const staged = yield* Effect.flip(git.restoreArtifacts);
      assert(staged._tag === "LabServantRefusal");
      expect(staged.reason).toBe("dirty-checkout");
      expect(yield* fileSystem.readFileString(at(ARTIFACTS[0]!))).toBe("generated again\n");
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("source updater refuses uncommitted work, other branches, and divergent commits", () =>
    Effect.gen(function* () {
      const repos = yield* makeRepositories();
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const git = LabServantSource.makeSourceGit(yield* realExec, repos.source);
      let merges = 0;
      const fastForward = git.fastForward(
        Effect.sync(() => {
          merges++;
        }),
      );
      const explain = (error: LabServantRefusal | LabServantCommandError) =>
        error._tag === "LabServantRefusal" ? error.reason : error.output;
      const message = (error: LabServantRefusal | LabServantCommandError) => error.message;

      yield* fileSystem.writeFileString(path.join(repos.source, "file.txt"), "keep me");
      expect(explain(yield* Effect.flip(fastForward))).toBe("dirty-checkout");
      expect(yield* fileSystem.readFileString(path.join(repos.source, "file.txt"))).toBe("keep me");

      yield* repos.git(["add", "."], repos.source);
      yield* repos.git(["commit", "-m", "local source change"], repos.source);
      const ahead = yield* Effect.flip(fastForward);
      expect(explain(ahead)).toBe("source-ahead");
      expect(message(ahead)).toContain("local commits");

      yield* repos.git(["switch", "-c", "feature/no"], repos.source);
      const offMaster = yield* Effect.flip(fastForward);
      expect(explain(offMaster)).toBe("source-not-master");
      expect(message(offMaster)).toContain("stay on master");
      // Nothing was about to move, so no intent was recorded.
      expect(merges).toBe(0);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});

/** Git is real; composer and artisan are scripted. `onMerge` sees each fast-forward merge. */
const makeExec = (
  real: LabServantExec.LabServantExec["Service"],
  onMerge: () => Effect.Effect<void> = () => Effect.void,
) =>
  LabServantExec.makeFake({
    run: {
      git: (call) =>
        (call.argv[1] === "merge" ? onMerge() : Effect.void).pipe(
          Effect.andThen(real.run(call.argv, { cwd: call.cwd, env: call.env })),
          Effect.catchTags({
            LabServantCommandError: (error) =>
              Effect.succeed({ exitCode: error.exitCode ?? 1, output: error.output }),
          }),
        ),
      composer: () => Effect.succeed("Generated optimized autoload files"),
      "artisan package:discover": () => Effect.succeed(""),
      "artisan config:clear": () => Effect.succeed(""),
      "artisan migrate": () => Effect.succeed("Nothing to migrate."),
    },
  });

type Repositories = Effect.Success<ReturnType<typeof makeRepositories>>;

/** A source update job over real repositories, from the given `sourceReady`. */
const runUpdate = Effect.fn("test.runUpdate")(function* (
  repos: Repositories,
  fake: LabServantExec.FakeExec,
  sourceReady: boolean,
  beforeUpdate: Effect.Effect<
    void,
    PlatformError.PlatformError,
    FileSystem.FileSystem | Path.Path
  > = Effect.void,
) {
  return yield* Effect.gen(function* () {
    const core = yield* LabServantCore.LabServantCore;
    const store = yield* LabServantStore.LabServantStore;
    const jobs = yield* LabServantJobs.LabServantJobs;
    const source = yield* LabServantSource.LabServantSource;
    yield* core.activate({
      enabled: true,
      sourcePath: repos.source,
      root: repos.root,
      prefs: DEFAULT_SERVER_SETTINGS.labservant,
    });
    yield* store.acquire;
    yield* store.commit({ source: true }, (state) => {
      state.sourceReady = sourceReady;
    });
    yield* beforeUpdate;
    const started = yield* source.update;
    yield* jobs.wait(started.id, "10 minutes");
    const detail = yield* jobs.detail(started.id);
    return { detail, sourceReady: (yield* store.read).sourceReady };
  }).pipe(
    Effect.provide(
      LabServantSource.layer.pipe(
        Layer.provideMerge(layerRuntime({ home: repos.home, exec: fake.layer })),
      ),
    ),
    Effect.scoped,
  );
});

const commands = (fake: LabServantExec.FakeExec) => fake.calls.map((call) => call.argv.join(" "));

describe("LabServantSource.update", () => {
  it.effect.each([true, false])(
    "uses committed assets and completes without npm (previously ready: %s)",
    (previouslyReady) =>
      Effect.gen(function* () {
        const repos = yield* makeRepositories();
        const path = yield* Path.Path;
        if (previouslyReady)
          yield* repos.advance(
            repos.write(path.join(repos.upstream, "file.txt"), "updated"),
            "remote update",
          );
        const fake = makeExec(yield* realExec);
        const { detail, sourceReady } = yield* runUpdate(repos, fake, previouslyReady);
        expect(detail.error).toBeUndefined();
        expect(detail.status).toBe("done");
        expect(detail.steps.map((step) => step.message)).toEqual([
          ...(previouslyReady ? [] : ["Restore files generated by the previous source update"]),
          "Fetch GitHub master and fast-forward the source",
          "Rebuild the PHP autoloader from committed dependencies",
          "Verify master’s committed frontend assets",
          "Discover PHP packages",
          "Clear the configuration cache",
          "Run source database migrations",
          "Restore generated dependency files",
        ]);
        const run = commands(fake);
        expect(run.some((command) => command.includes("composer dump-autoload"))).toBe(true);
        expect(fake.calls.some((call) => call.argv[0] === "npm")).toBe(false);
        expect(run.findIndex((command) => command.includes("artisan migrate"))).toBeGreaterThan(
          run.findIndex((command) => command.includes("artisan package:discover")),
        );
        expect(sourceReady).toBe(true);
        expect(yield* repos.git(["rev-parse", "HEAD"], repos.source)).toBe(
          yield* repos.git(["rev-parse", "HEAD"]),
        );
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("an up-to-date ready source only migrates and restores generated files", () =>
    Effect.gen(function* () {
      const repos = yield* makeRepositories();
      const fake = makeExec(yield* realExec);
      const { detail, sourceReady } = yield* runUpdate(repos, fake, true);
      expect(detail.status).toBe("done");
      expect(detail.summary).toBe("Already up to date");
      expect(detail.steps.map((step) => step.message)).toEqual([
        "Fetch GitHub master and fast-forward the source",
        "Run source database migrations",
        "Restore generated dependency files",
      ]);
      expect(sourceReady).toBe(true);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("records the source as not ready on disk before the checkout moves", () =>
    Effect.gen(function* () {
      const repos = yield* makeRepositories();
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* repos.advance(
        repos.write(path.join(repos.upstream, "file.txt"), "updated"),
        "remote update",
      );
      const seen: Array<unknown> = [];
      const statePath = path.join(repos.home, "userdata", "labservant", "state.json");
      const fake = makeExec(yield* realExec, () =>
        fileSystem.readFileString(statePath).pipe(
          Effect.map((text) =>
            seen.push((JSON.parse(text) as { sourceReady?: boolean }).sourceReady),
          ),
          Effect.orDie,
        ),
      );
      const { sourceReady } = yield* runUpdate(repos, fake, true);
      expect(seen).toEqual([false]);
      expect(sourceReady).toBe(true);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("a dirty source is refused before anything is marked not ready", () =>
    Effect.gen(function* () {
      const repos = yield* makeRepositories();
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fileSystem.writeFileString(path.join(repos.source, "file.txt"), "user work");
      const fake = makeExec(yield* realExec);
      const { detail, sourceReady } = yield* runUpdate(repos, fake, true);
      expect(detail.status).toBe("failed");
      expect(detail.error).toContain("uncommitted changes");
      expect(sourceReady).toBe(true);
      expect(commands(fake).some((command) => command.includes("git merge"))).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("missing committed assets leave the source incomplete before migrations", () =>
    Effect.gen(function* () {
      const repos = yield* makeRepositories();
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* repos.advance(
        fileSystem.remove(path.join(repos.upstream, "public/build/manifest.json")),
        "drop the build",
      );
      const fake = makeExec(yield* realExec);
      const { detail, sourceReady } = yield* runUpdate(repos, fake, true);
      expect(detail.status).toBe("failed");
      expect(detail.error).toContain("public/build/manifest.json");
      expect(sourceReady).toBe(false);
      expect(fake.calls.some((call) => call.argv[0] === "npm")).toBe(false);
      expect(fake.calls.some((call) => call.argv.includes("migrate"))).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("refuses migrations against a remote database", () =>
    Effect.gen(function* () {
      const repos = yield* makeRepositories();
      const fake = makeExec(yield* realExec);
      const { detail } = yield* runUpdate(
        repos,
        fake,
        true,
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* fileSystem.writeFileString(
            path.join(repos.source, ".env"),
            SOURCE_ENV.replace("DB_HOST=127.0.0.1", "DB_HOST=db.example.com"),
          );
        }),
      );
      expect(detail.status).toBe("failed");
      expect(detail.error).toContain("local MySQL");
      expect(fake.calls.some((call) => call.argv.includes("migrate"))).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});
