import * as NodeOS from "node:os";

import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ProcessRunner from "../processRunner.ts";
import { unsetInheritedRepositoryEnv } from "../vcs/VcsProcess.ts";
import { DEFAULT_HEAVY_MEDIA_GITIGNORE, makeEnsureQuietGitRepository } from "./quietProjectGit.ts";

const testLayer = ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer));

const git = (cwd: string, args: ReadonlyArray<string>, extraEnv?: Record<string, string>) =>
  Effect.gen(function* () {
    const processRunner = yield* ProcessRunner.ProcessRunner;
    const platform = yield* HostProcess.Platform;
    const env = {
      ...unsetInheritedRepositoryEnv(process.env, platform),
      ...extraEnv,
    };
    return yield* processRunner.run({
      command: "git",
      args: ["-C", cwd, ...args],
      env,
      timeout: 10_000,
    });
  });

it.layer(testLayer)("quietProjectGit", (it) => {
  it.effect(
    "initializes a plain folder quietly with heavy-media .gitignore and working worktrees",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const ensureQuietGit = yield* makeEnsureQuietGitRepository;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "quiet-git-plain-" });

        yield* fs.writeFileString(path.join(dir, "notes.md"), "# Episode 1\n");
        yield* fs.writeFileString(path.join(dir, "script.ts"), "export const x = 1;\n");
        yield* fs.writeFileString(path.join(dir, "module.mts"), "export const y = 2;\n");
        yield* fs.makeDirectory(path.join(dir, "node_modules", "pkg"), { recursive: true });
        yield* fs.writeFileString(
          path.join(dir, "node_modules", "pkg", "index.js"),
          "module.exports = 1;\n",
        );
        yield* fs.writeFileString(path.join(dir, "raw-footage.mp4"), "fake-video-bytes");
        yield* fs.writeFileString(path.join(dir, "voiceover.wav"), "fake-audio-bytes");

        const result = yield* ensureQuietGit(dir);
        assert.deepStrictEqual(result, {
          status: "initialized",
          createdGitignore: true,
          initialCommitCreated: true,
        });

        const gitignore = yield* fs.readFileString(path.join(dir, ".gitignore"));
        assert.equal(gitignore, DEFAULT_HEAVY_MEDIA_GITIGNORE);

        const tracked = yield* git(dir, ["ls-files"]);
        assert.equal(tracked.code, 0);
        const trackedFiles = tracked.stdout.trim().split("\n").filter(Boolean).toSorted();
        assert.deepStrictEqual(trackedFiles, [".gitignore", "module.mts", "notes.md", "script.ts"]);

        const status = yield* git(dir, ["status", "--porcelain"]);
        assert.equal(status.stdout.trim(), "");

        const worktreeDir = path.join(
          yield* fs.makeTempDirectoryScoped({ prefix: "quiet-git-wt-" }),
          "branch-a",
        );
        const wt = yield* git(dir, ["worktree", "add", "--quiet", "-b", "task-1", worktreeDir]);
        assert.equal(wt.code, 0);
        assert.isTrue(yield* fs.exists(path.join(worktreeDir, "notes.md")));
        assert.isFalse(yield* fs.exists(path.join(worktreeDir, "raw-footage.mp4")));
      }),
  );

  it.effect("leaves existing git repositories and nested subfolders untouched", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const ensureQuietGit = yield* makeEnsureQuietGitRepository;
      const repoDir = yield* fs.makeTempDirectoryScoped({ prefix: "quiet-git-existing-" });
      const nestedDir = path.join(repoDir, "packages", "video");
      yield* fs.makeDirectory(nestedDir, { recursive: true });

      const init = yield* git(repoDir, ["init", "--quiet"]);
      assert.equal(init.code, 0);
      yield* fs.writeFileString(path.join(repoDir, ".gitignore"), "custom-only/\n");

      const rootResult = yield* ensureQuietGit(repoDir);
      assert.deepStrictEqual(rootResult, { status: "existing-repo" });
      assert.equal(yield* fs.readFileString(path.join(repoDir, ".gitignore")), "custom-only/\n");

      const nestedResult = yield* ensureQuietGit(nestedDir);
      assert.deepStrictEqual(nestedResult, { status: "existing-repo" });
      assert.isFalse(yield* fs.exists(path.join(nestedDir, ".git")));
      assert.isFalse(yield* fs.exists(path.join(nestedDir, ".gitignore")));
    }),
  );

  it.effect(
    "prepends heavy-media defaults before existing .gitignore rules so user negations still win",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const ensureQuietGit = yield* makeEnsureQuietGitRepository;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "quiet-git-keep-ignore-" });
        yield* fs.writeFileString(
          path.join(dir, ".gitignore"),
          "my-custom-output/\n!keep-clip.mp4\n",
        );
        yield* fs.writeFileString(path.join(dir, "clip.mp4"), "video-bytes");
        yield* fs.writeFileString(path.join(dir, "keep-clip.mp4"), "kept-video-bytes");
        yield* fs.writeFileString(path.join(dir, "keep.txt"), "hello\n");

        const result = yield* ensureQuietGit(dir);
        assert.deepStrictEqual(result, {
          status: "initialized",
          createdGitignore: false,
          initialCommitCreated: true,
        });
        const mergedIgnore = yield* fs.readFileString(path.join(dir, ".gitignore"));
        assert.isTrue(mergedIgnore.endsWith("my-custom-output/\n!keep-clip.mp4\n"));
        assert.include(mergedIgnore, "*.mp4");

        const tracked = yield* git(dir, ["ls-files"]);
        const trackedFiles = tracked.stdout.trim().split("\n").filter(Boolean).toSorted();
        assert.deepStrictEqual(trackedFiles, [".gitignore", "keep-clip.mp4", "keep.txt"]);
      }),
  );

  it.effect("treats bare repositories as existing repos", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const ensureQuietGit = yield* makeEnsureQuietGitRepository;
      const bareDir = yield* fs.makeTempDirectoryScoped({ prefix: "quiet-git-bare-" });
      const init = yield* git(bareDir, ["init", "--bare", "--quiet"]);
      assert.equal(init.code, 0);

      const result = yield* ensureQuietGit(bareDir);
      assert.deepStrictEqual(result, { status: "existing-repo" });
    }),
  );

  it.effect("refuses unsafe root folders such as the system temp root", () =>
    Effect.gen(function* () {
      const ensureQuietGit = yield* makeEnsureQuietGitRepository;
      const result = yield* ensureQuietGit(NodeOS.tmpdir());
      assert.deepStrictEqual(result, { status: "skipped", reason: "unsafe-root" });
    }),
  );

  it.effect("skips multi-repo container folders including depth-2 nested git repos", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const ensureQuietGit = yield* makeEnsureQuietGitRepository;
      const container = yield* fs.makeTempDirectoryScoped({ prefix: "quiet-git-container-" });
      const nestedRepo = path.join(container, "packages", "service-a");
      yield* fs.makeDirectory(nestedRepo, { recursive: true });
      const init = yield* git(nestedRepo, ["init", "--quiet"]);
      assert.equal(init.code, 0);

      const result = yield* ensureQuietGit(container);
      assert.deepStrictEqual(result, { status: "skipped", reason: "contains-nested-repo" });
      assert.isFalse(yield* fs.exists(path.join(container, ".git")));
      assert.isFalse(yield* fs.exists(path.join(container, ".gitignore")));
    }),
  );
});
