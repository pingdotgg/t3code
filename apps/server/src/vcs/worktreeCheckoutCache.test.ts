// oxlint-disable effecttsgo/node-builtin-import -- Fixtures drive git and cp directly and read raw stat data.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as CheckoutCloner from "./CheckoutCloner.ts";
import { makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import { cloneRefsCheckout } from "./windowsCheckoutCloner.ts";
import { makeWorktreeCheckoutCache, type PreparedCheckout } from "./worktreeCheckoutCache.ts";

// Tests close their own scope first, so background cache builds finish before the temp folder goes.
const layerTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-worktree-checkout-cache-test-",
}).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
  // A Windows rename retry during scope cleanup cannot wait for the test to advance its clock.
  Layer.provideMerge(Layer.succeed(Clock.Clock, Clock.Clock.defaultValue())),
);

const windows = HostProcess.Platform.defaultValue() === "win32";

// Exercise the Windows copy path even on NTFS CI, where CopyFile preserves times but can't share blocks.
const testCloner = Effect.gen(function* () {
  const native = yield* CheckoutCloner.CheckoutCloner.pipe(Effect.provide(CheckoutCloner.layer));
  if (native && (yield* native.supported)) return native.clone;
  if (windows) {
    return (source: string, destination: string) =>
      Effect.tryPromise({
        try: () => cloneRefsCheckout(source, destination),
        catch: (cause) => new CheckoutCloner.CheckoutCloneError({ source, destination, cause }),
      });
  }
  return (source: string, destination: string) =>
    Effect.try({
      try: () => void NodeChildProcess.execFileSync("cp", ["-a", source, destination]),
      catch: (cause) => new CheckoutCloner.CheckoutCloneError({ source, destination, cause }),
    });
});

const gitEnvironment = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_LFS_/iu.test(key))),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

const sh = (cwd: string, args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: gitEnvironment,
  }).replace(/\r?\n$/u, "");

const setup = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "worktree-checkout-cache-" });
  const repo = NodePath.join(root, "repo");
  NodeFS.mkdirSync(repo);
  sh(repo, ["init", "-q", "-b", "main"]);
  sh(repo, ["config", "user.name", "Test"]);
  sh(repo, ["config", "user.email", "test@test.com"]);
  if (windows) sh(repo, ["config", "core.longpaths", "true"]);
  sh(repo, ["config", "filter.probe.smudge", "cat"]);
  sh(repo, ["config", "filter.probe.clean", "cat"]);
  NodeFS.writeFileSync(
    NodePath.join(repo, ".gitattributes"),
    "*.bat text eol=crlf\n*.gen filter=probe\n",
  );
  NodeFS.writeFileSync(NodePath.join(repo, "README.md"), "# test\n");
  NodeFS.writeFileSync(NodePath.join(repo, "run.bat"), "echo hi\r\n");
  NodeFS.mkdirSync(NodePath.join(repo, "src"));
  NodeFS.writeFileSync(NodePath.join(repo, "src", "tool.sh"), "#!/bin/sh\n", { mode: 0o755 });
  if (windows) {
    sh(repo, ["config", "core.symlinks", "false"]);
    NodeFS.writeFileSync(NodePath.join(repo, "readme-link"), "README.md");
  } else {
    NodeFS.symlinkSync("README.md", NodePath.join(repo, "readme-link"));
  }
  sh(repo, ["add", "."]);
  if (windows) {
    const target = sh(repo, ["rev-parse", ":readme-link"]);
    sh(repo, ["update-index", "--cacheinfo", `120000,${target},readme-link`]);
    sh(repo, ["update-index", "--chmod=+x", "src/tool.sh"]);
  }
  sh(repo, ["commit", "-qm", "initial"]);

  const spawned: Array<ReadonlyArray<string>> = [];
  const firstBuild = yield* Deferred.make<string>();
  const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
  const spawner = ChildProcessSpawner.make((command) => {
    if (ChildProcess.isStandardCommand(command)) {
      const args = command.args.map(String);
      spawned.push(args);
      if (args.includes("read-tree") && args.includes("--reset")) {
        return Deferred.succeed(firstBuild, String(command.options.cwd)).pipe(
          Effect.andThen(delegate.spawn(command)),
        );
      }
    }
    return delegate.spawn(command);
  });
  const cloner = yield* testCloner;
  const cloneHooks = { count: 0, before: Effect.void };
  const clone: typeof cloner = (source, destination) =>
    Effect.suspend(() => {
      cloneHooks.count++;
      return cloneHooks.before.pipe(Effect.andThen(cloner(source, destination)));
    });
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(CheckoutCloner.CheckoutCloner, {
        supported: Effect.succeed(true),
        clone,
      }),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(HostProcess.Environment, gitEnvironment),
    );
  const driver = yield* provide(makeGitVcsDriverCore());
  const { worktreeCheckoutCacheDir } = yield* ServerConfig.ServerConfig;
  const cache = (yield* provide(
    makeWorktreeCheckoutCache({ cacheDir: worktreeCheckoutCacheDir, execute: driver.execute }),
  ))!;
  const create = (
    name: string,
    refName = "main",
    fastCheckout = true,
    preparedCheckout?: PreparedCheckout,
  ) =>
    provide(
      driver.createWorktree(
        { cwd: repo, refName, newRefName: name, path: NodePath.join(root, name) },
        { fastCheckout, preparedCheckout },
      ),
    ).pipe(Effect.map(({ worktree }) => worktree.path));
  // Whether the last creation of `name` checked out with Git rather than cloning.
  const checkedOutWithGit = (name: string) =>
    spawned.some(
      (args) =>
        args.includes("add") &&
        args.includes(NodePath.join(root, name)) &&
        !args.includes("--no-checkout"),
    );
  return {
    root,
    repo,
    driver,
    cache,
    spawned,
    provide,
    firstBuild,
    create,
    prepare: provide(driver.prepareWorktreeCheckout(repo, "main")),
    cloneHooks,
    checkedOutWithGit,
    cacheDir: worktreeCheckoutCacheDir,
    build: (worktreePath: string) => provide(cache.build(worktreePath, 0, "0")),
  };
});

// Every tracked file and its type, mode and contents, so two checkouts can be compared.
const snapshot = (worktreePath: string) =>
  sh(worktreePath, ["ls-files", "-z"])
    .split("\0")
    .filter(Boolean)
    .map((name) => {
      const file = NodePath.join(worktreePath, name);
      const stat = NodeFS.lstatSync(file);
      return [
        name,
        stat.mode,
        stat.isSymbolicLink() ? NodeFS.readlinkSync(file) : NodeFS.readFileSync(file, "utf8"),
      ];
    });

// Git's recorded stat data matches each file, so status will not re-read them.
const indexMatchesFiles = (worktreePath: string) => {
  const debug = sh(worktreePath, ["ls-files", "--debug"]);
  for (const block of debug.split(/\n(?=\S)/)) {
    const name = block.split("\n")[0]!;
    const ino = Number(block.match(/ino: (\d+)/)![1]);
    const size = Number(block.match(/size: (\d+)/)![1]);
    const stat = NodeFS.lstatSync(NodePath.join(worktreePath, name), { bigint: true });
    if (ino !== (windows ? 0 : Number(stat.ino & 0xffff_ffffn)) || size !== Number(stat.size))
      return false;
  }
  return true;
};

describe.skipIf(!windows && !symlinksSupported)("worktree checkout cache", () => {
  it.effect.each(["fast"])(
    "clones a cached checkout that matches what git worktree add writes (%s)",
    (branch) =>
      Effect.gen(function* () {
        const fixture = yield* setup;
        const stock = yield* fixture.create("stock", "main", false);
        yield* fixture.build(stock);

        const fast = yield* fixture.create(branch);
        assert.isFalse(fixture.checkedOutWithGit(branch));
        assert.deepStrictEqual(snapshot(fast), snapshot(stock));
        assert.equal(sh(fast, ["status", "--porcelain"]), "");
        assert.equal(sh(fast, ["rev-parse", "--abbrev-ref", "HEAD"]), branch);
        assert.isTrue(indexMatchesFiles(fast));
        // The clone has its own files: editing one leaves the cache and the other worktree alone.
        NodeFS.writeFileSync(NodePath.join(fast, "README.md"), "changed\n");
        assert.equal(sh(stock, ["status", "--porcelain"]), "");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  // On macOS, Git cannot resolve the early checkout's disabled hook path under /dev/null.
  it.effect.each(windows ? [false, true] : [false])(
    "adopts the early worktree and runs the hook once (warm cache %s)",
    (warm) =>
      Effect.gen(function* () {
        const fixture = yield* setup;
        if (warm) yield* fixture.build(yield* fixture.create("base", "main", false));
        const log = NodePath.join(fixture.repo, ".git", "hook-log");
        NodeFS.writeFileSync(
          NodePath.join(fixture.repo, ".git", "hooks", "post-checkout"),
          '#!/bin/sh\ngit branch --show-current >> "$(git rev-parse --git-common-dir)/hook-log"\n',
          { mode: 0o755 },
        );
        const ready = yield* Deferred.make<void>();
        const options = {
          fastCheckout: true,
          worktreesDirectory: NodePath.join(fixture.root, "trees"),
        };
        const input = { cwd: fixture.repo, refName: "main", path: null };
        const early = yield* fixture
          .provide(
            fixture.driver.createWorktree(
              { ...input, ahead: true },
              {
                ...options,
                progress: { onWorktreeClaimed: () => Deferred.succeed(ready, undefined) },
              },
            ),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(ready);
        assert.isFalse(NodeFS.existsSync(log));
        const prepared = yield* fixture.prepare;
        assert.isNull(yield* prepared);
        const { worktree } = yield* fixture.provide(
          fixture.driver.createWorktree({ ...input, newRefName: "topic" }, options),
        );
        yield* Fiber.join(early);
        if (!warm) assert.equal(yield* Deferred.await(fixture.firstBuild), worktree.path);
        assert.equal(fixture.cloneHooks.count, warm ? 1 : 0);
        assert.equal(NodeFS.readFileSync(log, "utf8").trim(), "topic");
        assert.equal(sh(worktree.path, ["status", "--porcelain", "--branch"]), "## topic");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.skipIf(!windows)("stops a cold cache build before removing its worktree", () =>
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const running = yield* Deferred.make<void>();
      const stopped = yield* Deferred.make<void>();
      const held = ChildProcessSpawner.make((command) => {
        if (
          ChildProcess.isStandardCommand(command) &&
          command.args.map(String).includes("--reset")
        ) {
          return Deferred.succeed(running, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(Deferred.succeed(stopped, undefined)),
          );
        }
        return delegate.spawn(command);
      });
      const fixture = yield* setup.pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, held),
      );
      const path = yield* fixture.create("Cold");
      yield* Deferred.await(running);
      yield* fixture.provide(
        fixture.driver.removeWorktree({
          cwd: fixture.repo,
          path: NodePath.join(fixture.root, "COLD"),
          force: true,
        }),
      );
      assert.isTrue(yield* Deferred.isDone(stopped));
      assert.isFalse(NodeFS.existsSync(path));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live.skipIf(!windows)("retries a busy checkout rename and rolls back a persistent lock", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      let busy = 0;
      let denied = 0;
      const fixture = yield* setup.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          rename: (from, to) =>
            Effect.suspend(() => {
              // A persistent lock also blocks moving .git back into a recreated folder.
              const target = NodePath.basename(to);
              const locked =
                target === "locked" ||
                (target === ".git" && NodePath.basename(NodePath.dirname(to)) === "locked");
              if (locked) denied++;
              if (locked || (target === "retry" && busy++ === 0)) {
                return Effect.fail(
                  PlatformError.systemError({
                    _tag: locked ? "PermissionDenied" : "Busy",
                    module: "FileSystem",
                    method: "rename",
                    pathOrDescriptor: from,
                  }),
                );
              }
              return fs.rename(from, to);
            }),
        }),
      );
      const stock = yield* fixture.create("stock", "main", false);
      yield* fixture.build(stock);
      const retried = yield* fixture.create("retry");
      assert.equal(busy, 2);
      assert.isFalse(fixture.checkedOutWithGit("retry"));
      assert.deepStrictEqual(snapshot(retried), snapshot(stock));
      const fallback = yield* fixture.create("locked");
      assert.equal(denied, 4);
      assert.isTrue(fixture.checkedOutWithGit("locked"));
      assert.deepStrictEqual(snapshot(fallback), snapshot(stock));
      assert.equal(sh(fallback, ["status", "--porcelain", "--branch"]), "## locked");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.skipIf(!windows)(
    "recovers only the empty registration when .git cannot be restored",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const blocked = NodePath.join("blocked", ".git");
        const fixture = yield* setup.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            rename: (from, to) =>
              Effect.gen(function* () {
                // Keep the directory nonempty until rmdir fails, then refuse the .git restore.
                if (to.endsWith(blocked)) {
                  yield* fs.remove(`${to}.busy`);
                  return yield* PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "rename",
                    pathOrDescriptor: from,
                  });
                }
                yield* fs.rename(from, to);
                if (from.endsWith(blocked)) yield* fs.writeFileString(`${from}.busy`, "");
              }),
          }),
        );
        // A background index refresh from the driver can pin this directory during the rename.
        const away = NodePath.join(fixture.root, "away");
        sh(fixture.repo, ["worktree", "add", "-q", "-b", "away", away, "main"]);
        const expected = snapshot(away);
        yield* fixture.build(away);
        yield* fs.rename(away, `${away}-unmounted`);

        const fallback = yield* fixture.create("blocked");
        assert.isTrue(fixture.checkedOutWithGit("blocked"));
        assert.deepStrictEqual(snapshot(fallback), expected);
        assert.equal(sh(fallback, ["status", "--porcelain", "--branch"]), "## blocked");
        assert.include(sh(fixture.repo, ["worktree", "list", "--porcelain"]), "refs/heads/away");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["with", "without"])(
    "moves an older cached checkout to a commit %s added files",
    (additions) =>
      Effect.gen(function* () {
        const fixture = yield* setup;
        yield* fixture.build(yield* fixture.create("base", "main", false));
        NodeFS.writeFileSync(NodePath.join(fixture.repo, "README.md"), "# newer\n");
        if (additions === "with") {
          NodeFS.writeFileSync(NodePath.join(fixture.repo, "added.txt"), "new file\n");
        }
        NodeFS.rmSync(NodePath.join(fixture.repo, "run.bat"));
        sh(fixture.repo, ["add", "-A"]);
        sh(fixture.repo, ["commit", "-qm", "newer"]);

        const fast = yield* fixture.create("fast");
        assert.isFalse(fixture.checkedOutWithGit("fast"));
        const stock = yield* fixture.create("stock", "main", false);
        assert.deepStrictEqual(snapshot(fast), snapshot(stock));
        assert.equal(sh(fast, ["status", "--porcelain"]), "");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  // Closing the fixture's scope finishes background deletions; the cache folder outlives it.
  const expectNoLeftoverClones = (cacheDir: string) =>
    assert.deepStrictEqual(
      NodeFS.readdirSync(cacheDir, { recursive: true, encoding: "utf8" }).filter((file) =>
        /\.staging-[^/]*$/.test(file),
      ),
      [],
    );

  it.effect("moves a clone prepared before the commit was known, and deletes an unused one", () =>
    Effect.gen(function* () {
      const cacheDir = yield* Effect.gen(function* () {
        const fixture = yield* setup;
        yield* fixture.build(yield* fixture.create("base", "main", false));
        yield* Effect.gen(function* () {
          const unused = yield* fixture.prepare;
          const prepared = yield* fixture.prepare;
          yield* Effect.all([unused, prepared]);
          fixture.cloneHooks.count = 0;
          NodeFS.writeFileSync(NodePath.join(fixture.repo, "README.md"), "# newer\n");
          NodeFS.writeFileSync(NodePath.join(fixture.repo, "added.txt"), "new file\n");
          sh(fixture.repo, ["add", "-A"]);
          sh(fixture.repo, ["commit", "-qm", "fetched meanwhile"]);

          const fast = yield* fixture.create("fast", "main", true, prepared);
          assert.equal(fixture.cloneHooks.count, 0);
          assert.isFalse(fixture.checkedOutWithGit("fast"));
          const stock = yield* fixture.create("stock", "main", false);
          assert.deepStrictEqual(snapshot(fast), snapshot(stock));
          assert.equal(sh(fast, ["rev-parse", "HEAD"]), sh(fixture.repo, ["rev-parse", "main"]));
          assert.equal(sh(fast, ["status", "--porcelain"]), "");
        }).pipe(Effect.scoped);
        return fixture.cacheDir;
      }).pipe(Effect.scoped);
      expectNoLeftoverClones(cacheDir);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("cancelling during the clone leaves no worktree, branch or clone behind", () =>
    Effect.gen(function* () {
      const cacheDir = yield* Effect.gen(function* () {
        const fixture = yield* setup;
        yield* fixture.build(yield* fixture.create("base", "main", false));
        const worktrees = sh(fixture.repo, ["worktree", "list"]);
        const branches = sh(fixture.repo, ["branch", "--list"]);
        const cloning = yield* Deferred.make<void>();
        const finishClone = yield* Deferred.make<void>();
        fixture.cloneHooks.before = Deferred.succeed(cloning, undefined).pipe(
          Effect.andThen(Deferred.await(finishClone)),
        );

        const creation = yield* fixture.create("cancelled").pipe(Effect.forkChild);
        yield* Deferred.await(cloning);
        const cancel = yield* Fiber.interrupt(creation).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.succeed(finishClone, undefined);
        yield* Fiber.join(cancel);

        assert.equal(sh(fixture.repo, ["worktree", "list"]), worktrees);
        assert.equal(sh(fixture.repo, ["branch", "--list"]), branches);
        assert.isFalse(NodeFS.existsSync(NodePath.join(fixture.root, "cancelled")));
        return fixture.cacheDir;
      }).pipe(Effect.scoped);
      expectNoLeftoverClones(cacheDir);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("caches a far newer commit by moving the older cached checkout", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      yield* fixture.build(yield* fixture.create("base", "main", false));
      NodeFS.mkdirSync(NodePath.join(fixture.repo, "many"));
      for (let index = 0; index < 600; index++) {
        NodeFS.writeFileSync(NodePath.join(fixture.repo, "many", `${index}.txt`), `${index}\n`);
      }
      NodeFS.writeFileSync(NodePath.join(fixture.repo, "README.md"), "# newer\n");
      sh(fixture.repo, ["add", "-A"]);
      sh(fixture.repo, ["commit", "-qm", "many files"]);
      const stock = yield* fixture.create("stock", "main", false);
      yield* fixture.build(stock);

      const fast = yield* fixture.create("fast");
      assert.isFalse(fixture.checkedOutWithGit("fast"));
      assert.deepStrictEqual(snapshot(fast), snapshot(stock));
      assert.equal(sh(fast, ["status", "--porcelain"]), "");
      assert.isTrue(indexMatchesFiles(fast));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("moves the cached checkout when the list of changes is larger than 1 MB", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      yield* fixture.build(yield* fixture.create("base", "main", false));
      const folder = NodePath.join(fixture.repo, "f".repeat(200));
      NodeFS.mkdirSync(folder);
      for (let index = 0; index < 6_000; index++) {
        NodeFS.writeFileSync(NodePath.join(folder, `${index}.txt`), "x\n");
      }
      sh(fixture.repo, ["add", "-A"]);
      sh(fixture.repo, ["commit", "-qm", "many long paths"]);

      // Uninterruptible, as TaskFolders creates each repository's worktree.
      const fast = yield* Effect.uninterruptible(fixture.create("fast"));
      assert.isFalse(fixture.checkedOutWithGit("fast"));
      const stock = yield* fixture.create("stock", "main", false);
      assert.deepStrictEqual(snapshot(fast), snapshot(stock));
      assert.equal(sh(fast, ["status", "--porcelain"]), "");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("runs the post-checkout hook as git worktree add would", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      yield* fixture.build(yield* fixture.create("base", "main", false));
      const marker = NodePath.join(fixture.root, "hook-args");
      const hook = NodePath.join(fixture.repo, ".git", "hooks", "post-checkout");
      NodeFS.writeFileSync(hook, `#!/bin/sh\necho "$@" > "${marker}"\n`, { mode: 0o755 });

      yield* fixture.create("fast");
      assert.isFalse(fixture.checkedOutWithGit("fast"));
      const commit = sh(fixture.repo, ["rev-parse", "main"]);
      assert.equal(NodeFS.readFileSync(marker, "utf8").trim(), `${"0".repeat(40)} ${commit} 1`);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.skipIf(!windows)(
    "publishes only verified local LFS payloads and keeps the pointer in Git",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setup;
        const { repo } = fixture;
        const bytes = Buffer.alloc(8197, 42);
        const oid = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
        const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${bytes.length}\n`;
        NodeFS.writeFileSync(
          NodePath.join(repo, ".gitattributes"),
          "* text=auto eol=lf\n*.bin filter=lfs diff=lfs merge=lfs -text\n",
        );
        NodeFS.writeFileSync(NodePath.join(repo, "asset.bin"), pointer);
        NodeFS.writeFileSync(NodePath.join(repo, "empty.bin"), "");
        // Commit the pointer before configuring the filter so we control the local object.
        sh(repo, ["add", ".gitattributes", "asset.bin", "empty.bin"]);
        sh(repo, ["commit", "-qm", "asset"]);
        sh(repo, ["config", "filter.lfs.process", "git-lfs filter-process"]);
        sh(repo, ["config", "filter.lfs.clean", "git-lfs clean -- %f"]);
        sh(repo, ["config", "filter.lfs.smudge", "git-lfs smudge -- %f"]);
        sh(repo, ["config", "filter.lfs.required", "true"]);
        sh(repo, ["config", "lfs.repositoryformatversion", "0"]);
        sh(repo, ["config", "lfs.https://example.invalid/repo.access", "basic"]);
        sh(repo, ["config", "lfs.https://example.invalid/repo.locksverify", "true"]);
        const object = NodePath.join(
          repo,
          ".git",
          "lfs",
          "objects",
          oid.slice(0, 2),
          oid.slice(2, 4),
          oid,
        );
        NodeFS.mkdirSync(NodePath.dirname(object), { recursive: true });
        NodeFS.writeFileSync(object, Buffer.alloc(bytes.length, 13));
        yield* fixture.build(repo);
        const corrupt = yield* fixture.prepare;
        assert.isNull(yield* corrupt);
        expectNoLeftoverClones(fixture.cacheDir);
        assert.lengthOf(
          fixture.spawned.filter((args) => args.includes("checkout-index")),
          1,
        );
        NodeFS.writeFileSync(object, bytes);
        yield* fixture.build(repo);
        const skipped = yield* fixture.cache.prepare(repo, "main").pipe(
          Effect.provideService(HostProcess.Environment, {
            ...gitEnvironment,
            GIT_LFS_SKIP_SMUDGE: "1",
          }),
        );
        assert.isNull(yield* skipped);
        const fast = yield* fixture.create("with-assets");
        assert.isFalse(fixture.checkedOutWithGit("with-assets"));
        assert.deepStrictEqual(NodeFS.readFileSync(NodePath.join(fast, "asset.bin")), bytes);
        assert.equal(NodeFS.statSync(NodePath.join(fast, "empty.bin")).size, 0);
        assert.equal(sh(fast, ["show", ":asset.bin"]), pointer.trim());
        assert.isTrue(indexMatchesFiles(fast));
        assert.equal(sh(fast, ["status", "--porcelain"]), "");
        NodeFS.writeFileSync(NodePath.join(fast, "asset.bin"), "edited");
        assert.deepStrictEqual(NodeFS.readFileSync(object), bytes);
        assert.deepStrictEqual(
          NodeFS.readFileSync(NodePath.join(cacheEntry(fixture), "asset.bin")),
          bytes,
        );

        // Don't register and roll back a worktree on every new commit.
        const tryCache = (worktreePath: string, refName: string, prepared?: PreparedCheckout) =>
          fixture.provide(
            fixture.cache.create({
              cwd: repo,
              worktreePath,
              refName,
              checkoutWorkers: "0",
              prepared,
              pruneWorktrees: fixture.driver.pruneWorktrees,
            }),
          );
        const miss = NodePath.join(fixture.root, "different");
        assert.isNull(yield* tryCache(miss, sh(repo, ["rev-parse", "HEAD^"])));
        assert.isFalse(fixture.spawned.some((args) => args.includes(miss)));

        // A prune can run after preparation. Let Git decide whether to download or fail.
        const prepared = yield* fixture.prepare;
        assert.isNotNull(yield* prepared);
        const before = sh(repo, ["worktree", "list", "--porcelain"]);
        NodeFS.unlinkSync(object);
        const worktreePath = NodePath.join(fixture.root, "pruned");
        assert.isNull(yield* tryCache(worktreePath, sh(repo, ["rev-parse", "HEAD"]), prepared));
        assert.isFalse(NodeFS.existsSync(worktreePath));
        assert.equal(sh(repo, ["worktree", "list", "--porcelain"]), before);

        // The next commit's snapshot trusts an object verified earlier only while it is unchanged.
        const buildNextCommit = Effect.fnUntraced(function* (message: string) {
          NodeFS.writeFileSync(NodePath.join(repo, "README.md"), `${message}\n`);
          sh(repo, ["commit", "-qm", message, "--", "README.md"]);
          yield* fixture.build(repo);
          return yield* yield* fixture.prepare;
        });
        NodeFS.writeFileSync(object, bytes);
        yield* fixture.build(repo);
        const reused = yield* buildNextCommit("unchanged object");
        assert.isNotNull(reused);
        assert.deepStrictEqual(
          NodeFS.readFileSync(NodePath.join(reused!.files, "asset.bin")),
          bytes,
        );
        NodeFS.writeFileSync(object, Buffer.alloc(bytes.length, 13));
        assert.isNull(yield* buildNextCommit("replaced object"));
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("does not cache checkouts with an unconfigured filter", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      NodeFS.writeFileSync(NodePath.join(fixture.repo, ".gitattributes"), "*.bin filter=lfs\n");
      NodeFS.writeFileSync(NodePath.join(fixture.repo, "asset.bin"), "pointer\n");
      sh(fixture.repo, ["add", "-A"]);
      sh(fixture.repo, ["commit", "-qm", "lfs"]);
      yield* fixture.build(yield* fixture.create("stock", "main", false));
      yield* fixture.create("next");
      assert.isTrue(fixture.checkedOutWithGit("next"));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  const cacheEntry = (fixture: { cacheDir: string }) => {
    const [bucket] = NodeFS.readdirSync(fixture.cacheDir);
    const [entry] = NodeFS.readdirSync(NodePath.join(fixture.cacheDir, bucket!));
    return NodePath.join(fixture.cacheDir, bucket!, entry!, "files");
  };

  it.effect.each([
    {
      name: "a cached file changed",
      change: (fixture: { cacheDir: string; repo: string; root: string }) =>
        NodeFS.writeFileSync(NodePath.join(cacheEntry(fixture), "README.md"), "tampered with\n"),
    },
    {
      name: "a file was added to the cache",
      change: (fixture: { cacheDir: string; repo: string; root: string }) =>
        NodeFS.writeFileSync(NodePath.join(cacheEntry(fixture), "src", "extra.txt"), "extra\n"),
    },
    {
      name: "the repository's checkout settings changed",
      change: (fixture: { cacheDir: string; repo: string; root: string }) =>
        sh(fixture.repo, ["config", "core.autocrlf", "true"]),
    },
    {
      // Moving the cached checkout forward would keep README.md's old line endings.
      name: "attributes changed since the cached commit",
      change: (fixture: { cacheDir: string; repo: string; root: string }) => {
        NodeFS.appendFileSync(
          NodePath.join(fixture.repo, ".gitattributes"),
          "*.md text eol=crlf\n",
        );
        sh(fixture.repo, ["commit", "-qam", "crlf markdown"]);
      },
    },
    {
      // The cached tree has the rule but no matching file; the move would run the filter itself.
      name: "the move adds a file that uses a filter",
      change: (fixture: { cacheDir: string; repo: string; root: string }) => {
        NodeFS.writeFileSync(NodePath.join(fixture.repo, "asset.gen"), "generated\n");
        sh(fixture.repo, ["add", "-A"]);
        sh(fixture.repo, ["commit", "-qm", "generated asset"]);
      },
    },
  ])("checks out with Git when $name", ({ change }) =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      yield* fixture.build(yield* fixture.create("base", "main", false));
      change(fixture);

      const created = yield* fixture.create("fallback");
      assert.isTrue(fixture.checkedOutWithGit("fallback"));
      const stock = yield* fixture.create("stock", "main", false);
      assert.deepStrictEqual(snapshot(created), snapshot(stock));
      assert.equal(sh(created, ["status", "--porcelain"]), "");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
