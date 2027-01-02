// oxlint-disable effecttsgo/node-builtin-import -- Fixtures drive git and cp directly and read raw stat data.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as CheckoutCloner from "./CheckoutCloner.ts";
import { makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import { makeWorktreeCheckoutCache, type PreparedCheckout } from "./worktreeCheckoutCache.ts";

// Tests close their own scope first, so background cache builds finish before the temp folder goes.
const layerTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-worktree-checkout-cache-test-",
}).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

// Exercise the real cloner where possible. On filesystems without reflinks
// the cache parity tests still need a copy that preserves mtimes.
const testCloner = Effect.fn("testCloner")(function* (root: string) {
  const native = yield* CheckoutCloner.CheckoutCloner.pipe(Effect.provide(CheckoutCloner.layer));
  const linux = (yield* HostProcess.Platform) === "linux";
  if (linux) {
    const source = NodePath.join(root, "probe");
    NodeFS.writeFileSync(source, new Uint8Array(64 * 1024).fill(1));
    if (
      NodeChildProcess.spawnSync("cp", ["--reflink=always", source, source + "-copy"]).status === 0
    ) {
      assert.isDefined(native);
      return native!;
    }
  }
  return (
    (linux ? undefined : native) ??
    ((source: string, destination: string) =>
      Effect.try({
        try: () => void NodeChildProcess.execFileSync("cp", ["-a", source, destination]),
        catch: (cause) => new CheckoutCloner.CheckoutCloneError({ source, destination, cause }),
      }))
  );
});

const sh = (cwd: string, args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).replace(/\r?\n$/u, "");

const setup = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "worktree-checkout-cache-" });
  const repo = NodePath.join(root, "repo");
  NodeFS.mkdirSync(repo);
  sh(repo, ["init", "-q", "-b", "main"]);
  sh(repo, ["config", "user.name", "Test"]);
  sh(repo, ["config", "user.email", "test@test.com"]);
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
  NodeFS.symlinkSync("README.md", NodePath.join(repo, "readme-link"));
  sh(repo, ["add", "."]);
  sh(repo, ["commit", "-qm", "initial"]);

  const spawned: Array<ReadonlyArray<string>> = [];
  const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
  const spawner = ChildProcessSpawner.make((command) => {
    if (ChildProcess.isStandardCommand(command)) spawned.push(command.args.map(String));
    return delegate.spawn(command);
  });
  const cloner = yield* testCloner(root);
  const cloneHooks = {
    count: 0,
    before: Effect.void as Effect.Effect<void, CheckoutCloner.CheckoutCloneError>,
  };
  const clone: typeof cloner = (source, destination) =>
    Effect.suspend(() => {
      cloneHooks.count++;
      return cloneHooks.before.pipe(Effect.andThen(cloner(source, destination)));
    });
  const environment = yield* HostProcess.Environment;
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(CheckoutCloner.CheckoutCloner, clone),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(HostProcess.Environment, {
        ...environment,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      }),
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
        args.includes(NodePath.resolve(root, name)) &&
        !args.includes("--no-checkout"),
    );
  const indexRefreshes = () => spawned.filter((args) => args.includes("update-index")).length;
  return {
    root,
    repo,
    driver,
    provide,
    create,
    prepare: provide(driver.prepareWorktreeCheckout(repo, "main")),
    cloneHooks,
    checkedOutWithGit,
    indexRefreshes,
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
    if (ino !== Number(stat.ino & 0xffff_ffffn) || size !== Number(stat.size)) return false;
  }
  return true;
};

// The fixtures need symlinks.
describe.skipIf(!symlinksSupported)("worktree checkout cache", () => {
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
        const next = yield* fixture.create("next");
        assert.isFalse(fixture.checkedOutWithGit("next"));
        assert.deepStrictEqual(snapshot(next), snapshot(stock));
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("uses Git without building a full cache when Linux cannot reflink", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      fixture.cloneHooks.before = Effect.fail(
        new CheckoutCloner.CheckoutCloneError({ source: "probe", destination: "copy" }),
      );
      const stock = yield* fixture.create("stock", "main", false);
      yield* fixture.build(stock);
      yield* fixture.build(stock);
      assert.equal(fixture.cloneHooks.count, 1);
      assert.deepStrictEqual(NodeFS.readdirSync(fixture.cacheDir), []);
      const fallback = yield* fixture.create("fallback");
      assert.isTrue(fixture.checkedOutWithGit("fallback"));
      assert.equal(fixture.cloneHooks.count, 1);
      assert.deepStrictEqual(snapshot(fallback), snapshot(stock));
      // Git re-reads every file here unless the checkout was settled, which only real Linux does.
      if (HostProcess.Platform.defaultValue() === "linux") {
        assert.equal(fixture.indexRefreshes(), 0);
      }
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provide(layerTest),
    ),
  );

  it.effect("backs off after a warm Linux clone fails, then reuses the cache", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      yield* fixture.build(fixture.repo);
      fixture.cloneHooks.count = 0;
      fixture.cloneHooks.before = Effect.fail(
        new CheckoutCloner.CheckoutCloneError({ source: "cache", destination: "staging" }),
      );
      const first = yield* fixture.create("first");
      assert.isTrue(fixture.checkedOutWithGit("first"));
      const prepared = yield* fixture.prepare;
      assert.isNull(yield* prepared);
      yield* fixture.create("second");
      assert.isTrue(fixture.checkedOutWithGit("second"));
      assert.equal(fixture.cloneHooks.count, 1);

      fixture.cloneHooks.before = Effect.void;
      yield* TestClock.adjust("10 minutes");
      const recovered = yield* fixture.create("recovered");
      assert.isFalse(fixture.checkedOutWithGit("recovered"));
      assert.deepStrictEqual(snapshot(recovered), snapshot(first));
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provide(layerTest),
    ),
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

  it.effect("preparing a draft clones once and runs the hook only on send", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const { repo: cwd, driver, provide } = fixture;
      yield* fixture.build(yield* fixture.create("base", "main", false));
      const hook = NodePath.join(cwd, ".git/hooks/post-checkout");
      const log = NodePath.join(fixture.root, "branches");
      NodeFS.writeFileSync(hook, `#!/bin/sh\ngit branch --show-current >> "${log}"\n`, {
        mode: 0o755,
      });
      const ready = yield* Deferred.make<string>();
      const refName = sh(cwd, ["rev-parse", "HEAD"]);
      const input = { cwd, refName, path: null };
      const ahead = yield* provide(
        driver.createWorktree(
          { ...input, ahead: true },
          {
            fastCheckout: true,
            progress: { onWorktreeClaimed: (path) => Deferred.succeed(ready, path) },
          },
        ),
      ).pipe(Effect.forkChild);
      const early = yield* Deferred.await(ready);
      assert.isFalse(NodeFS.existsSync(log));
      assert.isFalse(fixture.checkedOutWithGit(early));
      const preparedCheckout = yield* provide(driver.prepareWorktreeCheckout(cwd, refName));
      assert.isNull(yield* preparedCheckout);
      const { worktree } = yield* provide(
        driver.createWorktree(
          { ...input, newRefName: "sent" },
          { fastCheckout: true, preparedCheckout },
        ),
      );
      yield* Fiber.join(ahead);
      assert.equal(NodeFS.readFileSync(log, "utf8"), "sent\n");
      assert.equal(sh(worktree.path, ["status", "--porcelain"]), "");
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

  it.effect("rejects a configured index hook even when GIT_CONFIG hides it from git config", () =>
    Effect.gen(function* () {
      const fixture = yield* setup.pipe(
        Effect.provideService(HostProcess.Environment, { ...process.env, GIT_CONFIG: "/dev/null" }),
      );
      sh(fixture.repo, ["config", "hook.branch.event", "post-index-change"]);
      sh(fixture.repo, ["config", "hook.branch.command", "git branch --show-current > README.md"]);
      yield* fixture.build(fixture.repo);
      if (NodeFS.existsSync(fixture.cacheDir)) {
        assert.deepStrictEqual(NodeFS.readdirSync(fixture.cacheDir), []);
      }
      yield* fixture.create("next");
      assert.isTrue(fixture.checkedOutWithGit("next"));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("does not cache checkouts whose attributes name a filter", () =>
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
