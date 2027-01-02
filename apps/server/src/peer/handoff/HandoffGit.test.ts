import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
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

        // Only paths the sparse rules leave out may skip the working tree.
        yield* sh(sparseLaptop, ["update-index", "--skip-worktree", "old.ts"]);
        yield* fileSystem.remove(path.join(sparseLaptop, "old.ts"));
        const hidden = yield* handoff.pack({ cwd: sparseLaptop, handoffId: "hidden", outDir });
        assert.equal(
          yield* sh(sparseLaptop, [
            "diff-tree",
            "-r",
            "--name-status",
            hidden.tip,
            hidden.snapshot,
          ]),
          "M\tapp.ts\nD\told.ts",
        );

        // Turning sparse checkout off leaves its rules on disk, where they no longer apply.
        const excluded = path.join(".repos", "ref", "README.md");
        yield* sh(sparseLaptop, ["sparse-checkout", "disable"]);
        yield* sh(sparseLaptop, ["update-index", "--skip-worktree", excluded]);
        yield* fileSystem.writeFileString(path.join(sparseLaptop, excluded), "edited\n");
        const full = yield* handoff.pack({ cwd: sparseLaptop, handoffId: "full", outDir });
        assert.equal(
          yield* sh(sparseLaptop, ["show", `${full.snapshot}:.repos/ref/README.md`]),
          "edited",
        );
      }),
    ),
  );

  it.effect("keeps the source checkout's split index readable after packing", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, outDir } = yield* repos;
        yield* sh(laptop, ["config", "core.splitIndex", "true"]);
        yield* sh(laptop, ["config", "splitIndex.sharedIndexExpire", "now"]);
        yield* sh(laptop, ["config", "splitIndex.maxPercentChange", "0"]);
        yield* sh(laptop, ["update-index", "--split-index"]);
        yield* fileSystem.writeFileString(
          path.join(laptop, "app.ts"),
          "export const version = 2;\n",
        );
        yield* handoff.pack({ cwd: laptop, handoffId: "split-index", outDir });
        assert.deepEqual(yield* status(laptop), [" M app.ts"]);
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
        const pointer = `version https://hawser.github.com/spec/v1\r\noid sha256:${"c".repeat(64)}\r\nsize 42`;
        // Binary data and an empty blob must not shift the next pointer's byte boundaries.
        yield* fileSystem.writeFile(
          path.join(laptop, "binary"),
          new Uint8Array([0xff, 0, 10, 0x80]),
        );
        yield* fileSystem.writeFileString(path.join(laptop, "empty"), "");
        yield* fileSystem.makeDirectory(path.join(laptop, "many"));
        for (let index = 0; index < 300; index++) {
          yield* fileSystem.writeFileString(
            path.join(laptop, "many", `${index}.ts`),
            `export const n = ${index};\n`,
          );
        }
        // A pointer is strictly under 1024 bytes.
        yield* fileSystem.writeFileString(
          path.join(laptop, "lfs-notes.md"),
          `${pointer}\n`.padEnd(1024, "x"),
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

  it.effect("refuses a move when a blob cannot be checked for an LFS pointer", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, outDir } = yield* repos;
        yield* fileSystem.writeFileString(path.join(laptop, "lost.txt"), "lost\n");
        yield* sh(laptop, ["add", "lost.txt"]);
        yield* sh(laptop, ["commit", "-m", "lost"]);
        const blob = yield* sh(laptop, ["rev-parse", "HEAD:lost.txt"]);
        yield* fileSystem.remove(
          path.join(laptop, ".git", "objects", blob.slice(0, 2), blob.slice(2)),
        );
        // Packing stores the working file again, so it must differ from the lost blob.
        yield* fileSystem.writeFileString(path.join(laptop, "lost.txt"), "edited\n");

        const refused = yield* Effect.flip(
          handoff.pack({ cwd: laptop, handoffId: "lost-blob", outDir }),
        );
        assert.match(refused.message, /could not be checked for Git LFS files/);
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
    "skips submodules configured with update = none in .gitmodules or local config, including nested submodules, and refuses uncommitted changes to them",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const handoff = yield* HandoffGit.HandoffGit;
          const { root, laptop, box, outDir } = yield* repos;
          const baseUrl = yield* serveGitRoot(root);
          const optional = yield* makeHttpSubmodule(root, baseUrl, "opt-sub", {
            "opt.ts": "export const opt = 1;\n",
          });
          const nestedSkipped = yield* makeHttpSubmodule(root, baseUrl, "nested-opt", {
            "nested.ts": "export const nested = 1;\n",
          });
          const outer = yield* makeHttpSubmodule(root, baseUrl, "outer-sub", {
            "outer.ts": "export const outer = 1;\n",
          });
          yield* sh(outer.seed, ["submodule", "add", "--quiet", nestedSkipped.url, "nested-opt"]);
          yield* sh(outer.seed, [
            "config",
            "-f",
            ".gitmodules",
            "submodule.nested-opt.update",
            "none",
          ]);
          yield* sh(outer.seed, ["add", ".gitmodules"]);
          yield* sh(outer.seed, ["commit", "--quiet", "-m", "Add opt-in nested submodule"]);
          yield* sh(outer.seed, ["push", "--quiet", "origin", "main"]);
          yield* sh(outer.bare, ["--git-dir=.", "update-server-info"]);

          // Commit both submodules on main and push so box trusts their declarations in HEAD.
          yield* sh(laptop, ["submodule", "add", "--quiet", optional.url, "vendor/opt"]);
          yield* sh(laptop, ["config", "-f", ".gitmodules", "submodule.vendor/opt.update", "none"]);
          yield* sh(laptop, ["submodule", "add", "--quiet", outer.url, "outer"]);
          yield* sh(laptop, ["add", ".gitmodules"]);
          yield* sh(laptop, ["commit", "--quiet", "-m", "Add opt-in and active submodules"]);
          yield* sh(laptop, ["push", "--quiet", "origin", "main"]);
          yield* sh(box, ["pull", "--ff-only", "--quiet", "origin", "main"]);

          // Deinitialize optional submodule on sender and make a normal edit on a feature branch.
          yield* sh(laptop, ["checkout", "--quiet", "-b", "opt-none"]);
          yield* sh(laptop, ["submodule", "deinit", "--force", "--quiet", "--", "vendor/opt"]);
          yield* fileSystem.writeFileString(path.join(laptop, "work.txt"), "ok\n");
          const packed = yield* handoff.pack({ cwd: laptop, handoffId: "opt-none", outDir });

          // 1. Default recursive apply skips both top-level and nested `update = none` submodules.
          const wtDefault = path.join(root, "wt-opt-default");
          yield* handoff.apply({
            repoRoot: box,
            worktreePath: wtDefault,
            handoffId: "opt-none",
            bundlePath: packed.bundlePath,
            branch: packed.branch,
            tip: packed.tip,
            snapshot: packed.snapshot,
            submodules: "recursive",
          });
          assert.isFalse(yield* fileSystem.exists(path.join(wtDefault, "vendor", "opt", ".git")));
          assert.isTrue(yield* fileSystem.exists(path.join(wtDefault, "outer", ".git")));
          assert.isFalse(
            yield* fileSystem.exists(path.join(wtDefault, "outer", "nested-opt", ".git")),
          );

          // 2. Local config `update = none` (here via an included file) skips an active submodule; `update = checkout` opts in.
          const included = path.join(root, "box-included.config");
          yield* sh(box, ["config", "-f", included, "submodule.outer.update", "none"]);
          yield* sh(box, ["config", "--local", "include.path", included]);
          yield* sh(box, ["config", "--local", "submodule.vendor/opt.update", "checkout"]);
          const wtLocal = path.join(root, "wt-opt-local");
          yield* handoff.apply({
            repoRoot: box,
            worktreePath: wtLocal,
            handoffId: "opt-none",
            bundlePath: packed.bundlePath,
            branch: null,
            tip: packed.tip,
            snapshot: packed.snapshot,
            submodules: "recursive",
          });
          assert.isTrue(yield* fileSystem.exists(path.join(wtLocal, "vendor", "opt", ".git")));
          assert.isFalse(yield* fileSystem.exists(path.join(wtLocal, "outer", ".git")));
          yield* sh(box, ["config", "--local", "--unset", "include.path"]);
          yield* sh(box, ["config", "--local", "--unset", "submodule.vendor/opt.update"]);

          // 3. Uncommitted gitlink change to an `update = none` submodule is refused, not dropped.
          yield* sh(optional.seed, ["commit", "--allow-empty", "--quiet", "-m", "Bump opt"]);
          yield* sh(optional.seed, ["push", "--quiet", "origin", "main"]);
          yield* sh(optional.bare, ["--git-dir=.", "update-server-info"]);
          yield* sh(laptop, [
            "-c",
            "submodule.vendor/opt.update=checkout",
            "submodule",
            "update",
            "--init",
            "--quiet",
            "--",
            "vendor/opt",
          ]);
          yield* sh(path.join(laptop, "vendor", "opt"), ["fetch", "--quiet", "origin", "main"]);
          yield* sh(path.join(laptop, "vendor", "opt"), ["checkout", "--quiet", "origin/main"]);
          const packedDirtyPin = yield* handoff.pack({
            cwd: laptop,
            handoffId: "opt-none-dirty",
            outDir,
          });
          const refused = yield* Effect.flip(
            handoff.apply({
              repoRoot: box,
              worktreePath: path.join(root, "wt-opt-dirty"),
              handoffId: "opt-none-dirty",
              bundlePath: packedDirtyPin.bundlePath,
              branch: null,
              tip: packedDirtyPin.tip,
              snapshot: packedDirtyPin.snapshot,
              submodules: "recursive",
            }),
          );
          assert.match(refused.message, /update = none/);
          assert.isFalse(yield* fileSystem.exists(path.join(root, "wt-opt-dirty")));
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
    "refuses untracked embedded repositories, unmerged gitlinks from subdirectories, and file:// submodules",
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
          const refusedEmbedded = yield* Effect.flip(
            handoff.pack({ cwd: laptop, handoffId: "embedded", outDir }),
          );
          assert.match(refusedEmbedded.message, /embedded git repository without a \.gitmodules/);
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
        // Packing leaves the laptop's own staging and refs as they were.
        assert.equal(yield* sh(laptop, ["diff", "--cached", "--name-only"]), stagedBefore);
        assert.equal(yield* sh(laptop, ["for-each-ref", "refs/t3code"]), "");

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
        yield* sh(laptop, ["add", "--chmod=+x", "app.ts"]);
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
        assert.match(yield* sh(worktree, ["ls-tree", packed.snapshot, "app.ts"]), /^100755 /);
      }),
    ),
  );

  it.effect("moves force-added files but leaves newly untracked ignored files behind", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        yield* sh(laptop, ["checkout", "--quiet", "-b", "fix/force-added"]);
        yield* fileSystem.writeFileString(path.join(laptop, "script.sh"), "#!/bin/sh\n");
        yield* sh(laptop, ["add", "--chmod=+x", "script.sh"]);
        yield* sh(laptop, ["commit", "--quiet", "-m", "add script"]);
        yield* fileSystem.writeFileString(
          path.join(laptop, ".gitignore"),
          "fixture.txt\nold.ts\n*.link\n",
        );
        const supportsSymlinks = HostProcess.Platform.defaultValue() !== "win32";
        if (supportsSymlinks) {
          yield* fileSystem.symlink(".", path.join(laptop, "directory.link"));
          yield* fileSystem.symlink("missing", path.join(laptop, "broken.link"));
          const parent = path.join(laptop, "parent");
          yield* fileSystem.makeDirectory(parent);
          yield* fileSystem.symlink("missing", path.join(parent, "nested.link"));
          yield* sh(laptop, ["add", "-f", "directory.link", "broken.link", "parent/nested.link"]);
          yield* fileSystem.rename(parent, path.join(laptop, "moved"));
          yield* fileSystem.symlink("moved", parent);
          yield* sh(laptop, ["add", "-f", "moved/nested.link"]);
        }
        yield* sh(laptop, ["rm", "--cached", "old.ts", "script.sh"]);
        yield* fileSystem.writeFileString(path.join(laptop, "old.ts"), "local build output\n");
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

        if (supportsSymlinks) {
          assert.equal(yield* fileSystem.readLink(path.join(worktree, "directory.link")), ".");
          assert.equal(yield* fileSystem.readLink(path.join(worktree, "broken.link")), "missing");
          assert.equal(yield* fileSystem.readLink(path.join(worktree, "parent")), "moved");
          assert.equal(
            yield* fileSystem.readLink(path.join(worktree, "moved", "nested.link")),
            "missing",
          );
          assert.equal(yield* sh(worktree, ["show", ":parent/nested.link"]), "missing");
        }
        assert.isFalse(yield* fileSystem.exists(path.join(worktree, "old.ts")));
        assert.include(yield* status(worktree), "D  old.ts");
        // The tests run with core.filemode=false, where only HEAD's entry knows the bit.
        assert.include(yield* status(worktree), "D  script.sh");
        assert.match(yield* sh(worktree, ["ls-tree", packed.snapshot, "script.sh"]), /^100755 /);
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

  it.effect("refuses a branch that moved on here, and leaves everything as it was", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        yield* workOnLaptop(laptop);
        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "h2", outDir });

        // The box has its own commit on the same branch.
        yield* sh(box, ["checkout", "--quiet", "-b", "fix/login"]);
        yield* fileSystem.writeFileString(path.join(box, "box.ts"), "export const mine = 1;\n");
        yield* sh(box, ["add", "."]);
        yield* sh(box, ["commit", "--quiet", "-m", "box-only work"]);
        yield* sh(box, ["checkout", "--quiet", "main"]);
        const boxBranch = yield* sh(box, ["rev-parse", "fix/login"]);
        const worktreesBefore = yield* sh(box, ["worktree", "list", "--porcelain"]);

        const refused = yield* handoff
          .apply({
            repoRoot: box,
            worktreePath: path.join(root, "box-worktree"),
            handoffId: "h2",
            bundlePath: packed.bundlePath,
            branch: packed.branch,
            tip: packed.tip,
            snapshot: packed.snapshot,
          })
          .pipe(Effect.flip);
        assert.equal(refused._tag, "HandoffBranchDivergedError");
        assert.equal(yield* sh(box, ["rev-parse", "fix/login"]), boxBranch);
        assert.equal(yield* sh(box, ["worktree", "list", "--porcelain"]), worktreesBefore);
        assert.equal(yield* sh(box, ["for-each-ref", "refs/t3code"]), "");
        assert.isFalse(yield* fileSystem.exists(path.join(root, "box-worktree")));
      }),
    ),
  );

  it.effect("leaves a branch checked out here alone and detaches the moved work", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        // The thread worked on main itself: an unpushed commit, then an edit.
        yield* fileSystem.writeFileString(
          path.join(laptop, "app.ts"),
          "export const version = 2;\n",
        );
        yield* sh(laptop, ["commit", "--quiet", "-am", "unpushed: bump version"]);
        yield* fileSystem.writeFileString(
          path.join(laptop, "app.ts"),
          "export const version = 3;\n",
        );
        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "h-main", outDir });
        assert.equal(packed.branch, "main");

        // The box's own checkout is on main too, with a commit and an edit of its own.
        yield* fileSystem.writeFileString(path.join(box, "box.ts"), "export const mine = 1;\n");
        yield* sh(box, ["add", "."]);
        yield* sh(box, ["commit", "--quiet", "-m", "box-only work"]);
        yield* fileSystem.writeFileString(path.join(box, "old.ts"), "export const gone = false;\n");
        const boxMain = yield* sh(box, ["rev-parse", "main"]);

        const worktree = path.join(root, "box-worktree");
        const applied = yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "h-main",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        assert.isNull(applied.branch);
        assert.equal(yield* sh(worktree, ["rev-parse", "HEAD"]), packed.tip);
        assert.equal(yield* sh(worktree, ["branch", "--show-current"]), "");
        assert.deepEqual(yield* status(worktree), [" M app.ts"]);
        assert.equal(
          yield* fileSystem.readFileString(path.join(worktree, "app.ts")),
          "export const version = 3;\n",
        );
        assert.equal(yield* sh(box, ["rev-parse", "main"]), boxMain);
        assert.deepEqual(yield* status(box), [" M old.ts"]);

        // Its folder is away, as on an unplugged drive, when the next thread on main arrives.
        yield* fileSystem.rename(worktree, `${worktree}-away`);
        const next = yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "h-main",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        assert.equal(next.worktreePath, `${worktree}-h-main`);
        yield* fileSystem.rename(`${worktree}-away`, worktree);
        assert.equal(yield* sh(worktree, ["rev-parse", "HEAD"]), packed.tip);
        assert.deepEqual(yield* status(worktree), [" M app.ts"]);

        yield* applied.undo;
        assert.equal(yield* sh(box, ["rev-parse", "main"]), boxMain);
        assert.deepEqual(yield* status(box), [" M old.ts"]);
        assert.isFalse(yield* fileSystem.exists(worktree));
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

        // Both folders this move may use are taken, so it fails after the branch moved.
        const taken = path.join(root, "taken");
        yield* fileSystem.makeDirectory(taken);
        yield* fileSystem.makeDirectory(`${taken}-h3`);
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

  // `> NUL` in a POSIX shell on Windows creates a real file that Git cannot open.
  it.effect.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
    "leaves files named NUL behind and carries the rest, from a subdirectory too",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const handoff = yield* HandoffGit.HandoffGit;
          const { laptop, outDir } = yield* repos;
          const packages = path.join(laptop, "packages");
          yield* fileSystem.makeDirectory(packages);
          yield* fileSystem.writeFileString(path.join(laptop, "new.ts"), "export {};\n");
          yield* fileSystem.writeFileString(path.join(packages, "lib.ts"), "export {};\n");
          for (const stray of [path.join(laptop, "NUL"), path.join(packages, "nul")]) {
            // Only the extended path reaches a file with a device's name.
            yield* Effect.acquireRelease(
              fileSystem.writeFileString(`\\\\?\\${stray}`, "stray output\n"),
              () => fileSystem.remove(`\\\\?\\${stray}`).pipe(Effect.orDie),
            );
          }

          const packed = yield* handoff.pack({ cwd: packages, handoffId: "stray", outDir });

          assert.equal(
            yield* sh(laptop, ["ls-tree", "-r", "--name-only", packed.snapshot]),
            "app.ts\nnew.ts\nold.ts\npackages/lib.ts",
          );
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

        // Another move aimed at the same path lands beside the checkout there, in a folder of its
        // own. When that is taken too, the apply fails without touching either.
        const again = handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "h6",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        const beside = yield* again;
        assert.equal(applied.worktreePath, worktree);
        assert.equal(beside.worktreePath, `${worktree}-h6`);
        assert.isNull(beside.branch);
        const occupied = yield* again.pipe(Effect.flip);
        assert.equal(occupied._tag, "HandoffGitStepError");
        assert.include(occupied.message, "already sits");
        assert.equal(yield* sh(beside.worktreePath, ["rev-parse", "HEAD"]), packed.tip);
        yield* beside.undo;
        assert.isFalse(yield* fileSystem.exists(beside.worktreePath));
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
      }),
    ),
  );

  it.effect("moves a branch its remote deleted, without fetching every remote", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root, origin } = yield* repos;
        yield* workOnLaptop(laptop);
        // Merged and deleted there; the laptop still has the remote-tracking branch.
        yield* sh(laptop, ["push", "--quiet", "origin", "fix/login"]);
        yield* sh(root, ["--git-dir", origin, "update-ref", "-d", "refs/heads/fix/login"]);
        yield* sh(box, ["remote", "add", "fork", path.join(root, "seed")]);
        // Asked first, and lacks the commit.
        yield* sh(box, ["config", "branch.fix/login.remote", "fork"]);

        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "deleted", outDir });
        const worktree = path.join(root, "box-worktree");
        const applied = yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "deleted",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        assert.equal(applied.branch, "fix/login");
        assert.equal(yield* sh(worktree, ["rev-parse", "HEAD"]), packed.tip);
        assert.equal(yield* sh(box, ["for-each-ref", "refs/remotes/fork"]), "");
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

  it.effect(
    "gives each submodule its own checkout time instead of one budget the earlier ones use up",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const handoff = yield* HandoffGit.HandoffGit;
          const { root, laptop, box, outDir } = yield* repos;
          // Dumb-HTTP git server whose responses for each submodule can be held back once gated.
          let gated = false;
          const requested = { a: yield* Deferred.make<void>(), b: yield* Deferred.make<void>() };
          const released = { a: yield* Deferred.make<void>(), b: yield* Deferred.make<void>() };
          yield* Effect.addFinalizer(() =>
            Effect.all([
              Deferred.succeed(released.a, undefined),
              Deferred.succeed(released.b, undefined),
            ]),
          );
          const server = yield* HttpServer.serve(
            Effect.gen(function* () {
              const request = yield* HttpServerRequest.HttpServerRequest;
              const rel = decodeURIComponent(request.url.split("?")[0] ?? "/").replace(/^\/+/, "");
              const which = rel.startsWith("sub-a.git/")
                ? "a"
                : rel.startsWith("sub-b.git/")
                  ? "b"
                  : null;
              if (gated && which !== null) {
                yield* Deferred.succeed(requested[which], undefined);
                yield* Deferred.await(released[which]);
              }
              const bytes = yield* fileSystem.readFile(path.join(root, rel)).pipe(Effect.option);
              return bytes._tag === "None"
                ? HttpServerResponse.empty({ status: 404 })
                : HttpServerResponse.uint8Array(bytes.value, { status: 200 });
            }),
          ).pipe(Layer.provideMerge(NodeHttpServer.layerTest), Layer.fresh, Layer.build);
          const address = Context.get(server, HttpServer.HttpServer).address;
          if (address._tag === "UnixPathAddress")
            return yield* Effect.die("expected a TCP address");
          const baseUrl = `http://127.0.0.1:${address.port}`;
          const subA = yield* makeHttpSubmodule(root, baseUrl, "sub-a", { "a.ts": "export {};\n" });
          const subB = yield* makeHttpSubmodule(root, baseUrl, "sub-b", { "b.ts": "export {};\n" });
          yield* sh(laptop, ["checkout", "--quiet", "-b", "two-subs"]);
          yield* sh(laptop, ["submodule", "add", "--quiet", subA.url, "a"]);
          yield* sh(laptop, ["submodule", "add", "--quiet", subB.url, "b"]);
          yield* sh(laptop, ["commit", "--quiet", "-m", "Add two submodules"]);
          const packed = yield* handoff.pack({ cwd: laptop, handoffId: "two-subs", outDir });

          gated = true;
          const worktree = path.join(root, "wt-two-subs");
          const applying = yield* Effect.forkScoped(
            handoff
              .apply({
                repoRoot: box,
                worktreePath: worktree,
                handoffId: "two-subs",
                bundlePath: packed.bundlePath,
                branch: packed.branch,
                tip: packed.tip,
                snapshot: packed.snapshot,
              })
              .pipe(Effect.result),
          );
          // A large first submodule takes 100 s, a small second one 30 s: each fits in two
          // minutes on its own, so neither should be reported as having taken too long.
          yield* Deferred.await(requested.a);
          yield* TestClock.adjust("100 seconds");
          yield* Deferred.succeed(released.a, undefined);
          yield* Deferred.await(requested.b);
          yield* TestClock.adjust("30 seconds");
          yield* Deferred.succeed(released.b, undefined);
          const moved = yield* Fiber.join(applying);
          assert.equal(
            moved._tag,
            "Success",
            moved._tag === "Failure" ? moved.failure.message : "",
          );
          assert.isTrue(yield* fileSystem.exists(path.join(worktree, "a", "a.ts")));
          assert.isTrue(yield* fileSystem.exists(path.join(worktree, "b", "b.ts")));
        }),
      ),

  it.effect("moves a repository with a submodule when the server has GIT_CONFIG", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { root, laptop, box, outDir } = yield* repos;
        const baseUrl = yield* serveGitRoot(root);
        const sub = yield* makeHttpSubmodule(root, baseUrl, "gitconfig-sub", {
          "sub.ts": "export const sub = 1;\n",
        });

        yield* sh(laptop, ["submodule", "add", "--quiet", sub.url, "vendor/sub"]);
        yield* sh(laptop, ["commit", "--quiet", "-m", "Add submodule"]);
        const subSha = yield* sh(path.join(laptop, "vendor/sub"), ["rev-parse", "HEAD"]);

        // git config --blob refuses to run alongside GIT_CONFIG ("only one config file at a
        // time"), so the move must clear it for the .gitmodules read.
        const emptyConfig = path.join(root, "empty.gitconfig");
        yield* fileSystem.writeFileString(emptyConfig, "");
        const previous = process.env.GIT_CONFIG;
        process.env.GIT_CONFIG = emptyConfig;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (previous === undefined) delete process.env.GIT_CONFIG;
            else process.env.GIT_CONFIG = previous;
          }),
        );

        const packed = yield* handoff.pack({
          cwd: laptop,
          handoffId: "gitconfig-sub",
          outDir,
        });
        const worktree = path.join(root, "wt-gitconfig-sub");
        yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "gitconfig-sub",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        assert.equal(
          yield* sh(path.join(worktree, "vendor/sub"), ["rev-parse", "HEAD"]),
          subSha,
        );
        assert.equal(
          yield* fileSystem.readFileString(path.join(worktree, "vendor/sub", "sub.ts")),
          "export const sub = 1;\n",
        );
      }),
    ),
  );

  it.effect("builds on the branch's own remote when the server has GIT_CONFIG", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { root, laptop, box, outDir, origin } = yield* repos;
        const fork = path.join(root, "fork.git");
        yield* sh(root, ["clone", "--quiet", "--bare", origin, fork]);
        yield* sh(laptop, ["remote", "add", "fork", fork]);
        yield* sh(laptop, ["checkout", "--quiet", "-b", "feat"]);
        yield* fileSystem.writeFileString(path.join(laptop, "forked.ts"), "export const f = 1;\n");
        yield* sh(laptop, ["add", "."]);
        yield* sh(laptop, ["commit", "--quiet", "-m", "on the fork"]);
        yield* sh(laptop, ["push", "--quiet", "-u", "fork", "feat"]);

        // git config --get reads only GIT_CONFIG when it is set, so the branch's configured
        // remote is invisible unless the reader clears it. The move must build on fork, not
        // fall back to origin.
        const emptyConfig = path.join(root, "empty.gitconfig");
        yield* fileSystem.writeFileString(emptyConfig, "");
        const previous = process.env.GIT_CONFIG;
        process.env.GIT_CONFIG = emptyConfig;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (previous === undefined) delete process.env.GIT_CONFIG;
            else process.env.GIT_CONFIG = previous;
          }),
        );

        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "fork", outDir });
        assert.equal(packed.baseRemoteUrl, fork);
      }),
    ),
  );
});
