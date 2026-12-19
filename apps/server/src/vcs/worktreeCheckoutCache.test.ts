// oxlint-disable effecttsgo/node-builtin-import -- Fixtures drive git and cp directly and read raw stat data.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import * as CheckoutCloner from "./CheckoutCloner.ts";
import { makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import { fakeBtrfs } from "./testing/fakeBtrfs.ts";
import { untilChanged } from "./testing/untilChanged.ts";
import { makeWorktreeCheckoutCache } from "./worktreeCheckoutCache.ts";

// Tests close their own scope first, so background cache builds finish before the temp folder goes.
const layerTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-worktree-checkout-cache-test-",
}).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

// A Btrfs folder to run every case on, with the platform's own cloner.
const btrfsDir = process.env.T3_BTRFS_TEST_DIR;

// macOS and a Btrfs run clone for real; elsewhere `cp -a` stands in, keeping mtimes like a clone.
const testCloner = (options: { readonly snapshots: boolean; readonly failWhole: boolean }) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const native = yield* CheckoutCloner.CheckoutCloner.pipe(Effect.provide(CheckoutCloner.layer));
    const standIn: CheckoutCloner.VolumeCloner = {
      clone: (source, destination) =>
        Effect.try({
          try: () => void NodeChildProcess.execFileSync("cp", ["-a", source, destination]),
          catch: (cause) => new CheckoutCloner.CheckoutCloneError({ source, destination, cause }),
        }),
      snapshots: options.snapshots,
      makeDirectory: (target) => fileSystem.makeDirectory(target),
      removeDirectory: (target) => fileSystem.remove(target, { recursive: true }),
    };
    const volumeOf =
      native !== undefined &&
      (btrfsDir !== undefined || HostProcess.Platform.defaultValue() === "darwin")
        ? native
        : () => Effect.succeed(standIn);
    if (!options.failWhole) return volumeOf;
    // Cloning a cached checkout's files as a whole stops partway.
    return (directory: string) =>
      volumeOf(directory).pipe(
        Effect.map(
          (volume): CheckoutCloner.VolumeCloner | undefined =>
            volume && {
              ...volume,
              snapshots: true,
              clone: (source, destination) =>
                NodePath.basename(source) === "files"
                  ? Effect.try({
                      try: () => {
                        NodeFS.mkdirSync(destination);
                        NodeFS.writeFileSync(NodePath.join(destination, "partial"), "");
                        throw new Error("clone failed partway");
                      },
                      catch: (cause) =>
                        new CheckoutCloner.CheckoutCloneError({ source, destination, cause }),
                    })
                  : volume.clone(source, destination),
            },
        ),
      );
  });

const sh = (cwd: string, args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).replace(/\r?\n$/u, "");

const setup = Effect.fn(function* (
  options: {
    readonly snapshots?: boolean;
    readonly failWhole?: boolean;
    readonly cacheOnOtherVolume?: boolean;
    /** The worktrees folder is a Btrfs subvolume: real on a Btrfs run, else another device. */
    readonly worktreesSubvolume?: boolean;
    /** The worktrees folder is reached through `link`, a symlink to the folder `a`. */
    readonly throughSymlink?: boolean;
    /** The primary cache sits under `home-link`, a symlink to `home-a`. */
    readonly primaryThroughSymlink?: boolean;
    /** Place the primary cache inside `root` so it shares the worktrees' volume on Btrfs runs too. */
    readonly primaryInRoot?: boolean;
    /** Report a pre-existing fallback `.t3-checkout-cache` as living on another device. */
    readonly externalCacheOnOtherDevice?: boolean;
    /** Clones with the Linux cloner and these tools. */
    readonly fake?: Effect.Success<ReturnType<typeof fakeBtrfs>>;
  } = {},
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const root = NodeFS.realpathSync(
    yield* fileSystem.makeTempDirectoryScoped({
      prefix: "worktree-checkout-cache-",
      ...(btrfsDir === undefined ? {} : { directory: btrfsDir }),
    }),
  );
  const repo = NodePath.join(root, "repo");
  const worktrees = NodePath.join(root, ...(options.throughSymlink ? ["link"] : []), "worktrees");
  if (options.throughSymlink) {
    NodeFS.mkdirSync(NodePath.join(root, "a"));
    NodeFS.symlinkSync("a", NodePath.join(root, "link"));
  }
  if (options.worktreesSubvolume && btrfsDir !== undefined) {
    NodeChildProcess.execFileSync("btrfs", ["subvolume", "create", worktrees], { stdio: "ignore" });
  } else {
    NodeFS.mkdirSync(worktrees);
  }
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
  const clone =
    options.fake === undefined
      ? yield* testCloner({
          snapshots: options.snapshots ?? false,
          failWhole: options.failWhole ?? false,
        })
      : (yield* CheckoutCloner.CheckoutCloner.pipe(
          Effect.provide(CheckoutCloner.layer),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, options.fake.env),
          Effect.provideService(FileSystem.FileSystem, options.fake.fileSystem),
        ))!;
  const serverConfig = yield* ServerConfig.ServerConfig;
  let worktreeCheckoutCacheDir = serverConfig.worktreeCheckoutCacheDir;
  if (options.primaryThroughSymlink) {
    NodeFS.mkdirSync(NodePath.join(root, "home-a"));
    NodeFS.symlinkSync("home-a", NodePath.join(root, "home-link"));
    worktreeCheckoutCacheDir = NodePath.join(root, "home-link", "worktree-checkouts");
  } else if (options.primaryInRoot) {
    worktreeCheckoutCacheDir = NodePath.join(root, "worktree-checkouts");
  }
  const externalCache = NodePath.join(root, ".t3-checkout-cache");
  // The cache folder, and a faked subvolume, seem to be on other volumes than the worktrees.
  const fakeSubvolume = options.worktreesSubvolume && btrfsDir === undefined;
  const deviceOffset = (target: string) =>
    options.cacheOnOtherVolume && target === worktreeCheckoutCacheDir
      ? 1n
      : options.externalCacheOnOtherDevice &&
          (target === externalCache || target.startsWith(`${externalCache}/`))
        ? 3n
        : fakeSubvolume && (target === worktrees || target.startsWith(`${worktrees}/`))
          ? 2n
          : 0n;
  const cacheFileSystem: FileSystem.FileSystem = {
    ...(options.fake?.fileSystem ?? fileSystem),
    stat: (target) =>
      fileSystem
        .stat(target)
        .pipe(Effect.map((info) => ({ ...info, dev: info.dev + deviceOffset(target) }))),
  };
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(ServerConfig.ServerConfig, {
        ...serverConfig,
        worktreeCheckoutCacheDir,
      }),
      Effect.provideService(FileSystem.FileSystem, cacheFileSystem),
      Effect.provideService(CheckoutCloner.CheckoutCloner, clone),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(HostProcess.Environment, {
        ...(options.fake?.env ?? process.env),
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      }),
    );
  const driver = yield* provide(makeGitVcsDriverCore());
  const cache = (yield* provide(
    makeWorktreeCheckoutCache({ cacheDir: worktreeCheckoutCacheDir, execute: driver.execute }),
  ))!;
  const create = (name: string, refName = "main", fastCheckout = true) =>
    provide(
      driver.createWorktree(
        { cwd: repo, refName, newRefName: name, path: NodePath.join(worktrees, name) },
        { fastCheckout },
      ),
    ).pipe(Effect.map(({ worktree }) => worktree.path));
  // Whether the last creation of `name` checked out with Git rather than cloning.
  const checkedOutWithGit = (name: string) =>
    spawned.some(
      (args) =>
        args.includes("add") &&
        args.includes(NodePath.join(worktrees, name)) &&
        !args.includes("--no-checkout"),
    );
  const volumeCaches = [
    NodePath.join(worktrees, ".t3-checkout-cache"),
    NodePath.join(worktrees, "..", ".t3-checkout-cache"),
  ];
  return {
    root,
    repo,
    worktrees,
    create,
    checkedOutWithGit,
    cacheDir: worktreeCheckoutCacheDir,
    // Where the cache keeps checkouts for these worktrees.
    cacheRoot: () => volumeCaches.find((dir) => NodeFS.existsSync(dir)) ?? worktreeCheckoutCacheDir,
    build: (worktreePath: string) => provide(cache.build(worktreePath, 0, "0")),
    clearOnly: provide(cache.clear),
    /** Clears the cache and waits until it is done: the cache folder goes last. */
    clear: provide(cache.clear).pipe(
      Effect.andThen(
        untilChanged(
          NodePath.dirname(
            options.primaryThroughSymlink
              ? NodePath.join(root, "home-a", "worktree-checkouts")
              : worktreeCheckoutCacheDir,
          ),
          () =>
            !NodeFS.existsSync(
              options.primaryThroughSymlink
                ? NodePath.join(root, "home-a", "worktree-checkouts")
                : worktreeCheckoutCacheDir,
            ),
        ),
      ),
    ),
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

// Tracked files Git reads again: one not older than the index, to the second, may have changed
// after the index was written.
const racilyClean = (worktreePath: string) => {
  const seconds = (file: string) =>
    NodeFS.lstatSync(file, { bigint: true }).mtimeNs / 1_000_000_000n;
  const index = seconds(
    sh(worktreePath, ["rev-parse", "--path-format=absolute", "--git-path", "index"]),
  );
  return sh(worktreePath, ["ls-files", "-z"])
    .split("\0")
    .filter((name) => name !== "" && seconds(NodePath.join(worktreePath, name)) >= index);
};

// The fixtures need symlinks.
describe.skipIf(!symlinksSupported)("worktree checkout cache", () => {
  it.effect.each([
    { branch: "fast", snapshots: false },
    { branch: "snapshot", snapshots: true },
  ])(
    "clones a cached checkout that matches what git worktree add writes ($branch)",
    ({ branch, snapshots }) =>
      Effect.gen(function* () {
        const fixture = yield* setup({ snapshots });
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
        assert.deepStrictEqual(NodeFS.readdirSync(fixture.worktrees).toSorted(), [branch, "stock"]);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps the cache beside worktrees on another volume than the cache folder", () =>
    Effect.gen(function* () {
      const fixture = yield* setup({ cacheOnOtherVolume: true });
      yield* fixture.build(yield* fixture.create("stock", "main", false));
      assert.equal(fixture.cacheRoot(), NodePath.join(fixture.root, ".t3-checkout-cache"));

      const fast = yield* fixture.create("fast");
      assert.isFalse(fixture.checkedOutWithGit("fast"));
      assert.equal(sh(fast, ["status", "--porcelain"]), "");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps the cache inside a subvolume that holds the worktrees directly", () =>
    Effect.gen(function* () {
      const fixture = yield* setup({ cacheOnOtherVolume: true, worktreesSubvolume: true });
      yield* fixture.build(yield* fixture.create("stock", "main", false));
      assert.equal(fixture.cacheRoot(), NodePath.join(fixture.worktrees, ".t3-checkout-cache"));
      assert.isFalse(NodeFS.existsSync(NodePath.join(fixture.root, ".t3-checkout-cache")));

      const fast = yield* fixture.create("direct");
      assert.isFalse(fixture.checkedOutWithGit("direct"));
      assert.equal(sh(fast, ["status", "--porcelain"]), "");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("gives a new worktree files older than its index, so Git does not read them", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      yield* fixture.build(yield* fixture.create("stock", "main", false));
      const fast = yield* fixture.create("fast");
      assert.isFalse(fixture.checkedOutWithGit("fast"));
      assert.deepStrictEqual(racilyClean(fast), []);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("clearing deletes the cache a symlink led to, not where the symlink points now", () =>
    Effect.gen(function* () {
      const fixture = yield* setup({ cacheOnOtherVolume: true, throughSymlink: true });
      yield* fixture.build(yield* fixture.create("base", "main", false));
      const built = NodePath.join(fixture.root, "a", ".t3-checkout-cache");
      assert.isTrue(NodeFS.existsSync(built));
      const other = NodePath.join(fixture.root, "b", ".t3-checkout-cache");
      NodeFS.mkdirSync(other, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(other, "sentinel"), "");
      NodeFS.rmSync(NodePath.join(fixture.root, "link"));
      NodeFS.symlinkSync("b", NodePath.join(fixture.root, "link"));

      yield* fixture.clear;
      assert.isFalse(NodeFS.existsSync(built));
      assert.deepStrictEqual(NodeFS.readdirSync(other), ["sentinel"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("clearing keeps a cache folder that replaced the one this server made", () =>
    Effect.gen(function* () {
      const fixture = yield* setup({ cacheOnOtherVolume: true });
      yield* fixture.build(yield* fixture.create("base", "main", false));
      const cache = fixture.cacheRoot();
      assert.equal(cache, NodePath.join(fixture.root, ".t3-checkout-cache"));
      NodeFS.rmSync(cache, { recursive: true });
      NodeFS.mkdirSync(cache);
      NodeFS.writeFileSync(NodePath.join(cache, "sentinel"), "");

      yield* fixture.clear;
      assert.deepStrictEqual(NodeFS.readdirSync(cache), ["sentinel"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("clearing deletes the primary cache a symlink led to, not a replacement target", () =>
    Effect.gen(function* () {
      const fixture = yield* setup({ primaryThroughSymlink: true });
      yield* fixture.build(yield* fixture.create("base", "main", false));
      const original = NodePath.join(fixture.root, "home-a", "worktree-checkouts");
      assert.isTrue(NodeFS.existsSync(original));
      const other = NodePath.join(fixture.root, "home-b", "worktree-checkouts");
      NodeFS.mkdirSync(other, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(other, "sentinel"), "");
      NodeFS.rmSync(NodePath.join(fixture.root, "home-link"));
      NodeFS.symlinkSync("home-b", NodePath.join(fixture.root, "home-link"));

      yield* fixture.clear;
      assert.isFalse(NodeFS.existsSync(original));
      assert.deepStrictEqual(NodeFS.readdirSync(other), ["sentinel"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    { label: "on the same device", externalCacheOnOtherDevice: false },
    { label: "on another device", externalCacheOnOtherDevice: true },
  ] as const)(
    "build and clear leave a pre-existing unowned fallback cache $label untouched",
    ({ externalCacheOnOtherDevice }) =>
      Effect.gen(function* () {
        const fixture = yield* setup({
          cacheOnOtherVolume: true,
          externalCacheOnOtherDevice,
        });
        const existing = NodePath.join(fixture.root, ".t3-checkout-cache");
        NodeFS.mkdirSync(existing, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(existing, "sentinel"), "");

        yield* fixture.build(yield* fixture.create("base", "main", false));
        assert.deepStrictEqual(NodeFS.readdirSync(existing), ["sentinel"]);

        yield* fixture.clear;
        assert.deepStrictEqual(NodeFS.readdirSync(existing), ["sentinel"]);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("uses and clears a legacy primary cache created without an owner marker", () =>
    Effect.gen(function* () {
      const fixture = yield* setup({ primaryInRoot: true });
      const base = yield* fixture.create("base", "main", false);
      yield* fixture.build(base);
      // Simulate upgrading from a pre-marker version, including a crash-leftover attributes index.
      for (const name of NodeFS.readdirSync(fixture.cacheDir)) {
        if (name.startsWith("owner-")) {
          NodeFS.rmSync(NodePath.join(fixture.cacheDir, name));
        } else if (/^[0-9a-f]{16}$/.test(name)) {
          NodeFS.writeFileSync(
            NodePath.join(
              fixture.cacheDir,
              name,
              ".attributes-12345678-1234-1234-1234-1234567890ab",
            ),
            "",
          );
        }
      }
      const fast = yield* fixture.create("from-legacy");
      assert.isFalse(fixture.checkedOutWithGit("from-legacy"));
      assert.deepStrictEqual(snapshot(fast), snapshot(base));

      yield* fixture.clear;
      assert.isFalse(NodeFS.existsSync(fixture.cacheDir));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["sentinel", "roots", "notes.trash-old"] as const)(
    "build and clear leave a pre-existing unowned primary cache holding %s untouched",
    (fileName) =>
      Effect.gen(function* () {
        const fixture = yield* setup();
        NodeFS.mkdirSync(fixture.cacheDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(fixture.cacheDir, fileName), "");

        const base = yield* fixture.create("base", "main", false);
        yield* fixture.build(base);
        assert.deepStrictEqual(NodeFS.readdirSync(fixture.cacheDir), [fileName]);

        yield* fixture.clearOnly;
        yield* fixture.build(base);
        assert.deepStrictEqual(NodeFS.readdirSync(fixture.cacheDir), [fileName]);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("leaves no copy behind when creating a worktree is interrupted mid-snapshot", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const fake = yield* fakeBtrfs({
        directory: yield* fileSystem.makeTempDirectoryScoped({ prefix: "fake-btrfs-" }),
        btrfs: "full",
        reflink: true,
      });
      const fixture = yield* setup({ fake });
      yield* fixture.build(yield* fixture.create("base", "main", false));
      fake.slowSnapshots(0.5);

      const creating = yield* fixture.create("interrupted").pipe(Effect.forkChild);
      yield* fake.until(() =>
        fake
          .commands()
          .some(
            (command) =>
              command.startsWith("btrfs subvolume snapshot") && command.includes(".cow-"),
          ),
      );
      yield* Fiber.interrupt(creating);
      // The snapshot command ignored SIGTERM and finished; whatever it made must be gone.
      yield* fake.until(() => fake.snapshotted().some((copy) => copy.includes(".cow-")));
      assert.deepStrictEqual(NodeFS.readdirSync(fixture.worktrees), ["base"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("rolls back a snapshot worktree with one subvolume delete", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const fake = yield* fakeBtrfs({
        directory: yield* fileSystem.makeTempDirectoryScoped({ prefix: "fake-btrfs-" }),
        btrfs: "full",
        reflink: true,
      });
      const fixture = yield* setup({ fake });
      sh(fixture.repo, ["config", "core.hooksPath", ".githooks"]);
      NodeFS.mkdirSync(NodePath.join(fixture.repo, ".githooks"));
      NodeFS.writeFileSync(
        NodePath.join(fixture.repo, ".githooks", "post-index-change"),
        "#!/bin/sh\n",
        { mode: 0o755 },
      );
      sh(fixture.repo, ["add", "-A"]);
      sh(fixture.repo, ["commit", "-qm", "tracked hooks"]);
      yield* fixture.build(yield* fixture.create("base", "main", false));

      const created = yield* fixture
        .create("fallback")
        .pipe(Effect.provideService(HostProcess.Platform, "linux"));
      assert.include(fake.commands(), `btrfs subvolume delete ${created}`);
      assert.isTrue(fixture.checkedOutWithGit("fallback"));
      assert.equal(sh(created, ["status", "--porcelain"]), "");
      assert.deepStrictEqual(NodeFS.readdirSync(fixture.worktrees).toSorted(), [
        "base",
        "fallback",
      ]);
      assert.deepStrictEqual(
        NodeFS.readdirSync(NodePath.join(fixture.repo, ".git", "worktrees")).toSorted(),
        ["base", "fallback"],
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("checks out with Git and leaves no copy behind when a whole clone fails", () =>
    Effect.gen(function* () {
      const fixture = yield* setup({ snapshots: true, failWhole: true });
      yield* fixture.build(yield* fixture.create("base", "main", false));

      const created = yield* fixture.create("fallback");
      assert.isTrue(fixture.checkedOutWithGit("fallback"));
      const stock = yield* fixture.create("stock", "main", false);
      assert.deepStrictEqual(snapshot(created), snapshot(stock));
      assert.deepStrictEqual(NodeFS.readdirSync(fixture.worktrees).toSorted(), [
        "base",
        "fallback",
        "stock",
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("updates an older cached checkout without calling fsmonitor", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      yield* fixture.build(yield* fixture.create("base", "main", false));
      NodeFS.writeFileSync(NodePath.join(fixture.repo, "README.md"), "# newer\n");
      NodeFS.writeFileSync(NodePath.join(fixture.repo, "added.txt"), "new file\n");
      NodeFS.rmSync(NodePath.join(fixture.repo, "run.bat"));
      sh(fixture.repo, ["add", "-A"]);
      sh(fixture.repo, ["commit", "-qm", "newer"]);
      sh(fixture.repo, ["config", "core.fsmonitor", "echo ran >> fsmonitor-runs; false"]);

      const fast = yield* fixture.create("fast");
      assert.isFalse(fixture.checkedOutWithGit("fast"));
      const stock = yield* fixture.create("stock", "main", false);
      for (const cwd of [fast, stock, fixture.repo]) {
        assert.isFalse(NodeFS.existsSync(NodePath.join(cwd, "fsmonitor-runs")), cwd);
      }
      sh(fixture.repo, ["config", "--unset", "core.fsmonitor"]);
      assert.deepStrictEqual(snapshot(fast), snapshot(stock));
      assert.equal(sh(fast, ["status", "--porcelain"]), "");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("caches a far newer commit by moving the older cached checkout", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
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
      const fixture = yield* setup();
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
      const fixture = yield* setup();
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

  it.effect("does not cache checkouts whose attributes name a filter", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      NodeFS.writeFileSync(NodePath.join(fixture.repo, ".gitattributes"), "*.bin filter=lfs\n");
      NodeFS.writeFileSync(NodePath.join(fixture.repo, "asset.bin"), "pointer\n");
      sh(fixture.repo, ["add", "-A"]);
      sh(fixture.repo, ["commit", "-qm", "lfs"]);
      yield* fixture.build(yield* fixture.create("stock", "main", false));
      yield* fixture.create("next");
      assert.isTrue(fixture.checkedOutWithGit("next"));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  const cacheEntry = (fixture: { cacheRoot: () => string }) => {
    const root = fixture.cacheRoot();
    const [bucket] = NodeFS.readdirSync(root);
    const [entry] = NodeFS.readdirSync(NodePath.join(root, bucket!));
    return NodePath.join(root, bucket!, entry!, "files");
  };

  it.effect.each([
    {
      name: "a cached file changed",
      change: (fixture: { cacheRoot: () => string; repo: string }) =>
        NodeFS.writeFileSync(NodePath.join(cacheEntry(fixture), "README.md"), "tampered with\n"),
    },
    {
      name: "a file was added to the cache",
      change: (fixture: { cacheRoot: () => string; repo: string }) =>
        NodeFS.writeFileSync(NodePath.join(cacheEntry(fixture), "src", "extra.txt"), "extra\n"),
    },
    {
      name: "the repository's checkout settings changed",
      change: (fixture: { cacheRoot: () => string; repo: string }) =>
        sh(fixture.repo, ["config", "core.autocrlf", "true"]),
    },
    {
      // Moving the cached checkout forward would keep README.md's old line endings.
      name: "attributes changed since the cached commit",
      change: (fixture: { cacheRoot: () => string; repo: string }) => {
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
      change: (fixture: { cacheRoot: () => string; repo: string }) => {
        NodeFS.writeFileSync(NodePath.join(fixture.repo, "asset.gen"), "generated\n");
        sh(fixture.repo, ["add", "-A"]);
        sh(fixture.repo, ["commit", "-qm", "generated asset"]);
      },
    },
  ])("checks out with Git when $name", ({ change }) =>
    Effect.gen(function* () {
      const fixture = yield* setup();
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
