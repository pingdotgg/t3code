import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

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

  it.effect("refuses a bundle from an older peer that contains a submodule", () =>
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

  it.effect("refuses a branch name git would read as an option, and moves no branch", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        yield* workOnLaptop(laptop);
        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "h8", outDir });

        // A branch of the box's own, not checked out, that the sender never names.
        yield* sh(box, ["checkout", "--quiet", "-b", "release"]);
        yield* fileSystem.writeFileString(path.join(box, "box.ts"), "export const mine = 1;\n");
        yield* sh(box, ["add", "."]);
        yield* sh(box, ["commit", "--quiet", "-m", "box-only work"]);
        yield* sh(box, ["checkout", "--quiet", "main"]);
        const release = yield* sh(box, ["rev-parse", "release"]);
        const worktreesBefore = yield* sh(box, ["worktree", "list", "--porcelain"]);

        // `git worktree add <path> -Brelease` would reset `release` to HEAD.
        const refused = yield* handoff
          .apply({
            repoRoot: box,
            worktreePath: path.join(root, "box-worktree"),
            handoffId: "h8",
            bundlePath: packed.bundlePath,
            branch: "-Brelease",
            tip: packed.tip,
            snapshot: packed.snapshot,
          })
          .pipe(Effect.flip);
        assert.equal(refused._tag, "HandoffGitStepError");
        assert.equal(refused._tag === "HandoffGitStepError" && refused.step, "check-ref-format");
        assert.equal(yield* sh(box, ["rev-parse", "release"]), release);
        assert.equal(yield* sh(box, ["worktree", "list", "--porcelain"]), worktreesBefore);
        assert.equal(yield* sh(box, ["for-each-ref", "refs/heads/-Brelease", "refs/t3code"]), "");
        assert.isFalse(yield* fileSystem.exists(path.join(root, "box-worktree")));
      }),
    ),
  );

  it.effect("refuses a branch shorthand git would expand, and moves no branch", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        yield* workOnLaptop(laptop);
        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "h9", outDir });

        // `@{-1}` names the box's previous checkout, `release`, only as a shorthand.
        yield* sh(box, ["checkout", "--quiet", "-b", "release"]);
        yield* sh(box, ["checkout", "--quiet", "main"]);
        const release = yield* sh(box, ["rev-parse", "release"]);

        const refused = yield* handoff
          .apply({
            repoRoot: box,
            worktreePath: path.join(root, "box-worktree"),
            handoffId: "h9",
            bundlePath: packed.bundlePath,
            branch: "@{-1}",
            tip: packed.tip,
            snapshot: packed.snapshot,
          })
          .pipe(Effect.flip);
        assert.equal(refused._tag === "HandoffGitStepError" && refused.step, "check-ref-format");
        assert.equal(yield* sh(box, ["rev-parse", "release"]), release);
        assert.equal(yield* sh(box, ["for-each-ref", "refs/t3code"]), "");
        assert.isFalse(yield* fileSystem.exists(path.join(root, "box-worktree")));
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
});
