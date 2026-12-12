// oxlint-disable effecttsgo/node-builtin-import -- Fixtures write files and read raw stat data directly.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as TestClock from "effect/testing/TestClock";

import * as CheckoutCloner from "./CheckoutCloner.ts";
import { fakeBtrfs } from "./testing/fakeBtrfs.ts";

const linuxCloner = (fake: {
  readonly env: NodeJS.ProcessEnv;
  readonly fileSystem: FileSystem.FileSystem;
}) =>
  CheckoutCloner.CheckoutCloner.pipe(
    Effect.provide(CheckoutCloner.layer),
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(HostProcess.Environment, fake.env),
    Effect.provideService(FileSystem.FileSystem, fake.fileSystem),
  );

const tempDirectory = Effect.fn(function* (directory?: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return NodeFS.realpathSync(
    yield* fileSystem.makeTempDirectoryScoped({
      prefix: "checkout-cloner-",
      ...(directory === undefined ? {} : { directory }),
    }),
  );
});

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("CheckoutCloner on Linux", () => {
  it.effect.each([
    { volume: "Btrfs", btrfs: "full", reflink: true, clonesWith: "btrfs subvolume snapshot" },
    {
      volume: "Btrfs without user_subvol_rm_allowed",
      btrfs: "noDelete",
      reflink: true,
      clonesWith: "cp -a --reflink=always --no-target-directory",
    },
    {
      volume: "XFS with reflink",
      btrfs: "missing",
      reflink: true,
      clonesWith: "cp -a --reflink=always --no-target-directory",
    },
    { volume: "ext4", btrfs: "missing", reflink: false, clonesWith: null },
  ] as const)("picks how to clone on $volume", ({ btrfs, reflink, clonesWith }) =>
    Effect.gen(function* () {
      const root = yield* tempDirectory();
      const fake = yield* fakeBtrfs({ directory: NodePath.join(root, "fake"), btrfs, reflink });
      const volumeDir = NodePath.join(root, "volume");
      NodeFS.mkdirSync(volumeDir);
      const volumeOf = (yield* linuxCloner(fake))!;

      const volume = yield* volumeOf(volumeDir);
      // The probe leaves nothing behind and runs once per volume.
      assert.deepStrictEqual(NodeFS.readdirSync(volumeDir), []);
      const probed = fake.commands().length;
      assert.strictEqual(yield* volumeOf(volumeDir), volume);
      assert.equal(fake.commands().length, probed);
      if (clonesWith === null) {
        assert.isUndefined(volume);
        return;
      }

      const source = NodePath.join(volumeDir, "files");
      const destination = NodePath.join(volumeDir, "clone");
      yield* volume!.makeDirectory(source);
      NodeFS.writeFileSync(NodePath.join(source, "README.md"), "# test\n");
      yield* volume!.clone(source, destination);
      assert.equal(
        NodeFS.readFileSync(NodePath.join(destination, "README.md"), "utf8"),
        "# test\n",
      );
      assert.include(fake.commands(), `${clonesWith} ${source} ${destination}`);
      assert.equal(volume!.snapshots, clonesWith.startsWith("btrfs"));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { deletes: "succeed", fallsBack: false },
    { deletes: "fail", fallsBack: true },
  ])("removes a folder holding Btrfs subvolumes when deletes $deletes", ({ fallsBack }) =>
    Effect.gen(function* () {
      const root = yield* tempDirectory();
      const fake = yield* fakeBtrfs({
        directory: NodePath.join(root, "fake"),
        btrfs: "full",
        reflink: true,
      });
      const volume = (yield* (yield* linuxCloner(fake))!(root))!;
      const entry = NodePath.join(root, "cache", "entry");
      const files = NodePath.join(entry, "files");
      NodeFS.mkdirSync(entry, { recursive: true });
      yield* volume.makeDirectory(files);
      NodeFS.mkdirSync(NodePath.join(files, "src"));
      NodeFS.writeFileSync(NodePath.join(files, "src", "tool.sh"), "#!/bin/sh\n");
      NodeFS.writeFileSync(NodePath.join(entry, "index"), "");
      if (fallsBack) fake.failDeletes();

      yield* volume.removeDirectory(NodePath.join(root, "cache"));
      assert.isFalse(NodeFS.existsSync(NodePath.join(root, "cache")));
      assert.include(fake.commands(), `btrfs subvolume delete ${files}`);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("probes a volume once when several first uses arrive together", () =>
    Effect.gen(function* () {
      const root = yield* tempDirectory();
      const fake = yield* fakeBtrfs({
        directory: NodePath.join(root, "fake"),
        btrfs: "full",
        reflink: true,
      });
      const volumeOf = (yield* linuxCloner(fake))!;
      const volumes = yield* Effect.all(
        Array.from({ length: 5 }, () => volumeOf(root)),
        { concurrency: "unbounded" },
      );
      assert.isTrue(volumes.every((volume) => volume?.snapshots === true));
      assert.lengthOf(
        fake.commands().filter((command) => command.startsWith("btrfs subvolume create")),
        1,
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("clones again a minute after a tool failed during the probe", () =>
    Effect.gen(function* () {
      const root = yield* tempDirectory();
      const fake = yield* fakeBtrfs({
        directory: NodePath.join(root, "fake"),
        btrfs: "full",
        reflink: false,
      });
      const volumeOf = (yield* linuxCloner(fake))!;
      fake.setBroken(true);
      assert.isUndefined(yield* volumeOf(root));
      fake.setBroken(false);
      yield* TestClock.adjust("59 seconds");
      assert.isUndefined(yield* volumeOf(root));
      yield* TestClock.adjust("1 second");
      assert.isTrue((yield* volumeOf(root))?.snapshots);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // A snapshot that ignores SIGTERM for `seconds`, interrupted once it has started.
  const interruptSlowSnapshot = Effect.fn(function* (seconds: number) {
    const root = yield* tempDirectory();
    const fake = yield* fakeBtrfs({
      directory: NodePath.join(root, "fake"),
      btrfs: "full",
      reflink: true,
    });
    const volume = (yield* (yield* linuxCloner(fake))!(root))!;
    const [source, destination] = [NodePath.join(root, "files"), NodePath.join(root, "copy")];
    yield* volume.makeDirectory(source);
    fake.slowSnapshots(seconds);
    const cloning = yield* volume.clone(source, destination).pipe(Effect.forkChild);
    yield* fake.until(() =>
      fake.commands().includes(`btrfs subvolume snapshot ${source} ${destination}`),
    );
    yield* Fiber.interrupt(cloning);
    return { fake, destination };
  });

  it.effect("an interrupted snapshot returns only once the command has exited", () =>
    Effect.gen(function* () {
      const { fake, destination } = yield* interruptSlowSnapshot(0.5);
      assert.deepStrictEqual(fake.slowRunning(), []);
      assert.include(fake.snapshotted(), destination);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // Live: the grace period before SIGKILL passes in real time.
  it.live("kills an interrupted snapshot that keeps ignoring SIGTERM", () =>
    Effect.gen(function* () {
      const { fake, destination } = yield* interruptSlowSnapshot(30);
      assert.deepStrictEqual(fake.slowRunning(), []);
      assert.notInclude(fake.snapshotted(), destination);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

// Set to a folder on a Btrfs volume mounted with `user_subvol_rm_allowed`.
const btrfsDir = process.env.T3_BTRFS_TEST_DIR;

describe.skipIf(btrfsDir === undefined)("CheckoutCloner on a real Btrfs volume", () => {
  it.effect("snapshots a subvolume and deletes it at once", () =>
    Effect.gen(function* () {
      const root = yield* tempDirectory(btrfsDir);
      const volume = (yield* (yield* CheckoutCloner.CheckoutCloner.pipe(
        Effect.provide(CheckoutCloner.layer),
      ))!(root))!;
      assert.isTrue(volume.snapshots);

      const files = NodePath.join(root, "files");
      yield* volume.makeDirectory(files);
      NodeFS.writeFileSync(NodePath.join(files, "README.md"), "# test\n");
      NodeFS.writeFileSync(NodePath.join(files, "tool.sh"), "#!/bin/sh\n", { mode: 0o755 });
      NodeFS.symlinkSync("README.md", NodePath.join(files, "link"));
      const copy = NodePath.join(root, "copy");
      yield* volume.clone(files, copy);

      for (const name of ["README.md", "tool.sh", "link"]) {
        const [original, cloned] = [files, copy].map((folder) =>
          NodeFS.lstatSync(NodePath.join(folder, name), { bigint: true }),
        );
        assert.equal(cloned!.mtimeNs, original!.mtimeNs);
        assert.equal(cloned!.mode, original!.mode);
        assert.equal(cloned!.size, original!.size);
      }
      assert.equal(NodeFS.lstatSync(copy, { bigint: true }).ino, 256n);
      assert.notEqual(NodeFS.lstatSync(copy).dev, NodeFS.lstatSync(files).dev);
      NodeFS.writeFileSync(NodePath.join(copy, "README.md"), "changed\n");
      assert.equal(NodeFS.readFileSync(NodePath.join(files, "README.md"), "utf8"), "# test\n");

      yield* volume.removeDirectory(copy);
      assert.isFalse(NodeFS.existsSync(copy));
      assert.isTrue(yield* CheckoutCloner.removeSubvolume(files));
      assert.isFalse(NodeFS.existsSync(files));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
