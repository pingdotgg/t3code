import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as HandoffGit from "./HandoffGit.ts";

// A thread's git work moves from the laptop's checkout to the box's clone of
// the same repository: the commits the remote lacks, the edits, the deletes
// and the new files, exactly, and nothing on the box is overwritten.

const layer = HandoffGit.layer.pipe(
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

const sh = (cwd: string, args: ReadonlyArray<string>) =>
  VcsProcess.VcsProcess.pipe(
    Effect.flatMap((processes) =>
      processes.run({
        operation: "HandoffGit.test",
        command: "git",
        cwd,
        args,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }),
    ),
    Effect.map((result) => result.stdout.trim()),
    Effect.orDie,
  );

/** `git status --porcelain`, sorted; untrimmed, since its first column is a space. */
const status = (cwd: string) =>
  VcsProcess.VcsProcess.pipe(
    Effect.flatMap((processes) =>
      processes.run({
        operation: "HandoffGit.test",
        command: "git",
        cwd,
        args: ["status", "--porcelain"],
      }),
    ),
    Effect.map((result) =>
      result.stdout
        .split("\n")
        .filter((line) => line !== "")
        .sort(),
    ),
    Effect.orDie,
  );

/** An origin with one commit on main, and the laptop's and the box's clones of it. */
const repos = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-handoff-git-" });
  const origin = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  yield* fileSystem.makeDirectory(seed);
  yield* sh(root, ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
  yield* sh(seed, ["init", "--quiet", "--initial-branch=main"]);
  yield* fileSystem.writeFileString(path.join(seed, "app.ts"), "export const version = 1;\n");
  yield* fileSystem.writeFileString(path.join(seed, "old.ts"), "export const gone = true;\n");
  yield* sh(seed, ["add", "."]);
  yield* sh(seed, ["commit", "--quiet", "-m", "start"]);
  yield* sh(seed, ["remote", "add", "origin", origin]);
  yield* sh(seed, ["push", "--quiet", "origin", "main"]);
  const laptop = path.join(root, "laptop");
  const box = path.join(root, "box");
  yield* sh(root, ["clone", "--quiet", origin, laptop]);
  yield* sh(root, ["clone", "--quiet", origin, box]);
  // A global ignore file on the machine running the tests must not decide what is ignored.
  for (const clone of [laptop, box]) yield* sh(clone, ["config", "core.excludesFile", "/dev/null"]);
  const outDir = path.join(root, "out");
  yield* fileSystem.makeDirectory(outDir);
  return { root, origin, laptop, box, outDir };
});

/** The laptop's thread: an unpushed commit on a branch, then uncommitted work. */
const workOnLaptop = (laptop: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* sh(laptop, ["checkout", "--quiet", "-b", "fix/login"]);
    yield* fileSystem.writeFileString(path.join(laptop, "app.ts"), "export const version = 2;\n");
    yield* sh(laptop, ["commit", "--quiet", "-am", "unpushed: bump version"]);
    yield* fileSystem.writeFileString(path.join(laptop, "app.ts"), "export const version = 3;\n");
    yield* fileSystem.remove(path.join(laptop, "old.ts"));
    yield* fileSystem.writeFileString(path.join(laptop, "new.ts"), "export const fresh = true;\n");
    yield* fileSystem.writeFileString(path.join(laptop, ".env"), "SECRET=1\n");
    yield* fileSystem.writeFileString(path.join(laptop, ".gitignore"), ".env\n");
    yield* sh(laptop, ["add", "new.ts"]);
  });

/** Every ref the handoff keeps, one per line. */
const refs = (cwd: string) => sh(cwd, ["for-each-ref", "--format=%(refname)", "refs/t3code"]);

const writeAt = (root: string, file: string, text: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const full = path.join(root, file);
    yield* fileSystem.makeDirectory(path.dirname(full), { recursive: true });
    yield* fileSystem.writeFileString(full, text);
  });

const readAt = (root: string, file: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* fileSystem
      .readFileString(path.join(root, file))
      .pipe(Effect.orElseSucceed(() => "<missing>"));
  });

const IGNORED_DOCUMENTS = [
  [".claude/plans/p.md", "plan v1\n"],
  [".claude/brainstorms/b.md", "brainstorm\n"],
  [".claude/docs/d.md", "doc\n"],
  [".claude/work/CURRENT.md", "now: laptop\n"],
  [".claude/work/session.json", '{"s":1}\n'],
  [".claude/work/wave-run-1.json.alive", "123\n"],
  [".env", "SECRET=1\n"],
] as const;

/** Ignored through the repository's own exclude file, which never travels. */
const writeIgnoredDocuments = (repo: string) =>
  Effect.gen(function* () {
    yield* writeAt(repo, ".git/info/exclude", ".claude/\n.env\n");
    for (const [file, text] of IGNORED_DOCUMENTS) yield* writeAt(repo, file, text);
  });

/** A Git repository of its own at `dir` inside `repo`, holding `f.txt`, committed or not. */
const nestedRepo = (repo: string, dir: string, options: { readonly commit: boolean }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const nested = path.join(repo, dir);
    yield* sh(repo, ["init", "--quiet", "--", dir]);
    yield* writeAt(nested, "f.txt", "x\n");
    if (options.commit) {
      yield* sh(nested, ["add", "f.txt"]);
      yield* sh(nested, ["commit", "--quiet", "-m", "nested"]);
    }
  });

/** Everything a refused or rolled-back return must leave as it found it. */
const fingerprint = (repo: string) =>
  Effect.gen(function* () {
    return JSON.stringify([
      yield* sh(repo, ["status", "--porcelain"]),
      yield* sh(repo, [
        "for-each-ref",
        "--format=%(refname) %(objectname)",
        "refs/heads",
        "refs/t3code",
      ]),
      yield* sh(repo, ["rev-parse", "HEAD"]),
      yield* sh(repo, ["ls-files", "--stage"]),
      yield* readAt(repo, ".git/info/exclude"),
      yield* readAt(repo, "app.ts"),
      yield* readAt(repo, "new.ts"),
      yield* readAt(repo, ".claude/plans/p.md"),
      yield* readAt(repo, ".claude/work/CURRENT.md"),
    ]);
  });

const changedReason = (
  error: HandoffGit.HandoffGitError | HandoffGit.HandoffCheckoutChangedError,
) => (error._tag === "HandoffCheckoutChangedError" ? error.reason : error._tag);

/**
 * The laptop's thread, packed as it leaves: an unpushed commit, then edits, a deleted file, a
 * new file, and ignored dispatch documents beside machine-local ignored files.
 */
const leave = (options: { readonly detach?: boolean; readonly nested?: boolean } = {}) =>
  Effect.gen(function* () {
    const handoff = yield* HandoffGit.HandoffGit;
    const dirs = yield* repos;
    const { laptop, outDir } = dirs;
    yield* sh(laptop, ["checkout", "--quiet", "-b", "fix/login"]);
    yield* writeAt(laptop, "app.ts", "export const version = 2;\n");
    yield* sh(laptop, ["commit", "--quiet", "-am", "unpushed: bump version"]);
    if (options.detach === true) yield* sh(laptop, ["checkout", "--quiet", "--detach"]);
    yield* writeAt(laptop, "app.ts", "export const version = 3;\n");
    yield* sh(laptop, ["rm", "--quiet", "--", "old.ts"]);
    yield* sh(laptop, ["reset", "--quiet"]);
    yield* writeAt(laptop, "new.ts", "export const fresh = true;\n");
    yield* writeIgnoredDocuments(laptop);
    if (options.nested === true) {
      yield* nestedRepo(laptop, "vendor/lib", { commit: true });
      yield* nestedRepo(laptop, ".claude/docs/runbooks", { commit: false });
    }
    const left = yield* handoff.pack({ cwd: laptop, handoffId: "d1", outDir });
    return { ...dirs, left };
  });

/** The other machine takes the package, works on it, and packs it back as `a1`. */
const workAway = (input: {
  readonly box: string;
  readonly root: string;
  readonly outDir: string;
  readonly left: HandoffGit.HandoffPackage;
  readonly commit: boolean;
  readonly stageBeforeEditing?: boolean;
}) =>
  Effect.gen(function* () {
    const handoff = yield* HandoffGit.HandoffGit;
    const path = yield* Path.Path;
    const away = path.join(input.root, "away");
    yield* handoff.apply({
      repoRoot: input.box,
      worktreePath: away,
      handoffId: "d1",
      bundlePath: input.left.bundlePath,
      branch: input.left.branch,
      tip: input.left.tip,
      snapshot: input.left.snapshot,
    });
    if (input.commit) {
      yield* writeAt(away, "away.ts", "export const away = 1;\n");
      yield* sh(away, ["add", "away.ts"]);
      yield* sh(away, ["commit", "--quiet", "-m", "away: add file"]);
    }
    if (input.stageBeforeEditing === true) {
      yield* writeAt(away, "app.ts", "export const version = 8;\n");
      yield* sh(away, ["add", "app.ts"]);
    }
    yield* writeAt(away, "app.ts", "export const version = 4;\n");
    yield* (yield* FileSystem.FileSystem).remove(path.join(away, "new.ts"));
    yield* writeAt(away, "extra.ts", "export const extra = true;\n");
    yield* writeAt(away, ".claude/plans/p.md", "plan v2\n");
    yield* writeAt(away, ".claude/plans/more.md", "more\n");
    yield* writeAt(away, ".claude/work/CURRENT.md", "now: away\n");
    return yield* handoff.pack({ cwd: away, handoffId: "a1", outDir: input.outDir });
  });

const inPlace = (
  worktreePath: string,
  back: HandoffGit.HandoffPackage,
  departureHandoffId = "d1",
) =>
  HandoffGit.HandoffGit.pipe(
    Effect.flatMap((handoff) =>
      handoff.applyInPlace({
        worktreePath,
        departureHandoffId,
        handoffId: "a1",
        bundlePath: back.bundlePath,
        tip: back.tip,
        snapshot: back.snapshot,
      }),
    ),
  );

/** Serves bare git repos under `root` over dumb HTTP for submodule clone tests. */
const serveGitRoot = (root: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const app = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const rel = decodeURIComponent(request.url.split("?")[0] ?? "/").replace(/^\/+/, "");
      const target = path.resolve(root, rel);
      const relativeTarget = path.relative(root, target);
      if (
        relativeTarget === "" ||
        relativeTarget === ".." ||
        relativeTarget.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relativeTarget)
      ) {
        return HttpServerResponse.empty({ status: 404 });
      }
      const bytes = yield* fileSystem.readFile(target).pipe(Effect.option);
      return bytes._tag === "None"
        ? HttpServerResponse.empty({ status: 404 })
        : HttpServerResponse.uint8Array(bytes.value, { status: 200 });
    });
    const ctx = yield* HttpServer.serve(app).pipe(
      Layer.provideMerge(NodeHttpServer.layerTest),
      Layer.fresh,
      Layer.build,
    );
    const address = Context.get(ctx, HttpServer.HttpServer).address;
    if (address._tag === "UnixPathAddress") return yield* Effect.die("expected a TCP address");
    return `http://127.0.0.1:${address.port}`;
  });

const makeHttpSubmodule = (
  root: string,
  baseUrl: string,
  name: string,
  files: Record<string, string>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const bare = path.join(root, `${name}.git`);
    const seed = path.join(root, `${name}-seed`);
    yield* fileSystem.makeDirectory(seed);
    yield* sh(root, ["init", "--quiet", "--bare", "--initial-branch=main", bare]);
    yield* sh(seed, ["init", "--quiet", "--initial-branch=main"]);
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(seed, rel);
      yield* fileSystem.makeDirectory(path.dirname(full), { recursive: true });
      yield* fileSystem.writeFileString(full, content);
    }
    yield* sh(seed, ["add", "."]);
    yield* sh(seed, ["commit", "--quiet", "-m", `init ${name}`]);
    yield* sh(seed, ["remote", "add", "origin", bare]);
    yield* sh(seed, ["push", "--quiet", "origin", "main"]);
    yield* sh(bare, ["--git-dir=.", "update-server-info"]);
    return { bare, seed, url: `${baseUrl}/${name}.git` };
  });

it.layer(layer)("handing a thread's git work to another checkout", (it) => {
  it.effect("moves a sparse checkout containing orphaned gitlinks without .gitmodules", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { root, origin, outDir } = yield* repos;
        const seed = path.join(root, "seed");
        const orphanSha = yield* sh(seed, ["rev-parse", "HEAD"]);
        yield* fileSystem.makeDirectory(path.join(seed, ".repos", "ref"), { recursive: true });
        yield* fileSystem.writeFileString(path.join(seed, ".repos", "ref", "README.md"), "ref\n");
        yield* sh(seed, ["add", ".repos/ref/README.md"]);
        yield* sh(seed, [
          "update-index",
          "--add",
          "--cacheinfo",
          `160000,${orphanSha},.repos/ref/submodules/distilled`,
        ]);
        yield* sh(seed, ["commit", "--quiet", "-m", "Add sparse-excluded orphan gitlink"]);
        yield* sh(seed, ["push", "--quiet", "origin", "main"]);

        const sparseLaptop = path.join(root, "sparse-laptop");
        const sparseBox = path.join(root, "sparse-box");
        for (const checkout of [sparseLaptop, sparseBox]) {
          yield* sh(root, ["clone", "--quiet", "--no-checkout", origin, checkout]);
          yield* sh(checkout, ["sparse-checkout", "set", "--no-cone", "/*", "!/.repos/"]);
          yield* sh(checkout, ["checkout", "--quiet", "main"]);
        }
        yield* sh(sparseLaptop, ["checkout", "--quiet", "-b", "sparse-fix"]);
        yield* fileSystem.writeFileString(
          path.join(sparseLaptop, "app.ts"),
          "export const version = 9;\n",
        );

        const packed = yield* handoff.pack({ cwd: sparseLaptop, handoffId: "sparse", outDir });
        const worktree = path.join(root, "sparse-worktree");
        yield* handoff.apply({
          repoRoot: sparseBox,
          worktreePath: worktree,
          handoffId: "sparse",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        assert.equal(
          yield* fileSystem.readFileString(path.join(worktree, "app.ts")),
          "export const version = 9;\n",
        );
        assert.deepEqual(yield* status(worktree), [" M app.ts"]);
      }),
    ),
  );

  it.effect("refuses to move a thread mid-merge and keeps the conflict", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, outDir } = yield* repos;
        const app = path.join(laptop, "app.ts");
        yield* sh(laptop, ["checkout", "-qb", "incoming"]);
        yield* fileSystem.writeFileString(app, "export const version = 2;\n");
        yield* sh(laptop, ["commit", "-qam", "incoming change"]);
        yield* sh(laptop, ["checkout", "-qb", "fix/login", "main"]);
        yield* fileSystem.writeFileString(app, "export const version = 3;\n");
        yield* sh(laptop, ["commit", "-qam", "local change"]);
        yield* Effect.exit(sh(laptop, ["merge", "-q", "incoming"]));
        const unmerged = yield* sh(laptop, ["ls-files", "--unmerged"]);
        assert.include(unmerged, "app.ts");

        const refused = yield* Effect.flip(
          handoff.pack({ cwd: laptop, handoffId: "unresolved-merge", outDir }),
        );
        assert.match(refused.message, /Resolve the merge conflicts in app\.ts, then move again\./);
        assert.equal(yield* sh(laptop, ["ls-files", "--unmerged"]), unmerged);
      }),
    ),
  );

  it.effect("refuses files inside an uninitialized orphan gitlink directory", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, outDir } = yield* repos;
        const orphanSha = yield* sh(laptop, ["rev-parse", "HEAD"]);
        const orphanDir = path.join(laptop, "orphan");
        yield* fileSystem.makeDirectory(orphanDir);
        yield* sh(laptop, ["update-index", "--add", "--cacheinfo", `160000,${orphanSha},orphan`]);
        yield* sh(laptop, ["commit", "--quiet", "-m", "Add orphan gitlink"]);
        yield* fileSystem.writeFileString(path.join(orphanDir, "draft.ts"), "export {};\n");

        const refused = yield* Effect.flip(
          handoff.pack({ cwd: laptop, handoffId: "nonempty-orphan", outDir }),
        );
        assert.match(refused.message, /Submodule orphan is not initialized but contains files/);
      }),
    ),
  );

  it.effect(
    "moves pushed submodule and nested submodule pins without mutating shared config, and rolls back cleanly",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const handoff = yield* HandoffGit.HandoffGit;
          const { root, laptop, box, outDir } = yield* repos;
          const baseUrl = yield* serveGitRoot(root);
          const inner = yield* makeHttpSubmodule(root, baseUrl, "inner", {
            "inner.ts": "export const inner = 1;\n",
          });
          const outer = yield* makeHttpSubmodule(root, baseUrl, "outer", {
            "outer.ts": "export const outer = 1;\n",
          });
          yield* sh(outer.seed, ["submodule", "add", "--quiet", inner.url, "nested"]);
          yield* sh(outer.seed, ["commit", "--quiet", "-m", "Add nested submodule"]);
          yield* sh(outer.seed, ["push", "--quiet", "origin", "main"]);
          yield* sh(outer.bare, ["--git-dir=.", "update-server-info"]);

          yield* sh(laptop, ["checkout", "--quiet", "-b", "with-module"]);
          yield* sh(laptop, ["submodule", "add", "--quiet", outer.url, "module"]);
          // Mix in an unchanged orphan gitlink in the same repo so bare submodule init would fail.
          const orphanSha = yield* sh(laptop, ["rev-parse", "HEAD"]);
          yield* fileSystem.makeDirectory(path.join(laptop, "orphan", "sub"), { recursive: true });
          yield* sh(laptop, [
            "update-index",
            "--add",
            "--cacheinfo",
            `160000,${orphanSha},orphan/sub`,
          ]);
          yield* sh(laptop, ["commit", "--quiet", "-m", "Add submodule and orphan"]);
          yield* sh(laptop, [
            "submodule",
            "update",
            "--init",
            "--recursive",
            "--quiet",
            "--",
            "module",
          ]);

          // Push a newer commit to outer, check it out on laptop without committing in parent.
          yield* fileSystem.writeFileString(
            path.join(outer.seed, "outer.ts"),
            "export const outer = 2;\n",
          );
          yield* sh(outer.seed, ["commit", "--quiet", "-am", "bump outer"]);
          yield* sh(outer.seed, ["push", "--quiet", "origin", "main"]);
          yield* sh(outer.bare, ["--git-dir=.", "update-server-info"]);
          const moduleDir = path.join(laptop, "module");
          yield* sh(moduleDir, ["pull", "--quiet", "origin", "main"]);
          const bumped = yield* sh(moduleDir, ["rev-parse", "HEAD"]);
          yield* sh(moduleDir, ["config", "status.showStash", "true"]);
          yield* fileSystem.writeFileString(path.join(moduleDir, "outer.ts"), "saved for later\n");
          yield* sh(moduleDir, ["stash", "push", "--quiet"]);

          const boxConfigBefore = yield* fileSystem.readFileString(
            path.join(box, ".git", "config"),
          );
          const packed = yield* handoff.pack({ cwd: laptop, handoffId: "module", outDir });
          const worktree = path.join(root, "box-worktree");
          const applied = yield* handoff.apply({
            repoRoot: box,
            worktreePath: worktree,
            handoffId: "module",
            bundlePath: packed.bundlePath,
            branch: packed.branch,
            tip: packed.tip,
            snapshot: packed.snapshot,
          });
          assert.equal(yield* sh(path.join(worktree, "module"), ["rev-parse", "HEAD"]), bumped);
          assert.equal(
            yield* fileSystem.readFileString(path.join(worktree, "module", "outer.ts")),
            "export const outer = 2;\n",
          );
          assert.equal(
            yield* fileSystem.readFileString(path.join(worktree, "module", "nested", "inner.ts")),
            "export const inner = 1;\n",
          );
          assert.deepEqual(yield* status(worktree), [" M module"]);
          assert.equal(
            yield* fileSystem.readFileString(path.join(box, ".git", "config")),
            boxConfigBefore,
          );
          yield* applied.undo;
          assert.isFalse(yield* fileSystem.exists(worktree));
          assert.equal(yield* sh(box, ["for-each-ref", "refs/heads/with-module"]), "");
          assert.equal(
            yield* fileSystem.readFileString(path.join(box, ".git", "config")),
            boxConfigBefore,
          );
        }),
      ),
  );

  it.effect(
    "refuses dirty top-level and nested submodules even from a subdirectory or under ignore config",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const handoff = yield* HandoffGit.HandoffGit;
          const { root, laptop, outDir } = yield* repos;
          const baseUrl = yield* serveGitRoot(root);
          const inner = yield* makeHttpSubmodule(root, baseUrl, "dirty-inner", {
            "inner.ts": "export const inner = 1;\n",
          });
          const outer = yield* makeHttpSubmodule(root, baseUrl, "dirty-outer", {
            "outer.ts": "export const outer = 1;\n",
          });
          yield* sh(outer.seed, ["submodule", "add", "--quiet", inner.url, "nested"]);
          yield* sh(outer.seed, ["config", "-f", ".gitmodules", "submodule.nested.ignore", "all"]);
          yield* sh(outer.seed, ["commit", "--quiet", "-m", "Add ignored nested submodule"]);
          yield* sh(outer.seed, ["push", "--quiet", "origin", "main"]);
          yield* sh(outer.bare, ["--git-dir=.", "update-server-info"]);

          yield* sh(laptop, ["submodule", "add", "--quiet", outer.url, "module"]);
          const subpkg = path.join(laptop, "packages");
          yield* fileSystem.makeDirectory(subpkg);
          yield* fileSystem.writeFileString(path.join(subpkg, "pkg.ts"), "export {};\n");
          yield* sh(laptop, ["add", "packages/pkg.ts"]);
          yield* sh(laptop, ["commit", "--quiet", "-m", "Add module and subdir"]);
          yield* sh(laptop, ["submodule", "update", "--init", "--recursive", "--quiet"]);

          const moduleDir = path.join(laptop, "module");
          yield* sh(moduleDir, ["config", "status.showUntrackedFiles", "no"]);
          yield* fileSystem.writeFileString(path.join(moduleDir, "draft.ts"), "export {};\n");
          // Packing from a sibling subdirectory must still inspect repo-root submodules.
          const dirtyFromSubdir = yield* Effect.flip(
            handoff.pack({ cwd: subpkg, handoffId: "dirty-subdir", outDir }),
          );
          assert.match(dirtyFromSubdir.message, /Submodule module has uncommitted changes/);
          assert.match(dirtyFromSubdir.message, /Commit and push/);
          yield* fileSystem.remove(path.join(moduleDir, "draft.ts"));

          yield* fileSystem.writeFileString(
            path.join(moduleDir, "nested", "draft.ts"),
            "export {};\n",
          );
          const dirtyNested = yield* Effect.flip(
            handoff.pack({ cwd: subpkg, handoffId: "dirty-nested", outDir }),
          );
          assert.match(dirtyNested.message, /Submodule module\/nested has uncommitted changes/);
        }),
      ),
  );

  it.effect(
    "refuses staged submodule pin changes and removals that differ from the working tree, while allowing unstaged deletions",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const handoff = yield* HandoffGit.HandoffGit;
          const { root, laptop, box, outDir } = yield* repos;
          const baseUrl = yield* serveGitRoot(root);
          const sub = yield* makeHttpSubmodule(root, baseUrl, "staged-sub", {
            "lib.ts": "export const v = 1;\n",
          });

          yield* sh(laptop, ["submodule", "add", "--quiet", sub.url, "lib"]);
          yield* sh(laptop, ["commit", "--quiet", "-m", "Pin v1"]);
          yield* sh(laptop, ["checkout", "--quiet", "-b", "bump"]);
          yield* fileSystem.writeFileString(path.join(sub.seed, "lib.ts"), "export const v = 2;\n");
          yield* sh(sub.seed, ["commit", "--quiet", "-am", "v2"]);
          yield* sh(sub.seed, ["push", "--quiet", "origin", "main"]);
          yield* sh(sub.bare, ["--git-dir=.", "update-server-info"]);
          yield* sh(path.join(laptop, "lib"), ["pull", "--quiet", "origin", "main"]);
          yield* sh(laptop, ["add", "lib"]);
          yield* sh(laptop, ["commit", "--quiet", "-m", "Pin v2"]);
          const bumpCommit = yield* sh(laptop, ["rev-parse", "HEAD"]);

          // Staged pin change while initialized checkout stays on v1.
          yield* sh(laptop, ["checkout", "--quiet", "main"]);
          yield* sh(laptop, ["submodule", "update", "--quiet", "--", "lib"]);
          yield* sh(laptop, ["cherry-pick", "--no-commit", bumpCommit]);
          const refusedInit = yield* Effect.flip(
            handoff.pack({ cwd: laptop, handoffId: "staged-init", outDir }),
          );
          assert.match(
            refusedInit.message,
            /Submodule lib has a staged commit change that differs from its working tree/,
          );

          // Same staged pin change after deinitializing the submodule.
          yield* sh(laptop, ["reset", "--quiet", "--", "lib"]);
          yield* sh(laptop, ["submodule", "deinit", "--force", "--quiet", "--", "lib"]);
          yield* sh(laptop, ["cherry-pick", "--no-commit", bumpCommit]);
          const refusedUninit = yield* Effect.flip(
            handoff.pack({ cwd: laptop, handoffId: "staged-uninit", outDir }),
          );
          assert.match(
            refusedUninit.message,
            /Submodule lib has a staged commit change that differs from its working tree/,
          );

          // Staged removal (`git rm --cached`) while initialized directory remains on disk.
          yield* sh(laptop, ["reset", "--quiet", "--", "lib"]);
          yield* sh(laptop, ["submodule", "update", "--init", "--quiet", "--", "lib"]);
          yield* sh(laptop, ["rm", "--cached", "--quiet", "lib"]);
          const refusedCachedRm = yield* Effect.flip(
            handoff.pack({ cwd: laptop, handoffId: "staged-rm", outDir }),
          );
          assert.match(
            refusedCachedRm.message,
            /Submodule lib is staged for removal while its directory remains/,
          );

          // Ordinary unstaged directory deletion (index still matches HEAD) is allowed.
          yield* sh(laptop, ["reset", "--quiet", "--", "lib"]);
          yield* sh(laptop, ["checkout", "--quiet", "-b", "unstaged-delete"]);
          yield* fileSystem.remove(path.join(laptop, "lib"), { recursive: true });
          const packedDelete = yield* handoff.pack({
            cwd: laptop,
            handoffId: "unstaged-delete",
            outDir,
          });
          const worktree = path.join(root, "wt-unstaged-delete");
          yield* handoff.apply({
            repoRoot: box,
            worktreePath: worktree,
            handoffId: "unstaged-delete",
            bundlePath: packedDelete.bundlePath,
            branch: packedDelete.branch,
            tip: packedDelete.tip,
            snapshot: packedDelete.snapshot,
          });
          assert.deepEqual(yield* status(worktree), [" D lib"]);
        }),
      ),
  );

  it.effect("refuses a submodule containing a Git LFS pointer on pack and apply", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { root, laptop, box, outDir } = yield* repos;
        const baseUrl = yield* serveGitRoot(root);
        const lfsSub = yield* makeHttpSubmodule(root, baseUrl, "lfs-sub", {
          "asset.bin": `version https://git-lfs.github.com/spec/v1\r\noid sha256:${"b".repeat(64)}\r\nsize 42\r\n`,
        });

        yield* sh(laptop, ["checkout", "--quiet", "-b", "with-lfs-sub"]);
        yield* sh(laptop, ["submodule", "add", "--quiet", lfsSub.url, "assets"]);
        yield* sh(laptop, ["commit", "--quiet", "-m", "Add LFS submodule"]);

        const refusedPack = yield* Effect.flip(
          handoff.pack({ cwd: laptop, handoffId: "lfs-sub-pack", outDir }),
        );
        assert.match(refusedPack.message, /Git LFS files/);

        // Even if uninitialized on the sender, apply rejects the submodule's LFS pointer and rolls back.
        yield* sh(laptop, ["submodule", "deinit", "--force", "--quiet", "--", "assets"]);
        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "lfs-sub-apply", outDir });
        const worktree = path.join(root, "wt-lfs-sub");
        const refusedApply = yield* Effect.flip(
          handoff.apply({
            repoRoot: box,
            worktreePath: worktree,
            handoffId: "lfs-sub-apply",
            bundlePath: packed.bundlePath,
            branch: packed.branch,
            tip: packed.tip,
            snapshot: packed.snapshot,
          }),
        );
        assert.match(refusedApply.message, /Git LFS files/);
        assert.isFalse(yield* fileSystem.exists(worktree));
      }),
    ),
  );

  it.effect("finds an LFS pointer among many files, and passes larger files that quote one", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, outDir } = yield* repos;
        const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${"c".repeat(64)}\nsize 42\n`;
        // More small files than one `git grep` takes, so the pointer is in a later batch.
        yield* fileSystem.makeDirectory(path.join(laptop, "many"));
        for (let index = 0; index < 300; index++) {
          yield* fileSystem.writeFileString(
            path.join(laptop, "many", `${index}.ts`),
            `export const n = ${index};\n`,
          );
        }
        // A pointer is under 1024 bytes, so a larger file quoting one is not a pointer.
        yield* fileSystem.writeFileString(
          path.join(laptop, "lfs-notes.md"),
          `${pointer}${"padding\n".repeat(200)}`,
        );
        yield* fileSystem.writeFileString(path.join(laptop, "zz-pointer.bin"), pointer);

        const refused = yield* Effect.flip(
          handoff.pack({ cwd: laptop, handoffId: "lfs-batched", outDir }),
        );
        assert.match(refused.message, /Git LFS files/);

        yield* fileSystem.remove(path.join(laptop, "zz-pointer.bin"));
        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "lfs-quoted", outDir });
        assert.isTrue(packed.bundleBytes > 0);
      }),
    ),
  );

  it.effect(
    "refuses unpushed submodule commits on pack and rolls back unreachable pins on the receiver",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const handoff = yield* HandoffGit.HandoffGit;
          const { root, laptop, box, outDir } = yield* repos;
          const baseUrl = yield* serveGitRoot(root);
          const nested = yield* makeHttpSubmodule(root, baseUrl, "unpushed-nested", {
            "leaf.ts": "export const leaf = 1;\n",
          });
          const sub = yield* makeHttpSubmodule(root, baseUrl, "unpushed-sub", {
            "lib.ts": "export const lib = 1;\n",
          });
          yield* sh(sub.seed, ["submodule", "add", "--quiet", nested.url, "leaf"]);
          yield* sh(sub.seed, ["commit", "--quiet", "-m", "Add nested leaf"]);
          yield* sh(sub.seed, ["push", "--quiet", "origin", "main"]);
          yield* sh(sub.bare, ["--git-dir=.", "update-server-info"]);

          yield* sh(laptop, ["checkout", "--quiet", "-b", "unpushed-module"]);
          yield* sh(laptop, ["submodule", "add", "--quiet", sub.url, "lib"]);
          yield* sh(laptop, ["submodule", "update", "--init", "--recursive", "--quiet"]);
          yield* sh(laptop, ["commit", "--quiet", "-m", "Add lib"]);

          // A local-only commit inside a nested submodule is refused during pack even when
          // committed in the outer submodule, so Top-level / Skip cannot record an unpushed pin.
          const libDir = path.join(laptop, "lib");
          const leafDir = path.join(libDir, "leaf");
          yield* fileSystem.writeFileString(
            path.join(leafDir, "leaf.ts"),
            "export const leaf = 2;\n",
          );
          yield* sh(leafDir, ["commit", "--quiet", "-am", "local-only nested commit"]);
          const nestedLocalSha = yield* sh(leafDir, ["rev-parse", "HEAD"]);
          yield* sh(libDir, ["add", "leaf"]);
          yield* sh(libDir, ["commit", "--quiet", "-m", "Bump leaf to unpushed"]);
          yield* sh(libDir, ["push", "--quiet", sub.bare, "HEAD:main"]);
          yield* sh(sub.bare, ["--git-dir=.", "update-server-info"]);
          yield* sh(libDir, ["fetch", "--quiet", "origin"]);
          yield* sh(laptop, ["add", "lib"]);
          yield* sh(laptop, ["commit", "--quiet", "-m", "Bump lib"]);

          const refusedNested = yield* Effect.flip(
            handoff.pack({ cwd: laptop, handoffId: "unpushed-nested", outDir }),
          );
          assert.match(
            refusedNested.message,
            new RegExp(`Submodule lib/leaf is at commit ${nestedLocalSha.slice(0, 12)}`),
          );
          assert.match(refusedNested.message, /not on any remote tracking branch/);

          // Push nested so we can test a top-level local-only commit (even with a local-only tag)
          // committed on the branch.
          yield* sh(leafDir, ["push", "--quiet", nested.bare, "HEAD:main"]);
          yield* sh(nested.bare, ["--git-dir=.", "update-server-info"]);
          yield* sh(leafDir, ["fetch", "--quiet", "origin"]);
          yield* fileSystem.writeFileString(path.join(libDir, "lib.ts"), "export const lib = 2;\n");
          yield* sh(libDir, ["commit", "--quiet", "-am", "local-only commit"]);
          yield* sh(libDir, [
            "-c",
            "tag.gpgSign=false",
            "-c",
            "tag.forceSignAnnotated=false",
            "tag",
            "local-only-tag",
          ]);
          const localSha = yield* sh(libDir, ["rev-parse", "HEAD"]);
          yield* sh(laptop, ["add", "lib"]);
          yield* sh(laptop, ["commit", "--quiet", "-m", "Commit local-only lib pin"]);

          const refusedTop = yield* Effect.flip(
            handoff.pack({ cwd: laptop, handoffId: "unpushed-top", outDir }),
          );
          assert.match(
            refusedTop.message,
            new RegExp(`Submodule lib is at commit ${localSha.slice(0, 12)}`),
          );
          assert.match(refusedTop.message, /not on any remote tracking branch/);

          // If the commit was pushed only to another remote the destination does not use,
          // packing succeeds and the receiver still refuses and rolls back everything cleanly.
          const forkBare = path.join(root, "unpushed-sub-fork.git");
          yield* sh(root, ["init", "--quiet", "--bare", "--initial-branch=main", forkBare]);
          yield* sh(libDir, ["remote", "add", "fork", forkBare]);
          yield* sh(libDir, ["push", "--quiet", "fork", "HEAD:main"]);

          const boxConfigBefore = yield* fileSystem.readFileString(
            path.join(box, ".git", "config"),
          );
          const packed = yield* handoff.pack({ cwd: laptop, handoffId: "unpushed-sub", outDir });
          const worktree = path.join(root, "box-unpushed-wt");
          const failed = yield* Effect.flip(
            handoff.apply({
              repoRoot: box,
              worktreePath: worktree,
              handoffId: "unpushed-sub",
              bundlePath: packed.bundlePath,
              branch: packed.branch,
              tip: packed.tip,
              snapshot: packed.snapshot,
            }),
          );
          assert.match(
            failed.message,
            new RegExp(`Submodule lib at commit ${localSha.slice(0, 12)}`),
          );
          assert.match(failed.message, /Push the submodule commits/);
          assert.isFalse(yield* fileSystem.exists(worktree));
          assert.equal(yield* sh(box, ["for-each-ref", "refs/heads/unpushed-module"]), "");
          assert.equal(yield* sh(box, ["for-each-ref", "refs/t3code"]), "");
          assert.equal(
            yield* fileSystem.readFileString(path.join(box, ".git", "config")),
            boxConfigBefore,
          );
        }),
      ),
  );

  it.effect("moves an uncommitted first submodule add when HEAD has no .gitmodules", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { root, laptop, box, outDir } = yield* repos;
        const baseUrl = yield* serveGitRoot(root);
        const sub = yield* makeHttpSubmodule(root, baseUrl, "first-sub", {
          "hello.ts": "export const hi = true;\n",
        });

        yield* sh(laptop, ["checkout", "--quiet", "-b", "add-first-sub"]);
        yield* sh(laptop, ["submodule", "add", "--quiet", sub.url, "first"]);
        const subSha = yield* sh(path.join(laptop, "first"), ["rev-parse", "HEAD"]);

        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "first-sub", outDir });
        const worktree = path.join(root, "wt-first");
        yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "first-sub",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        assert.equal(yield* sh(path.join(worktree, "first"), ["rev-parse", "HEAD"]), subSha);
        assert.equal(
          yield* fileSystem.readFileString(path.join(worktree, "first", "hello.ts")),
          "export const hi = true;\n",
        );
      }),
    ),
  );

  it.effect(
    "refuses uncommitted submodule changes when destination worktreeSubmodules is none",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const handoff = yield* HandoffGit.HandoffGit;
          const { root, laptop, box, outDir } = yield* repos;
          const baseUrl = yield* serveGitRoot(root);
          const sub = yield* makeHttpSubmodule(root, baseUrl, "skip-sub", {
            "hello.ts": "export const hi = true;\n",
          });

          yield* sh(laptop, ["checkout", "--quiet", "-b", "skip-sub"]);
          yield* sh(laptop, ["submodule", "add", "--quiet", sub.url, "first"]);
          const packed = yield* handoff.pack({ cwd: laptop, handoffId: "skip-sub", outDir });

          const skipped = yield* Effect.flip(
            handoff.apply({
              repoRoot: box,
              worktreePath: path.join(root, "wt-skip"),
              handoffId: "skip-sub",
              bundlePath: packed.bundlePath,
              branch: packed.branch,
              tip: packed.tip,
              snapshot: packed.snapshot,
              submodules: "none",
            }),
          );
          assert.match(skipped.message, /worktree submodules are set to Skip/);
          assert.isFalse(yield* fileSystem.exists(path.join(root, "wt-skip")));
        }),
      ),
  );

  it.effect(
    "refuses new or changed submodule URLs and untrusted nested submodules over fenced links",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const handoff = yield* HandoffGit.HandoffGit;
          const { root, laptop, box, outDir } = yield* repos;
          const baseUrl = yield* serveGitRoot(root);
          const inner = yield* makeHttpSubmodule(root, baseUrl, "fenced-inner", {
            "in.ts": "export {};\n",
          });
          const outer = yield* makeHttpSubmodule(root, baseUrl, "fenced-outer", {
            "out.ts": "export {};\n",
          });

          // Newly added top-level submodule over a fenced link is refused.
          yield* sh(laptop, ["checkout", "--quiet", "-b", "fenced-new"]);
          yield* sh(laptop, ["submodule", "add", "--quiet", outer.url, "outer"]);
          const packedNew = yield* handoff.pack({ cwd: laptop, handoffId: "fenced-new", outDir });
          const refusedNew = yield* Effect.flip(
            handoff.apply({
              repoRoot: box,
              worktreePath: path.join(root, "wt-fenced-new"),
              handoffId: "fenced-new",
              bundlePath: packedNew.bundlePath,
              branch: packedNew.branch,
              tip: packedNew.tip,
              snapshot: packedNew.snapshot,
              fenced: true,
            }),
          );
          assert.match(refusedNew.message, /requires a full-access link/);
          assert.isFalse(yield* fileSystem.exists(path.join(root, "wt-fenced-new")));

          // Push the top-level submodule to origin so box trusts its URL, then verify a changed
          // submodule URL over a fenced link is refused.
          yield* sh(laptop, ["commit", "--quiet", "-m", "Add outer"]);
          yield* sh(laptop, ["push", "--quiet", "origin", "fenced-new:main"]);
          yield* sh(box, ["pull", "--quiet", "origin", "main"]);
          yield* sh(laptop, ["checkout", "--quiet", "-b", "fenced-url-change"]);
          yield* sh(laptop, ["config", "-f", ".gitmodules", "submodule.outer.url", inner.url]);
          const packedUrlChange = yield* handoff.pack({
            cwd: laptop,
            handoffId: "fenced-url-change",
            outDir,
          });
          const refusedUrlChange = yield* Effect.flip(
            handoff.apply({
              repoRoot: box,
              worktreePath: path.join(root, "wt-fenced-url-change"),
              handoffId: "fenced-url-change",
              bundlePath: packedUrlChange.bundlePath,
              branch: packedUrlChange.branch,
              tip: packedUrlChange.tip,
              snapshot: packedUrlChange.snapshot,
              fenced: true,
            }),
          );
          assert.match(refusedUrlChange.message, /requires a full-access link/);
          assert.isFalse(yield* fileSystem.exists(path.join(root, "wt-fenced-url-change")));
          yield* sh(laptop, ["checkout", "--quiet", "--", ".gitmodules"]);

          // Renaming a submodule while keeping the trusted URL must not redirect the clone to
          // another submodule's local URL override in box/.git/config.
          yield* sh(box, ["config", "--local", "submodule.private.url", inner.url]);
          yield* fileSystem.writeFileString(
            path.join(laptop, ".gitmodules"),
            `[submodule "private"]\n\tpath = outer\n\turl = ${outer.url}\n`,
          );
          const packedRename = yield* handoff.pack({
            cwd: laptop,
            handoffId: "fenced-rename",
            outDir,
          });
          const renameWorktree = path.join(root, "wt-fenced-rename");
          const appliedRename = yield* handoff.apply({
            repoRoot: box,
            worktreePath: renameWorktree,
            handoffId: "fenced-rename",
            bundlePath: packedRename.bundlePath,
            branch: packedRename.branch,
            tip: packedRename.tip,
            snapshot: packedRename.snapshot,
            fenced: true,
          });
          assert.equal(
            yield* sh(path.join(renameWorktree, "outer"), ["remote", "get-url", "origin"]),
            outer.url,
          );
          yield* appliedRename.undo;
          yield* sh(box, ["config", "--local", "--unset", "submodule.private.url"]);
          yield* sh(laptop, ["checkout", "--quiet", "--", ".gitmodules"]);

          // Now bump outer to a commit that introduces a nested submodule; fenced link must refuse.
          yield* sh(outer.seed, ["submodule", "add", "--quiet", inner.url, "nested"]);
          yield* sh(outer.seed, ["commit", "--quiet", "-m", "Add nested"]);
          yield* sh(outer.seed, ["push", "--quiet", "origin", "main"]);
          yield* sh(outer.bare, ["--git-dir=.", "update-server-info"]);
          yield* sh(path.join(laptop, "outer"), ["pull", "--quiet", "origin", "main"]);
          yield* sh(laptop, ["checkout", "--quiet", "-b", "fenced-nested"]);
          const packedNested = yield* handoff.pack({
            cwd: laptop,
            handoffId: "fenced-nested",
            outDir,
          });
          const refusedNested = yield* Effect.flip(
            handoff.apply({
              repoRoot: box,
              worktreePath: path.join(root, "wt-fenced-nested"),
              handoffId: "fenced-nested",
              bundlePath: packedNested.bundlePath,
              branch: packedNested.branch,
              tip: packedNested.tip,
              snapshot: packedNested.snapshot,
              fenced: true,
            }),
          );
          assert.match(refusedNested.message, /changed submodule commit.*full-access link/);
          assert.isFalse(yield* fileSystem.exists(path.join(root, "wt-fenced-nested")));
        }),
      ),
  );

  it.effect(
    "resolves relative submodule URLs against the destination remote and suppresses configured hooks during submodule checkout",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const handoff = yield* HandoffGit.HandoffGit;
          const { root, outDir } = yield* repos;
          const baseUrl = yield* serveGitRoot(root);
          const relSub = yield* makeHttpSubmodule(root, baseUrl, "rel-sub", {
            "rel.ts": "export const rel = 42;\n",
          });
          // Use a non-`main` default branch to verify submodule hook probing handles any branch name.
          yield* sh(relSub.seed, ["branch", "-m", "main", "develop"]);
          yield* sh(relSub.seed, ["push", "--quiet", "origin", "develop"]);
          yield* sh(relSub.bare, ["--git-dir=.", "symbolic-ref", "HEAD", "refs/heads/develop"]);
          yield* sh(relSub.bare, ["--git-dir=.", "branch", "-D", "main"]);
          yield* sh(relSub.bare, ["--git-dir=.", "update-server-info"]);
          const originBare = path.join(root, "http-origin.git");
          const originSeed = path.join(root, "http-origin-seed");
          yield* fileSystem.makeDirectory(originSeed);
          yield* sh(root, ["init", "--quiet", "--bare", "--initial-branch=main", originBare]);
          yield* sh(originSeed, ["init", "--quiet", "--initial-branch=main"]);
          yield* fileSystem.writeFileString(
            path.join(originSeed, "app.ts"),
            "export const a = 1;\n",
          );
          yield* sh(originSeed, ["add", "."]);
          yield* sh(originSeed, ["commit", "--quiet", "-m", "start"]);
          yield* sh(originSeed, ["remote", "add", "origin", originBare]);
          yield* sh(originSeed, ["push", "--quiet", "origin", "main"]);
          yield* sh(originBare, ["--git-dir=.", "update-server-info"]);

          const httpOriginUrl = `${baseUrl}/http-origin.git`;
          const relLaptop = path.join(root, "rel-laptop");
          const relBox = path.join(root, "rel-box");
          yield* sh(root, ["clone", "--quiet", httpOriginUrl, relLaptop]);
          yield* sh(root, ["clone", "--quiet", httpOriginUrl, relBox]);

          yield* sh(relLaptop, ["checkout", "--quiet", "-b", "rel-branch"]);
          yield* sh(relLaptop, ["submodule", "add", "--quiet", "../rel-sub.git", "rel"]);
          yield* sh(relLaptop, ["commit", "--quiet", "-m", "Add relative submodule"]);
          const expectedSha = yield* sh(relSub.seed, ["rev-parse", "HEAD"]);

          // Configure Git hooks on the destination repo, via a branch-scoped includeIf, and via
          // GIT_TEMPLATE_DIR in an isolated VcsProcess env to prove hooks and templates stay off.
          const hookMarker = path.join(root, "configured-hook-ran");
          const scopedHookConfig = path.join(root, "scoped-hooks.gitconfig");
          const templateDir = path.join(root, "git-template");
          yield* fileSystem.makeDirectory(templateDir, { recursive: true });
          yield* fileSystem.writeFileString(
            path.join(templateDir, "config"),
            `[hook "t3template"]\n\tevent = reference-transaction\n\tcommand = touch "${hookMarker}"\n`,
          );
          yield* fileSystem.writeFileString(
            scopedHookConfig,
            `[hook "t3scoped"]\n\tevent = post-checkout\n\tcommand = touch "${hookMarker}"\n`,
          );
          yield* sh(relBox, ["config", "hook.t3test.event", "post-checkout"]);
          yield* sh(relBox, ["config", "hook.t3test.command", `touch "${hookMarker}"`]);
          yield* sh(relBox, ["config", "includeIf.onbranch:rel-branch.path", scopedHookConfig]);

          const baseProcesses = yield* VcsProcess.VcsProcess;
          const templateVcsLayer = Layer.succeed(
            VcsProcess.VcsProcess,
            VcsProcess.VcsProcess.of({
              run: (input) =>
                baseProcesses.run({
                  ...input,
                  env: { GIT_TEMPLATE_DIR: templateDir, ...input.env },
                }),
            }),
          );
          const packed = yield* handoff.pack({ cwd: relLaptop, handoffId: "rel-sub", outDir });
          const worktree = path.join(root, "elsewhere", "rel-wt");
          yield* fileSystem.makeDirectory(path.dirname(worktree), { recursive: true });
          yield* HandoffGit.HandoffGit.pipe(
            Effect.flatMap((isolatedHandoff) =>
              isolatedHandoff.apply({
                repoRoot: relBox,
                worktreePath: worktree,
                handoffId: "rel-sub",
                bundlePath: packed.bundlePath,
                branch: packed.branch,
                tip: packed.tip,
                snapshot: packed.snapshot,
              }),
            ),
            Effect.provide(HandoffGit.layer.pipe(Layer.provide(templateVcsLayer))),
          );
          assert.equal(yield* sh(path.join(worktree, "rel"), ["rev-parse", "HEAD"]), expectedSha);
          assert.equal(
            yield* fileSystem.readFileString(path.join(worktree, "rel", "rel.ts")),
            "export const rel = 42;\n",
          );
          const subConfig = yield* sh(path.join(worktree, "rel"), ["config", "--local", "--list"]);
          assert.notInclude(subConfig, "t3template");
          assert.isFalse(yield* fileSystem.exists(hookMarker));
        }),
      ),
  );

  it.effect(
    "leaves untracked embedded repositories out, and refuses unmerged gitlinks from subdirectories and file:// submodules",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const handoff = yield* HandoffGit.HandoffGit;
          const { root, origin, laptop, box, outDir } = yield* repos;

          const embedded = path.join(laptop, "embedded");
          yield* fileSystem.makeDirectory(embedded);
          yield* sh(embedded, ["init", "--quiet", "--initial-branch=main"]);
          yield* fileSystem.writeFileString(path.join(embedded, "secret.ts"), "export {};\n");
          yield* sh(embedded, ["add", "."]);
          yield* sh(embedded, ["commit", "--quiet", "-m", "embedded"]);
          const packedEmbedded = yield* handoff.pack({
            cwd: laptop,
            handoffId: "embedded",
            outDir,
          });
          assert.deepEqual(packedEmbedded.leftOut, ["embedded"]);
          yield* fileSystem.remove(embedded, { recursive: true });

          yield* sh(laptop, ["checkout", "--quiet", "-b", "file-sub"]);
          yield* sh(laptop, [
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            "--quiet",
            origin,
            "localmod",
          ]);
          const subpkg = path.join(laptop, "packages");
          yield* fileSystem.makeDirectory(subpkg);
          yield* fileSystem.writeFileString(path.join(subpkg, "pkg.ts"), "export {};\n");
          yield* sh(laptop, ["add", "packages/pkg.ts"]);
          yield* sh(laptop, ["commit", "--quiet", "-m", "Add file submodule"]);
          const packedFile = yield* handoff.pack({ cwd: laptop, handoffId: "file-sub", outDir });
          const refusedFile = yield* Effect.flip(
            handoff.apply({
              repoRoot: box,
              worktreePath: path.join(root, "wt-file-sub"),
              handoffId: "file-sub",
              bundlePath: packedFile.bundlePath,
              branch: packedFile.branch,
              tip: packedFile.tip,
              snapshot: packedFile.snapshot,
            }),
          );
          assert.match(refusedFile.message, /Submodule localmod/);
          assert.isFalse(yield* fileSystem.exists(path.join(root, "wt-file-sub")));

          // Unmerged sibling gitlink must still be refused when packing from a subdirectory.
          const baseSha = yield* sh(laptop, ["rev-parse", "HEAD"]);
          yield* VcsProcess.VcsProcess.pipe(
            Effect.flatMap((processes) =>
              processes.run({
                operation: "HandoffGit.test",
                command: "git",
                cwd: laptop,
                args: ["update-index", "--index-info"],
                stdin: `160000 ${baseSha} 2\tlocalmod\n160000 ${baseSha} 3\tlocalmod\n`,
              }),
            ),
            Effect.orDie,
          );
          const refusedConflict = yield* Effect.flip(
            handoff.pack({ cwd: subpkg, handoffId: "conflict-sub", outDir }),
          );
          assert.match(refusedConflict.message, /Submodule localmod has merge conflicts/);

          // Overlapping submodule metadata names (`foo` and `foo/hooks`) are refused before
          // probing or cloning.
          const baseUrl = yield* serveGitRoot(root);
          const subA = yield* makeHttpSubmodule(root, baseUrl, "overlap-a", {
            "a.ts": "export const a = 1;\n",
          });
          const subB = yield* makeHttpSubmodule(root, baseUrl, "overlap-b", {
            "b.ts": "export const b = 1;\n",
          });
          yield* sh(laptop, ["checkout", "--quiet", "--force", "-b", "overlap-sub", "main"]);
          yield* fileSystem.remove(path.join(laptop, "localmod"), { recursive: true, force: true });
          const shaA = yield* sh(subA.seed, ["rev-parse", "HEAD"]);
          const shaB = yield* sh(subB.seed, ["rev-parse", "HEAD"]);
          yield* sh(laptop, ["update-index", "--add", "--cacheinfo", `160000,${shaA},dir-a`]);
          yield* sh(laptop, ["update-index", "--add", "--cacheinfo", `160000,${shaB},dir-b`]);
          yield* fileSystem.makeDirectory(path.join(laptop, "dir-a"), { recursive: true });
          yield* fileSystem.makeDirectory(path.join(laptop, "dir-b"), { recursive: true });
          yield* fileSystem.writeFileString(
            path.join(laptop, ".gitmodules"),
            [
              '[submodule "foo"]',
              "\tpath = dir-a",
              `\turl = ${subA.url}`,
              '[submodule "foo/hooks"]',
              "\tpath = dir-b",
              `\turl = ${subB.url}`,
              "",
            ].join("\n"),
          );
          yield* sh(laptop, ["add", ".gitmodules"]);
          yield* sh(laptop, ["commit", "--quiet", "-m", "Add overlapping submodule names"]);
          const overlapPacked = yield* handoff.pack({
            cwd: laptop,
            handoffId: "overlap-sub",
            outDir,
          });
          const overlapWorktree = path.join(root, "wt-overlap");
          const refusedOverlap = yield* Effect.flip(
            handoff.apply({
              repoRoot: box,
              worktreePath: overlapWorktree,
              handoffId: "overlap-sub",
              bundlePath: overlapPacked.bundlePath,
              branch: overlapPacked.branch,
              tip: overlapPacked.tip,
              snapshot: overlapPacked.snapshot,
            }),
          );
          assert.match(refusedOverlap.message, /overlapping Git metadata names/);
          assert.isFalse(yield* fileSystem.exists(overlapWorktree));

          // Valid sibling names (`deps/objects`, `deps/library`) and `..`-prefixed checkout paths
          // (`..vendor`) are allowed without tripping the metadata or containment guards.
          yield* sh(laptop, ["checkout", "--quiet", "--force", "-b", "valid-names", "main"]);
          yield* fileSystem.remove(path.join(laptop, "dir-a"), { recursive: true, force: true });
          yield* fileSystem.remove(path.join(laptop, "dir-b"), { recursive: true, force: true });
          yield* sh(laptop, [
            "submodule",
            "add",
            "--quiet",
            "--name",
            "deps/objects",
            subA.url,
            "..vendor",
          ]);
          yield* sh(laptop, [
            "submodule",
            "add",
            "--quiet",
            "--name",
            "deps/library",
            subB.url,
            "deps/library",
          ]);
          yield* sh(laptop, [
            "commit",
            "--quiet",
            "-m",
            "Add sibling and dotdot-prefixed submodules",
          ]);
          const validPacked = yield* handoff.pack({
            cwd: laptop,
            handoffId: "valid-names",
            outDir,
          });
          const validWorktree = path.join(root, "wt-valid-names");
          yield* handoff.apply({
            repoRoot: box,
            worktreePath: validWorktree,
            handoffId: "valid-names",
            bundlePath: validPacked.bundlePath,
            branch: validPacked.branch,
            tip: validPacked.tip,
            snapshot: validPacked.snapshot,
          });
          assert.equal(
            yield* sh(path.join(validWorktree, "..vendor"), ["rev-parse", "HEAD"]),
            shaA,
          );
          assert.equal(
            yield* sh(path.join(validWorktree, "deps/library"), ["rev-parse", "HEAD"]),
            shaB,
          );
        }),
      ),
  );

  it.effect("moves Git LFS files the remote has as pointers, and refuses ones it lacks", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        const pointer = (digit: string) =>
          `version https://git-lfs.github.com/spec/v1\noid sha256:${digit.repeat(64)}\nsize 123\n`;
        yield* fileSystem.writeFileString(
          path.join(laptop, ".gitattributes"),
          "*.bin filter=lfs\n",
        );
        yield* fileSystem.writeFileString(path.join(laptop, "asset.bin"), pointer("a"));
        yield* sh(laptop, ["add", ".gitattributes", "asset.bin"]);
        yield* sh(laptop, ["commit", "--quiet", "-m", "an asset in LFS"]);
        // Past git-lfs's own push check, where it is installed: no real file stands behind this.
        yield* sh(laptop, ["push", "--quiet", "--no-verify", "origin", "main"]);

        // Uncommitted work on a pushed commit: the remote has every file that commit names.
        yield* fileSystem.writeFileString(path.join(laptop, "note.md"), "draft\n");
        const onPushed = yield* handoff.pack({ cwd: laptop, handoffId: "lfs-on-pushed", outDir });
        assert.isTrue(onPushed.lfs);
        yield* fileSystem.remove(path.join(laptop, "note.md"));
        yield* workOnLaptop(laptop);

        // No LFS command may run there: the address to download from comes with the move.
        yield* sh(box, ["config", "filter.lfs.process", "false"]);
        yield* sh(box, ["config", "filter.lfs.smudge", "false"]);
        yield* sh(box, ["config", "filter.lfs.required", "true"]);
        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "lfs-pushed", outDir });
        const worktree = path.join(root, "box-worktree");
        yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "lfs-pushed",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        assert.equal(
          yield* fileSystem.readFileString(path.join(worktree, "asset.bin")),
          pointer("a"),
        );

        // Only this machine holds the file a new or changed pointer stands for.
        yield* fileSystem.writeFileString(path.join(laptop, "asset.bin"), pointer("b"));
        const changed = yield* Effect.flip(
          handoff.pack({ cwd: laptop, handoffId: "lfs-changed", outDir }),
        );
        assert.match(changed.message, /Git LFS files changed here are not on the remote/);
        yield* fileSystem.writeFileString(path.join(laptop, "asset.bin"), pointer("a"));
        yield* fileSystem.makeDirectory(path.join(laptop, "nested"));
        yield* fileSystem.writeFileString(path.join(laptop, "more.bin"), pointer("c"));
        const added = yield* Effect.flip(
          handoff.pack({ cwd: path.join(laptop, "nested"), handoffId: "lfs-added", outDir }),
        );
        assert.match(added.message, /Git LFS files changed here are not on the remote/);
        // Under another name it is still the file the remote has.
        yield* fileSystem.remove(path.join(laptop, "more.bin"));
        yield* fileSystem.rename(path.join(laptop, "asset.bin"), path.join(laptop, " renamed.bin"));
        const unstaged = yield* Effect.flip(
          handoff.pack({ cwd: laptop, handoffId: "lfs-unstaged", outDir }),
        );
        assert.match(unstaged.message, /Stage the changes to Git LFS files/);
        yield* sh(laptop, ["add", "--all"]);
        yield* handoff.pack({ cwd: laptop, handoffId: "lfs-renamed", outDir });

        yield* sh(laptop, ["rm", "--force", " renamed.bin"]);
        yield* sh(laptop, ["commit", "--quiet", "-m", "Remove the asset"]);
        yield* sh(laptop, ["push", "--quiet", "--no-verify", "origin", "HEAD"]);
        // Restore the old pointer directly. Checkout would try to download its synthetic object.
        yield* fileSystem.writeFileString(path.join(laptop, "asset.bin"), pointer("a"));
        yield* sh(laptop, ["add", "asset.bin"]);
        const restored = yield* handoff.pack({ cwd: laptop, handoffId: "lfs-restored", outDir });
        assert.isTrue(restored.lfs);
      }),
    ),
  );

  it.effect("brings the work in a subagent's own checkout as a branch", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        yield* workOnLaptop(laptop);
        // One subagent committed and left an edit; another's checkout has nothing new.
        const busy = path.join(root, "laptop-subagent");
        const idle = path.join(root, "laptop-idle");
        yield* sh(laptop, ["worktree", "add", "--quiet", "-b", "sub/bisect", busy, "main"]);
        yield* sh(laptop, ["worktree", "add", "--quiet", "--detach", idle, "main"]);
        yield* fileSystem.writeFileString(path.join(busy, "bisect.md"), "# first bad commit\n");
        yield* sh(busy, ["add", "bisect.md"]);
        yield* sh(busy, ["commit", "--quiet", "-m", "subagent: bisect notes"]);
        yield* fileSystem.writeFileString(path.join(busy, "scratch.txt"), "half done\n");
        yield* writeAt(laptop, ".git/info/exclude", "/.claude/\n");
        yield* writeAt(busy, ".claude/plans/plan.md", "# local plan\n");
        yield* writeAt(busy, ".claude/docs/notes.md", "# local notes\n");

        const branch = "t3code/moved/hsub/1-sub-bisect";
        const isolated = { cwd: busy, branch };
        const packed = yield* handoff.pack({
          cwd: laptop,
          handoffId: "h-sub",
          outDir,
          extras: [isolated, { cwd: idle, branch: "t3code/moved/hsub/2-idle" }],
        });
        const [carried, nothing] = packed.extras;
        assert.isTrue(carried?.uncommitted);
        assert.isNull(nothing?.commit);
        assert.deepEqual(yield* handoff.departedAt({ cwd: laptop, handoffId: "h-sub" }), {
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        yield* handoff.forgetDeparture({ cwd: laptop, handoffId: "h-sub" });
        assert.equal(yield* sh(laptop, ["for-each-ref", "refs/t3code"]), "");
        assert.deepEqual(yield* status(busy), ["?? scratch.txt"]);

        const worktree = path.join(root, "box-worktree");
        const applied = yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "h-sub",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
          extras: [{ branch, commit: carried!.commit! }],
        });
        // Its commit and its uncommitted file are on the branch; no checkout was made for it.
        assert.equal(
          yield* sh(box, ["log", "-1", "--format=%s", `${branch}~1`]),
          "subagent: bisect notes",
        );
        assert.equal(yield* sh(box, ["show", `${branch}:scratch.txt`]), "half done");
        assert.equal(yield* sh(box, ["show", `${branch}:bisect.md`]), "# first bad commit");
        assert.equal(yield* sh(box, ["ls-tree", "-r", "--name-only", branch, "--", ".claude"]), "");
        assert.equal(yield* sh(box, ["for-each-ref", "refs/t3code"]), "");
        assert.equal(
          (yield* sh(box, ["worktree", "list", "--porcelain"])).split("worktree ").length,
          3,
        );

        const onward = yield* handoff.pack({
          cwd: worktree,
          handoffId: "onward",
          outDir,
          extras: [{ branch }],
        });
        const third = path.join(root, "third");
        yield* sh(root, ["clone", "--quiet", path.join(root, "origin.git"), third]);
        // A previous visit left this branch at an ancestor of the arriving work.
        yield* sh(third, ["branch", branch, "main"]);
        const previous = yield* sh(third, ["rev-parse", branch]);
        const returned = yield* handoff.apply({
          repoRoot: third,
          worktreePath: path.join(root, "third-worktree"),
          handoffId: "onward",
          bundlePath: onward.bundlePath,
          branch: onward.branch,
          tip: onward.tip,
          snapshot: onward.snapshot,
          extras: [{ branch, commit: onward.extras[0]!.commit! }],
        });
        assert.equal(yield* sh(third, ["show", `${branch}:scratch.txt`]), "half done");
        yield* returned.undo;
        assert.equal(yield* sh(third, ["rev-parse", branch]), previous);

        // A name outside the move's own prefix is refused, and undo takes the branch back out.
        const refused = yield* Effect.flip(
          handoff.apply({
            repoRoot: box,
            worktreePath: path.join(root, "box-other"),
            handoffId: "h-sub",
            bundlePath: packed.bundlePath,
            branch: null,
            tip: packed.tip,
            snapshot: packed.snapshot,
            extras: [{ branch: "main", commit: carried!.commit! }],
          }),
        );
        assert.match(refused.message, /subagent work/);
        yield* handoff.forgetDeparture({ cwd: worktree, handoffId: "onward" });
        yield* applied.undo;
        assert.equal(yield* sh(box, ["branch", "--list", "t3code/moved/*"]), "");
        assert.equal(yield* sh(box, ["for-each-ref", "refs/t3code"]), "");

        // The worktree now matches the parent, but the index still holds a new file.
        yield* fileSystem.writeFileString(path.join(idle, "index.md"), "staged only");
        yield* sh(idle, ["add", "index.md"]);
        yield* fileSystem.remove(path.join(idle, "index.md"));
        yield* fileSystem.remove(path.join(busy, "scratch.txt"));
        yield* sh(busy, ["push", "--quiet", "origin", "HEAD"]);
        const staged = yield* handoff.pack({
          cwd: laptop,
          handoffId: "staged-child",
          outDir,
          extras: [{ cwd: idle, branch: "t3code/moved/hsub/2-idle" }, isolated],
        });
        assert.isNull(staged.extras[1]?.commit);
        assert.equal(staged.extras[1]?.pushedCommit, yield* sh(busy, ["rev-parse", "HEAD"]));
        assert.isTrue(staged.extras[0]?.separateIndex);
        assert.equal(
          yield* sh(laptop, ["show", `${staged.extras[0]!.commit}^:index.md`]),
          "staged only",
        );
      }),
    ),
  );

  it.effect("carries an unpushed commit, edits, deletes and new files exactly", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        yield* workOnLaptop(laptop);
        const stagedBefore = yield* sh(laptop, ["diff", "--cached", "--name-only"]);

        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "h1", outDir });
        assert.equal(packed.branch, "fix/login");
        // Packing leaves the laptop's own staging as it was, and keeps only the departure ref.
        assert.equal(yield* sh(laptop, ["diff", "--cached", "--name-only"]), stagedBefore);
        assert.equal(yield* refs(laptop), "refs/t3code/handoff/h1/left");

        const worktree = path.join(root, "box-worktree");
        const applied = yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "h1",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        assert.equal(applied.branch, "fix/login");
        // The committed work, unpushed on the laptop, is the branch here.
        assert.equal(yield* sh(worktree, ["rev-parse", "HEAD"]), packed.tip);
        assert.equal(yield* sh(worktree, ["log", "-1", "--format=%s"]), "unpushed: bump version");
        // The working tree matches, and shows as uncommitted.
        assert.equal(
          yield* fileSystem.readFileString(path.join(worktree, "app.ts")),
          "export const version = 3;\n",
        );
        assert.isFalse(yield* fileSystem.exists(path.join(worktree, "old.ts")));
        assert.equal(
          yield* fileSystem.readFileString(path.join(worktree, "new.ts")),
          "export const fresh = true;\n",
        );
        assert.deepEqual(yield* status(worktree), [
          " D old.ts",
          " M app.ts",
          "?? .gitignore",
          "A  new.ts",
        ]);
        // Ignored files stay where they were.
        assert.isFalse(yield* fileSystem.exists(path.join(worktree, ".env")));
        assert.equal(yield* sh(box, ["for-each-ref", "refs/t3code"]), "");
      }),
    ),
  );

  it.effect("carries a staged version that differs from the working tree", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        yield* sh(laptop, ["checkout", "--quiet", "-b", "fix/staged"]);
        yield* fileSystem.writeFileString(path.join(laptop, "app.ts"), "staged content\n");
        yield* sh(laptop, ["add", "app.ts"]);
        yield* fileSystem.writeFileString(path.join(laptop, "app.ts"), "unstaged content\n");

        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "staged", outDir });
        const worktree = path.join(root, "box-staged");
        yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "staged",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });

        assert.equal(
          yield* fileSystem.readFileString(path.join(worktree, "app.ts")),
          "unstaged content\n",
        );
        assert.equal(yield* sh(worktree, ["show", ":app.ts"]), "staged content");
      }),
    ),
  );

  it.effect("carries unstaged edits to a force-added ignored file", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        yield* sh(laptop, ["checkout", "--quiet", "-b", "fix/force-added"]);
        yield* fileSystem.writeFileString(path.join(laptop, ".gitignore"), "fixture.txt\n");
        yield* fileSystem.writeFileString(path.join(laptop, "fixture.txt"), "staged content\n");
        yield* sh(laptop, ["add", "-f", "fixture.txt"]);
        yield* fileSystem.writeFileString(path.join(laptop, "fixture.txt"), "unstaged content\n");

        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "force-added", outDir });
        const worktree = path.join(root, "box-force-added");
        yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "force-added",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });

        assert.equal(yield* sh(worktree, ["show", ":fixture.txt"]), "staged content");
        assert.equal(
          yield* fileSystem.readFileString(path.join(worktree, "fixture.txt")),
          "unstaged content\n",
        );
      }),
    ),
  );

  it.effect("leaves ignored files behind when a force-added file became a directory", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, outDir } = yield* repos;
        yield* fileSystem.writeFileString(path.join(laptop, ".gitignore"), "fixture\n");
        yield* fileSystem.writeFileString(path.join(laptop, "fixture"), "staged content\n");
        yield* sh(laptop, ["add", "-f", "fixture"]);
        yield* fileSystem.remove(path.join(laptop, "fixture"));
        yield* fileSystem.makeDirectory(path.join(laptop, "fixture"));
        yield* fileSystem.writeFileString(path.join(laptop, "fixture", "secret.env"), "token\n");

        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "force-dir", outDir });

        const files = yield* sh(laptop, ["ls-tree", "-r", "--name-only", packed.snapshot]);
        assert.notInclude(files.split("\n"), "fixture/secret.env");
      }),
    ),
  );

  it.effect("applies a retried move over the ref an interrupted try left behind", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        yield* workOnLaptop(laptop);

        // The first try got as far as fetching its snapshot, then the app quit.
        const first = yield* handoff.pack({ cwd: laptop, handoffId: "retry", outDir });
        const ref = "refs/t3code/handoff/retry/snapshot";
        yield* sh(box, ["fetch", "--quiet", "--no-tags", first.bundlePath, `${ref}:${ref}`]);
        assert.equal(yield* sh(box, ["rev-parse", ref]), first.snapshot);

        // The retry packs again, and its snapshot is another commit.
        yield* fileSystem.writeFileString(
          path.join(laptop, "app.ts"),
          "export const version = 4;\n",
        );
        const retry = yield* handoff.pack({ cwd: laptop, handoffId: "retry", outDir });
        assert.notEqual(retry.snapshot, first.snapshot);

        const worktree = path.join(root, "box-retry");
        yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "retry",
          bundlePath: retry.bundlePath,
          branch: retry.branch,
          tip: retry.tip,
          snapshot: retry.snapshot,
        });
        assert.equal(
          yield* fileSystem.readFileString(path.join(worktree, "app.ts")),
          "export const version = 4;\n",
        );
        assert.equal(yield* sh(box, ["for-each-ref", "refs/t3code"]), "");
      }),
    ),
  );

  it.effect("puts the work on a fresh branch when the branch here moved on, and undoes it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        yield* workOnLaptop(laptop);
        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "h2abcdef99", outDir });

        // The box has its own commit on the same branch.
        yield* sh(box, ["checkout", "--quiet", "-b", "fix/login"]);
        yield* fileSystem.writeFileString(path.join(box, "box.ts"), "export const mine = 1;\n");
        yield* sh(box, ["add", "."]);
        yield* sh(box, ["commit", "--quiet", "-m", "box-only work"]);
        yield* sh(box, ["checkout", "--quiet", "main"]);
        const boxBranch = yield* sh(box, ["rev-parse", "fix/login"]);
        const worktreesBefore = yield* sh(box, ["worktree", "list", "--porcelain"]);

        const worktree = path.join(root, "box-worktree");
        const applied = yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "h2abcdef99",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        assert.equal(applied.branch, "fix/login-h2abcdef");
        assert.equal(yield* sh(box, ["rev-parse", "fix/login"]), boxBranch);
        assert.equal(
          yield* sh(worktree, ["rev-parse", "--abbrev-ref", "HEAD"]),
          "fix/login-h2abcdef",
        );
        assert.equal(yield* sh(worktree, ["rev-parse", "HEAD"]), packed.tip);
        assert.equal(
          yield* fileSystem.readFileString(path.join(worktree, "app.ts")),
          "export const version = 3;\n",
        );

        // A caller that fails later takes the checkout and the fresh branch back out.
        yield* applied.undo;
        assert.equal(yield* sh(box, ["branch", "--list", "fix/login-h2abcdef"]), "");
        assert.equal(yield* sh(box, ["rev-parse", "fix/login"]), boxBranch);
        assert.equal(yield* sh(box, ["worktree", "list", "--porcelain"]), worktreesBefore);
        assert.isFalse(yield* fileSystem.exists(worktree));
      }),
    ),
  );

  it.effect("puts the work on a fresh branch when the box has that branch checked out", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        // The thread works on main itself, ahead of the main the box has checked out.
        yield* fileSystem.writeFileString(
          path.join(laptop, "app.ts"),
          "export const version = 2;\n",
        );
        yield* sh(laptop, ["commit", "--quiet", "-am", "unpushed on main"]);
        yield* fileSystem.writeFileString(
          path.join(laptop, "new.ts"),
          "export const fresh = true;\n",
        );
        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "1a2b3c4d5e6f", outDir });
        assert.equal(packed.branch, "main");
        const boxMain = yield* sh(box, ["rev-parse", "main"]);

        const worktree = path.join(root, "box-worktree");
        const applied = yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "1a2b3c4d5e6f",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        assert.equal(applied.branch, "main-1a2b3c4d");
        // The box's own checkout of main is untouched.
        assert.equal(yield* sh(box, ["rev-parse", "main"]), boxMain);
        assert.equal(yield* sh(box, ["rev-parse", "--abbrev-ref", "HEAD"]), "main");
        assert.deepEqual(yield* status(box), []);
        assert.equal(yield* sh(worktree, ["rev-parse", "--abbrev-ref", "HEAD"]), "main-1a2b3c4d");
        assert.equal(yield* sh(worktree, ["rev-parse", "HEAD"]), packed.tip);
        assert.deepEqual(yield* status(worktree), ["?? new.ts"]);
      }),
    ),
  );

  it.effect("moves a branch that is behind forward, and undoes it when a later step fails", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        yield* workOnLaptop(laptop);
        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "h3", outDir });
        // The box has the branch at main, behind the laptop's tip.
        yield* sh(box, ["branch", "fix/login", "main"]);
        const before = yield* sh(box, ["rev-parse", "fix/login"]);

        // The worktree path is taken, so adding the worktree fails after the branch moved.
        const taken = path.join(root, "taken");
        yield* fileSystem.makeDirectory(taken);
        yield* fileSystem.writeFileString(path.join(taken, "keep.txt"), "mine\n");
        const failed = yield* handoff
          .apply({
            repoRoot: box,
            worktreePath: taken,
            handoffId: "h3",
            bundlePath: packed.bundlePath,
            branch: packed.branch,
            tip: packed.tip,
            snapshot: packed.snapshot,
          })
          .pipe(Effect.flip);
        assert.equal(failed._tag, "HandoffGitStepError");
        assert.equal(yield* sh(box, ["rev-parse", "fix/login"]), before);
        assert.equal(yield* sh(box, ["for-each-ref", "refs/t3code"]), "");
        assert.equal(yield* fileSystem.readFileString(path.join(taken, "keep.txt")), "mine\n");

        // With a free path it moves forward and applies.
        const applied = yield* handoff.apply({
          repoRoot: box,
          worktreePath: path.join(root, "box-worktree"),
          handoffId: "h3",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        assert.equal(applied.branch, "fix/login");
        assert.equal(yield* sh(box, ["rev-parse", "fix/login"]), packed.tip);
      }),
    ),
  );

  it.effect("carries the whole working tree when the thread sits in a subdirectory", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        yield* workOnLaptop(laptop);
        const packages = path.join(laptop, "packages");
        yield* fileSystem.makeDirectory(packages);
        yield* fileSystem.writeFileString(path.join(packages, "lib.ts"), "export const lib = 1;\n");

        const packed = yield* handoff.pack({ cwd: packages, handoffId: "h6", outDir });
        const worktree = path.join(root, "box-worktree");
        yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "h6",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        // Edits above the subdirectory travel too, not only those under it.
        assert.deepEqual(yield* status(worktree), [
          " D old.ts",
          " M app.ts",
          "?? .gitignore",
          "?? packages/",
          "A  new.ts",
        ]);
      }),
    ),
  );

  it.effect("runs no repository hooks, and its undo keeps a branch someone moved since", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const handoff = yield* HandoffGit.HandoffGit;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        // A developer's global core.hooksPath must not receive the hooks this test installs.
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-handoff-home-" });
        const globalHooks = path.join(home, "global-hooks");
        yield* fileSystem.makeDirectory(globalHooks);
        yield* fileSystem.writeFileString(
          path.join(home, "gitconfig"),
          `[core]\n\thooksPath = ${globalHooks}\n`,
        );
        const env = process.env;
        const previousGlobal = env.GIT_CONFIG_GLOBAL;
        env.GIT_CONFIG_GLOBAL = path.join(home, "gitconfig");
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (previousGlobal === undefined) delete env.GIT_CONFIG_GLOBAL;
            else env.GIT_CONFIG_GLOBAL = previousGlobal;
          }),
        );
        const { laptop, box, outDir } = yield* repos;
        yield* workOnLaptop(laptop);
        const ran = path.join(path.dirname(box), "hook-ran");
        const installHook = (repo: string, name: string) =>
          Effect.gen(function* () {
            // `--git-path hooks` would follow a global core.hooksPath; keep hooks in this repo.
            const gitDir = yield* sh(repo, [
              "rev-parse",
              "--path-format=absolute",
              "--git-common-dir",
            ]);
            const hooks = path.join(gitDir, "hooks");
            yield* sh(repo, ["config", "core.hooksPath", hooks]);
            const hook = path.join(hooks, name);
            yield* fileSystem.makeDirectory(hooks, { recursive: true });
            yield* fileSystem.writeFileString(hook, `#!/bin/sh\ntouch "${ran}"\nexit 1\n`);
            yield* fileSystem.chmod(hook, 0o755);
          });
        yield* installHook(laptop, "reference-transaction");
        yield* installHook(laptop, "post-index-change");
        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "h7", outDir });
        assert.isFalse(yield* fileSystem.exists(ran));
        // Checkout and ref hooks must not run with this machine's rights on content another one sent.
        yield* installHook(box, "post-checkout");
        yield* installHook(box, "reference-transaction");

        const applied = yield* handoff.apply({
          repoRoot: box,
          worktreePath: path.join(path.dirname(box), "box-worktree"),
          handoffId: "h7",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        assert.isFalse(yield* fileSystem.exists(ran));

        // Someone moves the branch the apply created; taking the apply back leaves it theirs.
        const moved = yield* sh(box, ["rev-parse", "main"]);
        yield* sh(box, [
          "-c",
          "core.hooksPath=/dev/null",
          "update-ref",
          "refs/heads/fix/login",
          moved,
        ]);
        yield* applied.undo;
        assert.isFalse(yield* fileSystem.exists(ran));
        assert.equal(yield* sh(box, ["rev-parse", "fix/login"]), moved);
        assert.deepEqual(yield* fileSystem.readDirectory(globalHooks), []);
      }),
    ),
  );

  it.effect("carries commits only another remote has, and takes the whole apply back", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        yield* workOnLaptop(laptop);
        // Pushed to a fork the box has never heard of.
        const fork = path.join(root, "fork.git");
        yield* sh(root, ["init", "--quiet", "--bare", fork]);
        yield* sh(laptop, ["remote", "add", "fork", fork]);
        yield* sh(laptop, ["push", "--quiet", "fork", "fix/login"]);
        yield* sh(laptop, ["fetch", "--quiet", "fork"]);

        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "h6", outDir });
        const worktree = path.join(root, "box-worktree");
        // A snapshot sent with a tip it was not made on is refused before any branch moves.
        const mismatched = yield* handoff
          .apply({
            repoRoot: box,
            worktreePath: worktree,
            handoffId: "h6",
            bundlePath: packed.bundlePath,
            branch: packed.branch,
            tip: yield* sh(box, ["rev-parse", "main"]),
            snapshot: packed.snapshot,
          })
          .pipe(Effect.flip);
        assert.equal(mismatched._tag, "HandoffGitStepError");
        assert.equal(yield* sh(box, ["for-each-ref", "refs/heads/fix/login"]), "");
        const applied = yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "h6",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        assert.equal(yield* sh(worktree, ["rev-parse", "HEAD"]), packed.tip);

        // A second apply aimed at the same path fails without touching the checkout there.
        const occupied = yield* handoff
          .apply({
            repoRoot: box,
            worktreePath: worktree,
            handoffId: "h6",
            bundlePath: packed.bundlePath,
            branch: packed.branch,
            tip: packed.tip,
            snapshot: packed.snapshot,
          })
          .pipe(Effect.flip);
        assert.equal(occupied._tag, "HandoffGitStepError");
        assert.include(occupied.message, "already sits");
        assert.equal(yield* sh(worktree, ["rev-parse", "HEAD"]), packed.tip);

        // A caller whose own next step fails leaves neither the checkout nor the branch.
        yield* applied.undo;
        assert.isFalse(yield* fileSystem.exists(worktree));
        assert.equal(yield* sh(box, ["for-each-ref", "refs/heads/fix/login"]), "");
      }),
    ),
  );

  it.effect("fetches the base a bundle builds on, and refuses work over the size limit", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        // The laptop's branch builds on a commit pushed after the box cloned.
        yield* fileSystem.writeFileString(path.join(laptop, "pushed.ts"), "export const p = 1;\n");
        yield* sh(laptop, ["add", "."]);
        yield* sh(laptop, ["commit", "--quiet", "-m", "pushed later"]);
        // Pushed through the remote, so the laptop knows origin has it and the
        // bundle leaves it out: the box has to fetch it.
        yield* sh(laptop, ["push", "--quiet", "origin", "main"]);
        yield* workOnLaptop(laptop);
        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "h4", outDir });
        assert.isFalse(
          (yield* sh(packed.bundlePath.replace(/\/[^/]+$/, ""), [
            "bundle",
            "list-heads",
            packed.bundlePath,
          ])).includes(yield* sh(laptop, ["rev-parse", "main"])),
        );
        const applied = yield* handoff.apply({
          repoRoot: box,
          worktreePath: path.join(root, "box-worktree"),
          handoffId: "h4",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        assert.equal(applied.branch, "fix/login");
        assert.isTrue(yield* fileSystem.exists(path.join(root, "box-worktree", "pushed.ts")));

        // An untracked file bigger than a handoff carries, and incompressible.
        const random = yield* SecureRandom.SecureRandom;
        yield* fileSystem.writeFile(
          path.join(laptop, "big.bin"),
          yield* random.randomBytes(HandoffGit.MAX_HANDOFF_BUNDLE_BYTES + 1024).pipe(Effect.orDie),
        );
        const tooLarge = yield* handoff
          .pack({ cwd: laptop, handoffId: "h5", outDir })
          .pipe(Effect.flip);
        assert.equal(tooLarge._tag, "HandoffTooLargeError");
        assert.isFalse(yield* fileSystem.exists(path.join(outDir, "h5.bundle")));
        // The refused pack kept no departure; only the earlier one is there.
        assert.equal(yield* refs(laptop), "refs/t3code/handoff/h4/left");
      }),
    ),
  );
  it.effect("packs exactly the ignored dispatch documents, and keeps the departure", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, left } = yield* leave();
        // Machine-local files under `.claude/` and `.env` stay behind.
        assert.equal(
          yield* sh(laptop, ["ls-tree", "-r", "--name-only", left.snapshot]),
          [
            ".claude/brainstorms/b.md",
            ".claude/docs/d.md",
            ".claude/plans/p.md",
            ".claude/work/CURRENT.md",
            "app.ts",
            "new.ts",
          ].join("\n"),
        );
        // The bundle carries the snapshot ref alone; the departure ref stays in the repository.
        assert.equal(
          yield* sh(laptop, ["bundle", "list-heads", left.bundlePath]),
          `${left.snapshot} refs/t3code/handoff/d1/snapshot`,
        );
        assert.equal(yield* refs(laptop), "refs/t3code/handoff/d1/left");
        assert.deepEqual(yield* handoff.departedAt({ cwd: laptop, handoffId: "d1" }), {
          tip: left.tip,
          snapshot: left.snapshot,
        });
        assert.isNull(yield* handoff.departedAt({ cwd: laptop, handoffId: "never-packed" }));

        yield* handoff.forgetDeparture({ cwd: laptop, handoffId: "d1" });
        assert.isNull(yield* handoff.departedAt({ cwd: laptop, handoffId: "d1" }));
        assert.equal(yield* refs(laptop), "");
        // Forgetting what is already gone is not a failure.
        yield* handoff.forgetDeparture({ cwd: laptop, handoffId: "d1" });
      }),
    ),
  );

  it.effect("carries only the documents that exist, from a subdirectory of the checkout", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const handoff = yield* HandoffGit.HandoffGit;
        const path = yield* Path.Path;
        const { laptop, outDir } = yield* repos;
        yield* writeAt(laptop, ".git/info/exclude", ".claude/\n");
        yield* writeAt(laptop, ".claude/work/CURRENT.md", "now\n");
        yield* writeAt(laptop, ".claude/work/session.json", "{}\n");
        yield* writeAt(laptop, "packages/lib.ts", "export const lib = 1;\n");

        const packed = yield* handoff.pack({
          cwd: path.join(laptop, "packages"),
          handoffId: "sub",
          outDir,
        });
        assert.equal(
          yield* sh(laptop, ["ls-tree", "-r", "--name-only", packed.snapshot]),
          [".claude/work/CURRENT.md", "app.ts", "old.ts", "packages/lib.ts"].join("\n"),
        );
      }),
    ),
  );

  it.effect("leaves untracked nested repositories out, with or without a commit", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { root, laptop, box, outDir } = yield* repos;
        yield* writeAt(laptop, "src/keep.ts", "export const keep = 1;\n");
        yield* nestedRepo(laptop, "vendor/lib", { commit: true });
        yield* nestedRepo(laptop, "src/scratch", { commit: false });
        // `.git` is a file here, pointing at a Git directory kept elsewhere.
        yield* sh(root, [
          "init",
          "--quiet",
          `--separate-git-dir=${path.join(root, "linked.git")}`,
          path.join(laptop, "linked"),
        ]);
        yield* writeAt(laptop, "linked/f.txt", "x\n");

        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "nest", outDir });

        assert.deepEqual(packed.leftOut, ["linked", "src/scratch", "vendor/lib"]);
        assert.equal(
          yield* sh(laptop, ["ls-tree", "-r", "--name-only", packed.snapshot]),
          ["app.ts", "old.ts", "src/keep.ts"].join("\n"),
        );
        const worktree = path.join(root, "box-worktree");
        yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "nest",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        assert.deepEqual(yield* status(worktree), ["?? src/"]);
        assert.equal(yield* readAt(worktree, "src/keep.ts"), "export const keep = 1;\n");
        for (const left of ["vendor/lib", "src/scratch", "linked"]) {
          assert.equal(yield* readAt(worktree, `${left}/f.txt`), "<missing>");
        }
        // The checkout it left keeps its repositories.
        assert.equal(yield* readAt(laptop, "vendor/lib/f.txt"), "x\n");
      }),
    ),
  );

  it.effect("still refuses a nested repository the user staged", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, outDir } = yield* repos;
        yield* nestedRepo(laptop, "vendor/lib", { commit: true });
        yield* sh(laptop, ["add", "vendor/lib"]);
        const refused = yield* Effect.flip(
          handoff.pack({ cwd: laptop, handoffId: "staged-nested", outDir }),
        );
        assert.match(refused.message, /embedded git repository without a \.gitmodules/);
      }),
    ),
  );

  it.effect("carries a dispatch folder's documents and leaves its nested repositories out", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, outDir } = yield* repos;
        yield* writeAt(laptop, ".git/info/exclude", ".claude/\n");
        yield* writeAt(laptop, ".claude/docs/d.md", "doc\n");
        yield* nestedRepo(laptop, ".claude/docs/runbooks", { commit: true });
        // A folder holding nothing but a repository.
        yield* nestedRepo(laptop, ".claude/brainstorms/only", { commit: false });
        // Ignored and not carried: it stays behind like any other machine-local file.
        yield* nestedRepo(laptop, ".claude/work/cache", { commit: true });

        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "docs", outDir });

        assert.deepEqual(packed.leftOut, [".claude/brainstorms/only", ".claude/docs/runbooks"]);
        assert.equal(
          yield* sh(laptop, ["ls-tree", "-r", "--name-only", packed.snapshot]),
          [".claude/docs/d.md", "app.ts", "old.ts"].join("\n"),
        );
      }),
    ),
  );

  it.effect(
    "names left-out repositories from the checkout's root, whatever directory it sits in",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const handoff = yield* HandoffGit.HandoffGit;
          const { laptop, outDir } = yield* repos;
          yield* writeAt(laptop, ".git/info/exclude", ".claude/\n");
          yield* writeAt(laptop, "packages/lib.ts", "export const lib = 1;\n");
          yield* writeAt(laptop, ".claude/docs/d.md", "doc\n");
          yield* nestedRepo(laptop, "vendor/lib", { commit: true });
          yield* nestedRepo(laptop, "packages/inner", { commit: false });
          yield* nestedRepo(laptop, ".claude/docs/runbooks", { commit: true });

          const packed = yield* handoff.pack({
            cwd: path.join(laptop, "packages"),
            handoffId: "sub-nested",
            outDir,
          });

          assert.deepEqual(packed.leftOut, [
            ".claude/docs/runbooks",
            "packages/inner",
            "vendor/lib",
          ]);
          assert.equal(
            yield* sh(laptop, ["ls-tree", "-r", "--name-only", packed.snapshot]),
            [".claude/docs/d.md", "app.ts", "old.ts", "packages/lib.ts"].join("\n"),
          );
        }),
      ),
  );

  it.effect("excludes a repository whose name has glob characters, and only that one", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, outDir } = yield* repos;
        yield* nestedRepo(laptop, "lib[1]", { commit: true });
        yield* nestedRepo(laptop, "star*", { commit: false });
        yield* writeAt(laptop, "lib1/k.ts", "export const k = 1;\n");
        yield* writeAt(laptop, "starfish/s.ts", "export const s = 1;\n");

        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "glob", outDir });

        assert.deepEqual(packed.leftOut, ["lib[1]", "star*"]);
        assert.equal(
          yield* sh(laptop, ["ls-tree", "-r", "--name-only", packed.snapshot]),
          ["app.ts", "lib1/k.ts", "old.ts", "starfish/s.ts"].join("\n"),
        );
      }),
    ),
  );

  it.effect("accepts a return to the checkout that still holds the repositories it left out", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { laptop, box, root, outDir, left } = yield* leave({ nested: true });
        assert.deepEqual(left.leftOut, [".claude/docs/runbooks", "vendor/lib"]);
        const back = yield* workAway({ box, root, outDir, left, commit: true });
        assert.deepEqual(back.leftOut, []);
        const vendorHead = yield* sh(path.join(laptop, "vendor/lib"), ["rev-parse", "HEAD"]);

        yield* inPlace(laptop, back);

        assert.equal(yield* sh(laptop, ["rev-parse", "HEAD"]), back.tip);
        assert.equal(yield* readAt(laptop, "app.ts"), "export const version = 4;\n");
        assert.equal(yield* readAt(laptop, "vendor/lib/f.txt"), "x\n");
        assert.equal(yield* readAt(laptop, ".claude/docs/runbooks/f.txt"), "x\n");
        assert.equal(yield* sh(path.join(laptop, "vendor/lib"), ["rev-parse", "HEAD"]), vendorHead);
        assert.equal(yield* sh(path.join(laptop, "vendor/lib"), ["status", "--porcelain"]), "");
      }),
    ),
  );

  it.effect("arrives with the documents uncommitted, hidden once by anchored exclude lines", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { box, root, left } = yield* leave();
        // No exclude file at all on this side yet.
        yield* fileSystem.remove(path.join(box, ".git", "info"), { recursive: true, force: true });
        const apply = (name: string) =>
          handoff.apply({
            repoRoot: box,
            worktreePath: path.join(root, name),
            handoffId: "d1",
            bundlePath: left.bundlePath,
            branch: left.branch,
            tip: left.tip,
            snapshot: left.snapshot,
          });

        yield* apply("first");
        yield* apply("second");

        for (const name of ["first", "second"]) {
          const worktree = path.join(root, name);
          assert.equal(yield* readAt(worktree, ".claude/plans/p.md"), "plan v1\n");
          assert.equal(yield* readAt(worktree, ".claude/brainstorms/b.md"), "brainstorm\n");
          assert.equal(yield* readAt(worktree, ".claude/docs/d.md"), "doc\n");
          assert.equal(yield* readAt(worktree, ".claude/work/CURRENT.md"), "now: laptop\n");
          assert.equal(yield* readAt(worktree, ".claude/work/session.json"), "<missing>");
          assert.equal(yield* readAt(worktree, ".claude/work/wave-run-1.json.alive"), "<missing>");
          assert.equal(yield* readAt(worktree, ".env"), "<missing>");
          assert.deepEqual(yield* status(worktree), [" D old.ts", " M app.ts", "?? new.ts"]);
        }
        assert.equal(
          yield* readAt(box, ".git/info/exclude"),
          "/.claude/plans/\n/.claude/brainstorms/\n/.claude/docs/\n/.claude/work/CURRENT.md\n",
        );
      }),
    ),
  );

  it.effect("keeps new files visible under a carried path the tip tracks", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        yield* writeAt(laptop, ".git/info/exclude", ".claude/\n");
        yield* writeAt(laptop, ".claude/docs/tracked.md", "tracked\n");
        yield* sh(laptop, ["add", "--force", ".claude/docs/tracked.md"]);
        yield* sh(laptop, ["commit", "--quiet", "-m", "track a doc"]);
        yield* writeAt(laptop, ".claude/docs/new.md", "new\n");
        yield* writeAt(laptop, ".claude/work/CURRENT.md", "now\n");
        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "tr", outDir });
        // A hand-kept exclude file without a final newline keeps its own last line intact.
        yield* writeAt(box, ".git/info/exclude", "# mine\n/scratch");

        const worktree = path.join(root, "box-worktree");
        yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "tr",
          bundlePath: packed.bundlePath,
          branch: null,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        assert.deepEqual(yield* status(worktree), ["?? .claude/docs/new.md"]);
        assert.equal(
          yield* readAt(box, ".git/info/exclude"),
          "# mine\n/scratch\n/.claude/work/CURRENT.md\n",
        );
      }),
    ),
  );

  it.effect("restores distinct staged and working edits on return to the original checkout", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { laptop, box, root, outDir, left } = yield* leave();
        const back = yield* workAway({
          box,
          root,
          outDir,
          left,
          commit: false,
          stageBeforeEditing: true,
        });

        const applied = yield* inPlace(laptop, back);
        assert.equal(applied.branch, "fix/login");
        assert.equal(yield* sh(laptop, ["show", ":app.ts"]), "export const version = 8;");
        assert.equal(yield* readAt(laptop, "app.ts"), "export const version = 4;\n");
        assert.equal(yield* readAt(laptop, ".claude/plans/p.md"), "plan v2\n");

        yield* applied.undo;
        assert.equal(yield* sh(laptop, ["show", ":app.ts"]), "export const version = 2;");
        assert.equal(yield* readAt(laptop, "app.ts"), "export const version = 3;\n");
        assert.equal(yield* readAt(laptop, ".claude/plans/p.md"), "plan v1\n");
      }),
    ),
  );

  it.effect("returns to the checkout it left, with the other side's work uncommitted", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, root, outDir, left } = yield* leave();
        const back = yield* workAway({ box, root, outDir, left, commit: true });
        const before = yield* sh(laptop, ["status", "--porcelain"]);
        // Machine-local files may change while the thread is away; they never travelled.
        yield* writeAt(laptop, ".claude/work/session.json", '{"s":"later"}\n');

        const applied = yield* inPlace(laptop, back);

        assert.equal(applied.branch, "fix/login");
        assert.equal(yield* sh(laptop, ["rev-parse", "HEAD"]), back.tip);
        assert.equal(yield* sh(laptop, ["rev-parse", "fix/login"]), back.tip);
        assert.equal(yield* sh(laptop, ["log", "-1", "--format=%s"]), "away: add file");
        assert.equal(yield* readAt(laptop, "app.ts"), "export const version = 4;\n");
        assert.equal(yield* readAt(laptop, "away.ts"), "export const away = 1;\n");
        assert.equal(yield* readAt(laptop, "extra.ts"), "export const extra = true;\n");
        assert.equal(yield* readAt(laptop, "new.ts"), "<missing>");
        assert.equal(yield* readAt(laptop, "old.ts"), "<missing>");
        assert.equal(yield* readAt(laptop, ".claude/plans/p.md"), "plan v2\n");
        assert.equal(yield* readAt(laptop, ".claude/plans/more.md"), "more\n");
        assert.equal(yield* readAt(laptop, ".claude/work/CURRENT.md"), "now: away\n");
        assert.equal(yield* readAt(laptop, ".claude/work/session.json"), '{"s":"later"}\n');
        assert.equal(yield* readAt(laptop, ".env"), "SECRET=1\n");
        // The other side's changes show as uncommitted, none of them staged.
        assert.deepEqual(yield* status(laptop), [" D old.ts", " M app.ts", "?? extra.ts"]);
        assert.equal(yield* sh(laptop, ["diff", "--cached", "--name-only"]), "");
        // The departure and the temporary ref are both spent.
        assert.equal(yield* refs(laptop), "");
        assert.isNull(yield* handoff.departedAt({ cwd: laptop, handoffId: "d1" }));
        assert.equal(
          yield* readAt(laptop, ".git/info/exclude"),
          ".claude/\n.env\n/.claude/plans/\n/.claude/brainstorms/\n/.claude/docs/\n/.claude/work/CURRENT.md\n",
        );

        // A caller whose own next step fails takes it all back out.
        yield* applied.undo;
        assert.equal(yield* sh(laptop, ["rev-parse", "HEAD"]), left.tip);
        assert.equal(yield* sh(laptop, ["rev-parse", "fix/login"]), left.tip);
        assert.equal(yield* readAt(laptop, "app.ts"), "export const version = 3;\n");
        assert.equal(yield* readAt(laptop, "away.ts"), "<missing>");
        assert.equal(yield* readAt(laptop, "new.ts"), "export const fresh = true;\n");
        assert.equal(yield* readAt(laptop, ".claude/plans/p.md"), "plan v1\n");
        assert.equal(yield* readAt(laptop, ".claude/plans/more.md"), "<missing>");
        assert.equal(yield* sh(laptop, ["status", "--porcelain"]), before);
        assert.equal(yield* refs(laptop), "refs/t3code/handoff/d1/left");
      }),
    ),
  );

  it.effect("moves a detached checkout's HEAD and leaves the branch where it was", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { laptop, box, root, outDir, left } = yield* leave({ detach: true });
        assert.isNull(left.branch);
        const back = yield* workAway({ box, root, outDir, left, commit: true });

        const applied = yield* inPlace(laptop, back);

        assert.isNull(applied.branch);
        assert.equal(yield* sh(laptop, ["rev-parse", "HEAD"]), back.tip);
        assert.equal(yield* sh(laptop, ["branch", "--show-current"]), "");
        assert.equal(yield* sh(laptop, ["rev-parse", "fix/login"]), left.tip);
        assert.equal(yield* readAt(laptop, "app.ts"), "export const version = 4;\n");
      }),
    ),
  );

  it.effect("updates the working tree alone when the other side made no commit", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { laptop, box, root, outDir, left } = yield* leave();
        const back = yield* workAway({ box, root, outDir, left, commit: false });
        assert.equal(back.tip, left.tip);

        yield* inPlace(laptop, back);

        assert.equal(yield* sh(laptop, ["rev-parse", "fix/login"]), left.tip);
        assert.equal(yield* readAt(laptop, "app.ts"), "export const version = 4;\n");
        assert.equal(yield* readAt(laptop, "extra.ts"), "export const extra = true;\n");
        assert.deepEqual(yield* status(laptop), [" D old.ts", " M app.ts", "?? extra.ts"]);
      }),
    ),
  );

  it.effect("refuses a checkout that changed after the thread left, and touches nothing", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const handoff = yield* HandoffGit.HandoffGit;
        const path = yield* Path.Path;
        const { laptop, box, root, outDir, left } = yield* leave();
        const back = yield* workAway({ box, root, outDir, left, commit: true });
        const refusing = (reason: string) =>
          Effect.gen(function* () {
            const before = yield* fingerprint(laptop);
            const refused = yield* Effect.flip(inPlace(laptop, back));
            assert.equal(changedReason(refused), reason);
            assert.equal(yield* fingerprint(laptop), before);
          });

        yield* writeAt(laptop, "app.ts", "export const version = 9;\n");
        yield* refusing("uncommitted changes since the thread left");
        yield* writeAt(laptop, "app.ts", "export const version = 3;\n");

        yield* writeAt(laptop, "late.ts", "export const late = true;\n");
        yield* refusing("uncommitted changes since the thread left");
        yield* sh(laptop, ["clean", "--quiet", "--force", "late.ts"]);

        yield* writeAt(laptop, ".claude/work/CURRENT.md", "now: edited since\n");
        yield* refusing("uncommitted changes since the thread left");
        yield* writeAt(laptop, ".claude/work/CURRENT.md", "now: laptop\n");

        // Untouched again, so it would have been accepted: the refusals were about the edits.
        yield* sh(laptop, ["commit", "--quiet", "-am", "committed after leaving"]);
        yield* refusing("HEAD moved");
        yield* sh(laptop, ["reset", "--quiet", "--hard", left.tip]);
        // The reset undid the working edits too, so the tree no longer matches the departure.
        yield* refusing("uncommitted changes since the thread left");

        yield* sh(laptop, ["checkout", "--quiet", "--", "."]);
        yield* handoff.forgetDeparture({ cwd: laptop, handoffId: "d1" });
        const before = yield* fingerprint(laptop);
        const forgotten = yield* Effect.flip(inPlace(laptop, back));
        assert.equal(forgotten._tag, "HandoffCheckoutChangedError");
        assert.equal(yield* fingerprint(laptop), before);

        const gone = yield* Effect.flip(inPlace(path.join(root, "no-such-checkout"), back));
        assert.equal(gone._tag, "HandoffCheckoutChangedError");
      }),
    ),
  );

  it.effect("refuses a package that does not descend from the departure tip", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir } = yield* leave();
        const before = yield* fingerprint(laptop);
        // Another line of work on the box, unrelated to the laptop's branch.
        yield* writeAt(box, "other.ts", "export const other = 1;\n");
        yield* sh(box, ["add", "other.ts"]);
        yield* sh(box, ["commit", "--quiet", "-m", "unrelated"]);
        const stray = yield* handoff.pack({ cwd: box, handoffId: "a1", outDir });

        const refused = yield* Effect.flip(inPlace(laptop, stray));

        assert.equal(refused._tag, "HandoffBranchDivergedError");
        assert.equal(yield* fingerprint(laptop), before);
      }),
    ),
  );

  it.effect(
    "a retried departure keeps the first snapshot, so a return cannot undo later edits",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const handoff = yield* HandoffGit.HandoffGit;
          const path = yield* Path.Path;
          const { laptop, box, root, outDir, left } = yield* leave();
          const back = yield* workAway({ box, root, outDir, left, commit: true });
          // The first try landed there but its reply was lost; the checkout changes before the retry.
          yield* writeAt(laptop, "notes.md", "written while the move was uncertain\n");
          const retryDir = path.join(root, "retry");
          yield* (yield* FileSystem.FileSystem).makeDirectory(retryDir);
          const retried = yield* handoff.pack({ cwd: laptop, handoffId: "d1", outDir: retryDir });
          assert.notEqual(retried.snapshot, left.snapshot);

          assert.deepEqual(yield* handoff.departedAt({ cwd: laptop, handoffId: "d1" }), {
            tip: left.tip,
            snapshot: left.snapshot,
          });
          const refused = yield* Effect.flip(inPlace(laptop, back));
          assert.equal(changedReason(refused), "uncommitted changes since the thread left");
          assert.equal(yield* readAt(laptop, "notes.md"), "written while the move was uncertain\n");
          assert.equal(yield* readAt(laptop, "app.ts"), "export const version = 3;\n");
        }),
      ),
  );

  it.effect("refuses a return over staged content the working tree no longer shows", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { laptop, box, root, outDir, left } = yield* leave();
        const back = yield* workAway({ box, root, outDir, left, commit: true });

        yield* writeAt(laptop, "app.ts", "export const version = 5;\n");
        yield* sh(laptop, ["add", "app.ts"]);
        yield* writeAt(laptop, "app.ts", "export const version = 3;\n");
        assert.equal(yield* sh(laptop, ["diff", "--cached", "--name-only"]), "app.ts");

        const before = yield* fingerprint(laptop);
        const refused = yield* Effect.flip(inPlace(laptop, back));

        assert.equal(refused._tag, "HandoffCheckoutChangedError");
        assert.equal(yield* fingerprint(laptop), before);
        assert.equal(yield* sh(laptop, ["show", ":app.ts"]), "export const version = 5;");
      }),
    ),
  );

  it.effect("refuses a return when the checkout changes while the base is fetched", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { laptop, box, root, outDir, left } = yield* leave();
        yield* workAway({ box, root, outDir, left, commit: true });
        const away = path.join(root, "away");
        // Pushed first, so the package leaves those commits out and the laptop has to fetch them.
        yield* sh(away, ["push", "--quiet", "origin", "fix/login"]);
        const pushedDir = path.join(root, "pushed");
        yield* fileSystem.makeDirectory(pushedDir);
        const back = yield* HandoffGit.HandoffGit.pipe(
          Effect.flatMap((handoff) =>
            handoff.pack({ cwd: away, handoffId: "a1", outDir: pushedDir }),
          ),
        );
        const editedDuringFetch = "export const version = 9;\n";
        const edit = fileSystem
          .writeFileString(path.join(laptop, "app.ts"), editedDuringFetch)
          .pipe(Effect.orDie);
        const layerEditingDuringFetch = HandoffGit.layer.pipe(
          Layer.provide(
            Layer.effect(
              VcsProcess.VcsProcess,
              Effect.gen(function* () {
                const processes = yield* VcsProcess.VcsProcess;
                return VcsProcess.VcsProcess.of({
                  run: (input) =>
                    (input.cwd === laptop &&
                    input.args.includes("fetch") &&
                    input.args.includes("origin")
                      ? edit
                      : Effect.void
                    ).pipe(Effect.andThen(processes.run(input))),
                });
              }),
            ).pipe(Layer.provide(VcsProcess.layer)),
          ),
          Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
          // Not the suite's own instance, which the shared layer memo would hand back.
          Layer.fresh,
        );

        const refused = yield* Effect.flip(
          inPlace(laptop, back).pipe(Effect.provide(layerEditingDuringFetch)),
        );

        assert.equal(changedReason(refused), "uncommitted changes since the thread left");
        assert.equal(yield* readAt(laptop, "app.ts"), editedDuringFetch);
        assert.equal(yield* readAt(laptop, "away.ts"), "<missing>");
        assert.equal(yield* sh(laptop, ["rev-parse", "HEAD"]), left.tip);
        assert.equal(yield* refs(laptop), "refs/t3code/handoff/d1/left");
      }),
    ),
  );

  it.effect("restores the departure when a step fails after the tree was written", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { laptop, box, root, outDir, left } = yield* leave();
        const back = yield* workAway({ box, root, outDir, left, commit: true });
        const before = yield* fingerprint(laptop);
        // The branch cannot move while its lock is held, which happens after the tree changed.
        const lock = path.join(laptop, ".git", "refs", "heads", "fix", "login.lock");
        yield* fileSystem.writeFileString(lock, "");

        const failed = yield* Effect.flip(inPlace(laptop, back));

        assert.equal(failed._tag, "HandoffGitStepError");
        assert.equal(yield* fingerprint(laptop), before);
        assert.equal(yield* readAt(laptop, "away.ts"), "<missing>");
        assert.equal(yield* readAt(laptop, "extra.ts"), "<missing>");
        assert.equal(yield* refs(laptop), "refs/t3code/handoff/d1/left");

        // The departure is intact, so the same return goes through once the lock is gone.
        yield* fileSystem.remove(lock);
        yield* inPlace(laptop, back);
        assert.equal(yield* sh(laptop, ["rev-parse", "fix/login"]), back.tip);
      }),
    ),
  );

  it.effect("fetches the bundle base from another remote when origin times out", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root, origin } = yield* repos;
        // Both checkouts cloned with `git clone --origin gitlab`.
        yield* sh(laptop, ["remote", "rename", "origin", "gitlab"]);
        yield* sh(box, ["remote", "rename", "origin", "gitlab"]);
        // A branch published after the box cloned; the laptop is clean and 0 ahead of it.
        yield* sh(laptop, ["checkout", "--quiet", "-b", "fix/login"]);
        yield* fileSystem.writeFileString(path.join(laptop, "pushed.ts"), "export const p = 1;\n");
        yield* sh(laptop, ["add", "."]);
        yield* sh(laptop, ["commit", "--quiet", "-m", "pushed"]);
        yield* sh(laptop, ["push", "--quiet", "-u", "gitlab", "fix/login"]);
        const published = yield* sh(laptop, ["rev-parse", "HEAD"]);

        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "gitlab", outDir });
        // Published history stays out: the bundle builds on the commit the remote has.
        const header =
          (yield* fileSystem.readFileString(packed.bundlePath, "latin1")).split("\n\n")[0] ?? "";
        assert.isTrue(header.split("\n").some((line) => line.startsWith(`-${published}`)));
        assert.equal(packed.baseRemoteUrl, origin);

        const requested = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const server = yield* HttpServer.serve(
          Deferred.succeed(requested, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(HttpServerResponse.empty({ status: 503 })),
          ),
        ).pipe(Layer.provideMerge(NodeHttpServer.layerTest), Layer.fresh, Layer.build);
        yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
        const address = Context.get(server, HttpServer.HttpServer).address;
        if (address._tag === "UnixPathAddress") return yield* Effect.die("expected a TCP address");
        yield* sh(box, ["remote", "add", "origin", `http://127.0.0.1:${address.port}/repo.git`]);
        const applying = yield* Effect.forkScoped(
          handoff
            .apply({
              repoRoot: box,
              worktreePath: path.join(root, "box-worktree"),
              handoffId: "gitlab",
              bundlePath: packed.bundlePath,
              branch: packed.branch,
              tip: packed.tip,
              snapshot: packed.snapshot,
            })
            .pipe(Effect.result),
        );
        yield* Deferred.await(requested);
        yield* TestClock.adjust("2 minutes");
        const moved = yield* Fiber.join(applying);
        assert.equal(moved._tag, "Success", moved._tag === "Failure" ? moved.failure.message : "");
        if (moved._tag === "Success") assert.equal(moved.success.branch, "fix/login");
        assert.isTrue(yield* fileSystem.exists(path.join(root, "box-worktree", "pushed.ts")));
      }),
    ),
  );

  it.effect("keeps commits only a fork remote has when the branch tracks it beside origin", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root, origin } = yield* repos;
        const fork = path.join(root, "fork.git");
        yield* sh(root, ["clone", "--quiet", "--bare", origin, fork]);
        yield* sh(laptop, ["remote", "add", "me", fork]);
        yield* sh(laptop, ["checkout", "--quiet", "-b", "feat"]);
        yield* fileSystem.writeFileString(path.join(laptop, "forked.ts"), "export const f = 1;\n");
        yield* sh(laptop, ["add", "."]);
        yield* sh(laptop, ["commit", "--quiet", "-m", "on the fork"]);
        yield* sh(laptop, ["push", "--quiet", "-u", "me", "feat"]);

        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "fork", outDir });
        assert.equal(packed.baseRemoteUrl, origin);

        // The box cloned upstream only and cannot fetch from the fork.
        const applied = yield* handoff.apply({
          repoRoot: box,
          worktreePath: path.join(root, "box-worktree"),
          handoffId: "fork",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        assert.equal(applied.branch, "feat");
        assert.isTrue(yield* fileSystem.exists(path.join(root, "box-worktree", "forked.ts")));
      }),
    ),
  );

  it.effect("carries deleting every tracked file in a SHA-256 repository", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { root, outDir } = yield* repos;

        const sha256Origin = path.join(root, "sha256-origin.git");
        const sha256Laptop = path.join(root, "sha256-laptop");
        const sha256Box = path.join(root, "sha256-box");
        yield* sh(root, [
          "init",
          "--quiet",
          "--bare",
          "--object-format=sha256",
          "--initial-branch=main",
          sha256Origin,
        ]);
        yield* fileSystem.makeDirectory(sha256Laptop);
        yield* sh(sha256Laptop, [
          "init",
          "--quiet",
          "--object-format=sha256",
          "--initial-branch=main",
        ]);
        yield* fileSystem.writeFileString(
          path.join(sha256Laptop, "only.ts"),
          "export const only = 1;\n",
        );
        yield* sh(sha256Laptop, ["add", "."]);
        yield* sh(sha256Laptop, ["commit", "--quiet", "-m", "start"]);
        yield* sh(sha256Laptop, ["remote", "add", "origin", sha256Origin]);
        yield* sh(sha256Laptop, ["push", "--quiet", "origin", "main"]);
        yield* sh(root, ["clone", "--quiet", sha256Origin, sha256Box]);

        yield* sh(sha256Laptop, ["checkout", "--quiet", "-b", "delete-all"]);
        yield* fileSystem.remove(path.join(sha256Laptop, "only.ts"));
        const packed = yield* handoff.pack({ cwd: sha256Laptop, handoffId: "sha256-del", outDir });
        const worktree = path.join(root, "sha256-wt");
        yield* handoff.apply({
          repoRoot: sha256Box,
          worktreePath: worktree,
          handoffId: "sha256-del",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        assert.deepEqual(yield* status(worktree), [" D only.ts"]);
        assert.isFalse(yield* fileSystem.exists(path.join(worktree, "only.ts")));
      }),
    ),
  );
});
