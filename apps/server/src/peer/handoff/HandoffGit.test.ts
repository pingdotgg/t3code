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
          "?? new.ts",
        ]);
        // Ignored files stay where they were.
        assert.isFalse(yield* fileSystem.exists(path.join(worktree, ".env")));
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
        assert.match(refused.message, /repositories with Git submodules/);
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
});
