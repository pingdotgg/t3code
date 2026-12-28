import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ProcessRunner from "../processRunner.ts";
import { makeIsWorktreeContainer, makeRelinkMovedWorktrees } from "./worktreeContainer.ts";

const git = Effect.fn("worktreeContainerTest.git")(function* (
  cwd: string,
  ...args: ReadonlyArray<string>
) {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  return yield* processRunner.run({
    command: "git",
    args: ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args],
  });
});

it.layer(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)))(
  "isWorktreeContainer",
  (it) => {
    it.effect("is true only for a folder of worktrees around metadata that is no checkout", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const isWorktreeContainer = yield* makeIsWorktreeContainer;
        const fixture = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-container-test-" });

        const source = path.join(fixture, "source");
        yield* fileSystem.makeDirectory(source);
        yield* git(source, "init", "-b", "develop");
        yield* fileSystem.writeFileString(path.join(source, "README.md"), "readme\n");
        yield* git(source, "add", "README.md");
        yield* git(source, "commit", "-m", "init");

        const makeContainer = Effect.fn(function* (
          name: string,
          coreBare: boolean,
          metadata = ".bare",
        ) {
          const root = path.join(fixture, name);
          yield* fileSystem.makeDirectory(root);
          yield* git(fixture, "clone", "--bare", source, path.join(root, metadata));
          yield* fileSystem.writeFileString(path.join(root, ".git"), `gitdir: ./${metadata}\n`);
          yield* git(root, "worktree", "add", "develop", "develop");
          yield* git(root, "config", "core.bare", String(coreBare));
          return root;
        });
        const makeSeparateGitDirCheckout = Effect.fn(function* (name: string) {
          const root = path.join(fixture, name);
          yield* fileSystem.makeDirectory(root);
          yield* git(root, "init", "-b", "develop", "--separate-git-dir", ".metadata", ".");
          return root;
        });

        const container = yield* makeContainer("container", false, ".bare\u00a0");
        assert.isTrue(
          yield* isWorktreeContainer(container),
          "container with whitespace in metadata path",
        );
        assert.isFalse(yield* isWorktreeContainer(path.join(container, "develop")), "its worktree");

        const linked = path.join(fixture, "link");
        yield* fileSystem.symlink(container, linked);
        assert.isTrue(yield* isWorktreeContainer(linked), "container through a symlink");

        // The issue's steps leave core.bare set; Initialize Git would clear it later.
        const bare = yield* makeContainer("bare", true);
        assert.isTrue(yield* isWorktreeContainer(bare), "core.bare container");

        // Git allows an orphan worktree before the first commit: no index, yet a valid checkout.
        const fresh = yield* makeSeparateGitDirCheckout("fresh");
        yield* git(fresh, "worktree", "add", "--orphan", "-b", "feature", "../fresh-feature");
        assert.isFalse(yield* isWorktreeContainer(fresh), "fresh checkout with an orphan worktree");

        const checkout = yield* makeSeparateGitDirCheckout("checkout");
        yield* fileSystem.writeFileString(path.join(checkout, "README.md"), "readme\n");
        yield* git(checkout, "add", "README.md");
        yield* git(checkout, "commit", "-m", "init");
        yield* git(checkout, "worktree", "add", "worktrees/feature", "-b", "feature");
        assert.isFalse(yield* isWorktreeContainer(checkout), "checkout with a nested worktree");

        const outside = path.join(fixture, "outside");
        yield* git(
          fixture,
          "clone",
          "--no-checkout",
          "--separate-git-dir",
          path.join(outside, ".metadata"),
          source,
          outside,
        );
        yield* git(outside, "worktree", "add", "../outside-feature", "-b", "feature");
        assert.isFalse(yield* isWorktreeContainer(outside), "worktrees outside the folder");
      }),
    );
  },
);

it.layer(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)))(
  "relinkMovedWorktrees",
  (it) => {
    it.effect("uses repository identity instead of tied modification times", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const processRunner = yield* ProcessRunner.ProcessRunner;
        const relinkMovedWorktrees = yield* makeRelinkMovedWorktrees;
        const fixture = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-relink-test-" });
        const at = (...names: ReadonlyArray<string>) => path.join(fixture, ...names);
        const git = (cwd: string, ...args: ReadonlyArray<string>) =>
          processRunner.run({
            command: "git",
            args: ["-C", at(cwd), "-c", "user.email=t@t", "-c", "user.name=t", ...args],
          });

        for (const repository of ["other", "gone"]) {
          yield* git(".", "init", "-q", "-b", "main", repository);
          yield* git(repository, "commit", "-q", "--allow-empty", "-m", repository);
        }
        yield* git("other", "worktree", "add", "-q", "-b", "reused", at("reused"));
        yield* fileSystem.remove(at("reused"), { recursive: true });
        yield* git("gone", "worktree", "add", "-q", "-b", "reused", at("reused"));

        const link = at("reused", ".git");
        const original = yield* fileSystem.readFileString(link);
        const staleIndex = at("other", ".git", "worktrees", "reused", "index");
        yield* fileSystem.utimes(staleIndex, 1_000, 1_000);
        yield* fileSystem.utimes(link, 0, 0);

        yield* fileSystem.remove(at("gone"), { recursive: true });
        yield* relinkMovedWorktrees(
          at("gone"),
          at("other"),
          [{ worktreePath: at("reused") }],
          false,
        );

        assert.equal(yield* fileSystem.readFileString(link), original);

        // Equal timestamps do not establish ownership when identity is unavailable either.
        yield* fileSystem.utimes(staleIndex, 0, 0);
        yield* fileSystem.utimes(link, 0, 0);
        yield* relinkMovedWorktrees(at("gone"), at("other"), [{ worktreePath: at("reused") }]);

        assert.equal(yield* fileSystem.readFileString(link), original);
      }),
    );

    it.effect("publishes the link and its timestamp together", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const processRunner = yield* ProcessRunner.ProcessRunner;
        const relinkMovedWorktrees = yield* makeRelinkMovedWorktrees;
        const fixture = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-relink-test-" });
        const at = (...names: ReadonlyArray<string>) => path.join(fixture, ...names);
        const git = (cwd: string, ...args: ReadonlyArray<string>) =>
          processRunner.run({
            command: "git",
            args: ["-C", at(cwd), "-c", "user.email=t@t", "-c", "user.name=t", ...args],
          });

        yield* git(".", "init", "-q", "-b", "main", "app");
        yield* git("app", "commit", "-q", "--allow-empty", "-m", "app");
        yield* git("app", "worktree", "add", "-q", "-b", "feature", at("feature"));
        const oldTarget = at("app", ".git", "worktrees", "feature");
        yield* fileSystem.writeFileString(
          at("feature", ".git"),
          `gitdir: ${path.relative(at("feature"), oldTarget)}\n`,
        );
        yield* fileSystem.rename(at("app"), at("app-moved"));

        const targetIndex = at("app-moved", ".git", "worktrees", "feature", "index");
        const target = path.dirname(targetIndex);
        yield* fileSystem.writeFileString(
          path.join(target, "gitdir"),
          path.relative(target, at("feature", ".git")),
        );
        // A remote-less move can use a strictly newer metadata index as its freshness evidence.
        yield* fileSystem.utimes(targetIndex, 1_000, 1_000);
        yield* fileSystem.utimes(at("feature", ".git"), 0, 0);
        const indexedAt = Option.getOrThrow((yield* fileSystem.stat(targetIndex)).mtime);
        yield* relinkMovedWorktrees(at("app"), at("app-moved"), [{ worktreePath: at("feature") }]);

        assert.equal(
          yield* fileSystem.readFileString(at("feature", ".git")),
          `gitdir: ${at("app-moved", ".git", "worktrees", "feature").split(path.sep).join("/")}\n`,
        );
        assert.isBelow(
          Option.getOrThrow((yield* fileSystem.stat(at("feature", ".git"))).mtime).getTime(),
          indexedAt.getTime(),
        );
      }),
    );
  },
);
