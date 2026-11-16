import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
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
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t2-handoff-git-" });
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

it.layer(layer)("handing a thread's git work to another checkout", (it) => {
  it.effect("refuses to move a checkout containing Git submodules", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const handoff = yield* HandoffGit.HandoffGit;
        const { origin, laptop, outDir } = yield* repos;
        yield* sh(laptop, [
          "-c",
          "protocol.file.allow=always",
          "submodule",
          "add",
          origin,
          "module",
        ]);
        const added = yield* Effect.flip(
          handoff.pack({ cwd: laptop, handoffId: "added-module", outDir }),
        );
        assert.match(added.message, /repositories with Git submodules/);

        yield* sh(laptop, ["commit", "--quiet", "-m", "Add submodule"]);
        yield* sh(laptop, ["submodule", "deinit", "--", "module"]);
        const inactive = yield* Effect.flip(
          handoff.pack({ cwd: laptop, handoffId: "inactive-module", outDir }),
        );
        assert.match(inactive.message, /repositories with Git submodules/);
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
        const { root, origin, laptop, box, outDir } = yield* repos;
        yield* sh(laptop, [
          "-c",
          "protocol.file.allow=always",
          "submodule",
          "add",
          origin,
          "module",
        ]);
        yield* sh(laptop, ["commit", "--quiet", "-m", "Add submodule"]);
        const tip = yield* sh(laptop, ["rev-parse", "HEAD"]);
        yield* sh(laptop, ["commit", "--quiet", "--allow-empty", "-m", "Snapshot"]);
        const snapshot = yield* sh(laptop, ["rev-parse", "HEAD"]);
        const ref = "refs/t3code/handoff/legacy-module/snapshot";
        yield* sh(laptop, ["update-ref", ref, snapshot]);
        const bundlePath = path.join(outDir, "legacy.bundle");
        yield* sh(laptop, ["bundle", "create", bundlePath, ref, "--not", "--remotes=origin"]);

        const worktreePath = path.join(root, "legacy-checkout");
        const refused = yield* Effect.flip(
          handoff.apply({
            repoRoot: box,
            worktreePath,
            handoffId: "legacy-module",
            bundlePath,
            branch: null,
            tip,
            snapshot,
          }),
        );
        assert.match(refused.message, /repositories with Git submodules/);
        assert.isFalse(yield* fileSystem.exists(worktreePath));
      }),
    ),
  );

  it.effect("refuses an LFS pointer added to the workspace", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, outDir } = yield* repos;
        yield* fileSystem.writeFileString(
          path.join(laptop, "asset.bin"),
          `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 123\n`,
        );
        const refused = yield* Effect.flip(
          handoff.pack({ cwd: laptop, handoffId: "lfs-pointer", outDir }),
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
            `[hook "t2template"]\n\tevent = reference-transaction\n\tcommand = touch "${hookMarker}"\n`,
          );
          yield* fileSystem.writeFileString(
            scopedHookConfig,
            `[hook "t2scoped"]\n\tevent = post-checkout\n\tcommand = touch "${hookMarker}"\n`,
          );
          yield* sh(relBox, ["config", "hook.t2test.event", "post-checkout"]);
          yield* sh(relBox, ["config", "hook.t2test.command", `touch "${hookMarker}"`]);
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
          assert.notInclude(subConfig, "t2template");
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
          "?? new.ts",
        ]);
        // Ignored files stay where they were.
        assert.isFalse(yield* fileSystem.exists(path.join(worktree, ".env")));
        assert.equal(yield* sh(box, ["for-each-ref", "refs/t3code"]), "");
      }),
    ),
  );

  it.effect("preserves a branch ending in a nonbreaking space, even when already checked out", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        const branch = "topic\u00a0";
        yield* sh(laptop, ["checkout", "--quiet", "-b", branch]);

        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "unicode-branch", outDir });
        const worktree = path.join(root, "box-worktree");
        const input = {
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "unicode-branch",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        };
        const applied = yield* handoff.apply(input);

        const checkedOut = yield* sh(worktree, [
          "for-each-ref",
          "--format=%(HEAD) %(refname) end",
          "refs/heads",
        ]);
        assert.equal(
          checkedOut.split("\n").find((line) => line.startsWith("* ")),
          `* refs/heads/${branch} end`,
        );

        // The destination's only worktree now takes the exact branch at the incoming tip.
        yield* applied.undo;
        yield* sh(box, ["checkout", "--quiet", "-b", branch, packed.tip]);
        yield* handoff.apply(input);
        assert.equal(yield* sh(worktree, ["rev-parse", "--abbrev-ref", "HEAD"]), "HEAD");
        assert.equal(yield* sh(worktree, ["rev-parse", "HEAD"]), packed.tip);
      }),
    ),
  );

  it.effect("keeps the branch name when a tag has the same name", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        const branch = "topic";
        yield* sh(laptop, ["checkout", "--quiet", "-b", branch]);
        yield* sh(laptop, ["update-ref", `refs/tags/${branch}`, "HEAD"]);

        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "tagged-branch", outDir });
        const worktree = path.join(root, "box-worktree");
        yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "tagged-branch",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });

        assert.equal(yield* sh(worktree, ["symbolic-ref", "HEAD"]), `refs/heads/${branch}`);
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
          "?? new.ts",
          "?? packages/",
        ]);
      }),
    ),
  );

  it.effect("runs no repository hooks, and its undo keeps a branch someone moved since", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir } = yield* repos;
        yield* workOnLaptop(laptop);
        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "h7", outDir });
        // A checkout hook would run with this machine's rights on content another one sent.
        const hooks = yield* sh(box, [
          "rev-parse",
          "--path-format=absolute",
          "--git-path",
          "hooks",
        ]);
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const ran = path.join(path.dirname(box), "hook-ran");
        const hook = path.join(hooks, "post-checkout");
        yield* fileSystem.makeDirectory(hooks, { recursive: true });
        yield* fileSystem.writeFileString(hook, `#!/bin/sh\ntouch "${ran}"\nexit 1\n`);
        yield* fileSystem.chmod(hook, 0o755);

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
        yield* sh(box, ["update-ref", "refs/heads/fix/login", moved]);
        yield* applied.undo;
        assert.equal(yield* sh(box, ["rev-parse", "fix/login"]), moved);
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
