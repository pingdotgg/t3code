import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { VcsCheckpointStorageError, VcsProcessExitError } from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ServerConfig from "../config.ts";
import * as CheckpointShadowRepo from "./checkpointShadowRepo.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import * as VcsDriver from "./VcsDriver.ts";
import * as VcsProcess from "./VcsProcess.ts";

const layer = GitVcsDriver.layerVcs.pipe(
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-checkpoint-shadow-repo-" }),
  ),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

type Execute = VcsDriver.VcsDriver["Service"]["execute"];

const subcommandOf = (args: ReadonlyArray<string>) => {
  const rest = args.filter((arg) => !arg.startsWith("--git-dir="));
  let index = 0;
  while (rest[index] === "-c") index += 2;
  return rest[index];
};

const isFullListing = (args: ReadonlyArray<string>) =>
  subcommandOf(args) === "rev-list" &&
  args.includes("--objects") &&
  !args.some((arg) => arg.startsWith("^"));

const makeFixture = Effect.fn("makeFixture")(function* (
  options: { readonly files?: number; readonly cloneArgs?: ReadonlyArray<string> } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const driver = yield* VcsDriver.VcsDriver;
  const platform = yield* HostProcess.Platform;
  const scope = yield* Effect.scope;
  const sandbox = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-shadow-repo-" }),
  );
  const git = (
    cwd: string,
    args: ReadonlyArray<string>,
    input: { readonly stdin?: string; readonly env?: NodeJS.ProcessEnv } = {},
  ) => driver.execute({ operation: "checkpoint-shadow-repo-test", cwd, args, ...input });
  const stdout = (cwd: string, args: ReadonlyArray<string>) =>
    git(cwd, args).pipe(Effect.map((result) => result.stdout.trim()));

  const upstream = path.join(sandbox, "upstream");
  yield* git(sandbox, ["init", "--quiet", "-b", "main", upstream]);
  yield* git(upstream, ["config", "user.name", "Test"]);
  yield* git(upstream, ["config", "user.email", "test@test.com"]);
  yield* git(upstream, ["config", "uploadpack.allowFilter", "true"]);
  yield* fs.makeDirectory(path.join(upstream, "src"));
  for (let file = 0; file < (options.files ?? 3); file++) {
    yield* fs.writeFileString(path.join(upstream, "src", `${file}.txt`), `file ${file}\n`);
  }
  yield* git(upstream, ["add", "."]);
  yield* git(upstream, ["commit", "--quiet", "-m", "initial"]);
  const source = options.cloneArgs === undefined ? upstream : path.join(sandbox, "source");
  if (options.cloneArgs !== undefined) {
    yield* git(sandbox, ["clone", "--quiet", ...options.cloneArgs, `file://${upstream}`, source]);
    yield* git(source, ["config", "user.name", "Test"]);
    yield* git(source, ["config", "user.email", "test@test.com"]);
  }
  const commit = Effect.fn("commit")(function* (name: string) {
    yield* fs.writeFileString(path.join(source, `${name}.txt`), `${name}\n`);
    yield* git(source, ["add", `${name}.txt`]);
    yield* git(source, ["commit", "--quiet", "-m", name]);
    return yield* stdout(source, ["rev-parse", "HEAD"]);
  });

  const shadow = yield* CheckpointShadowRepo.shadowRepoFor(
    yield* Digest.Digest,
    path,
    path.join(sandbox, "shadows"),
    path.join(source, ".git"),
  );
  const inShadow = (args: ReadonlyArray<string>) =>
    git(shadow.repoDir, [...CheckpointShadowRepo.gitDirArgs(shadow.repoDir), ...args]);
  const holds = (oid: string) =>
    driver
      .execute({
        operation: "checkpoint-shadow-repo-test",
        cwd: shadow.repoDir,
        args: [...CheckpointShadowRepo.gitDirArgs(shadow.repoDir), "cat-file", "-e", oid],
        env: { GIT_NO_LAZY_FETCH: "1" },
        allowNonZeroExit: true,
      })
      .pipe(Effect.map((result) => result.exitCode === 0));
  const packFiles = fs
    .readDirectory(path.join(shadow.objectsDir, "pack"))
    .pipe(Effect.map((entries) => entries.toSorted()));
  const leftovers = Effect.gen(function* () {
    const staging = (yield* fs.readDirectory(shadow.objectsDir)).filter((entry) =>
      entry.startsWith(".t3-pack-"),
    );
    const temporary = (yield* packFiles).filter((entry) => entry.startsWith("tmp_"));
    return [...staging, ...temporary];
  });
  const verify = Effect.fn("verify")(function* (commits: ReadonlyArray<string>) {
    for (const [index, oid] of commits.entries()) {
      yield* inShadow(["update-ref", `refs/t3/checkpoints/test/${index}`, oid]);
    }
    const fsck = yield* inShadow(["fsck", "--full", "--strict", "--no-dangling"]);
    assert.strictEqual(fsck.exitCode, 0);
    assert.strictEqual(fsck.stderr, "");
  });
  const shadowRepos = (
    overrides: {
      readonly execute?: Execute;
      readonly fileSystem?: FileSystem.FileSystem;
      readonly scope?: Scope.Scope;
    } = {},
  ) =>
    CheckpointShadowRepo.make({
      execute: overrides.execute ?? driver.execute,
      fileSystem: overrides.fileSystem ?? fs,
      path,
      platform,
      durableWrite: [],
      scope: overrides.scope ?? scope,
    });
  return {
    fs,
    path,
    driver,
    source,
    shadow,
    commit,
    stdout,
    inShadow,
    holds,
    packFiles,
    leftovers,
    verify,
    shadowRepos,
  };
});

it.effect("strands no temporary pack when a copy is interrupted while packing", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture();
    const first = yield* f.commit("first");
    const repos = f.shadowRepos();
    yield* repos.ensure(f.shadow, f.source, "test");
    yield* repos.materialize(f.shadow, first, "test");
    const published = yield* f.packFiles;

    const packing = yield* Deferred.make<string>();
    const seeding = yield* Scope.make();
    const blocked = f.shadowRepos({
      scope: seeding,
      execute: (input) => {
        if (subcommandOf(input.args) !== "pack-objects") return f.driver.execute(input);
        const staging = f.path.dirname(input.args.at(-1)!);
        const stranded = f.path.join(staging, "tmp_pack_killed");
        return f.fs
          .writeFileString(stranded, "half a pack")
          .pipe(
            Effect.andThen(f.fs.chmod(stranded, 0o444)),
            Effect.orDie,
            Effect.andThen(Deferred.succeed(packing, staging)),
            Effect.andThen(Effect.never),
          );
      },
    });
    const second = yield* f.commit("second");
    const copying = yield* blocked
      .materialize(f.shadow, second, "test")
      .pipe(Effect.forkChild({ startImmediately: true }));
    const staging = yield* Deferred.await(packing);
    assert.strictEqual(f.path.dirname(staging), f.shadow.objectsDir);
    assert.match(f.path.basename(staging), /^\.t3-pack-/);
    yield* Scope.close(seeding, Exit.void);
    assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(copying)));

    assert.deepStrictEqual(yield* f.leftovers, []);
    assert.deepStrictEqual(yield* f.packFiles, published);
    yield* repos.materialize(f.shadow, second, "test");
    yield* f.verify([first, second]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect.each(["files", "reftable"] as const)(
  "seeds a cold %s shadow once for concurrent callers and finishes after the first gives up",
  (refFormat) =>
    Effect.gen(function* () {
      const f = yield* makeFixture({ files: 40 });
      yield* f.fs.makeDirectory(f.path.dirname(f.shadow.repoDir));
      yield* f.driver.execute({
        operation: "checkpoint-shadow-repo-test",
        cwd: f.path.dirname(f.shadow.repoDir),
        args: [
          "init",
          "--bare",
          "--quiet",
          "--template=",
          `--ref-format=${refFormat}`,
          f.shadow.repoDir,
        ],
      });
      const checkpoints = [
        yield* f.commit("one"),
        yield* f.commit("two"),
        yield* f.commit("three"),
      ];
      const [one, two, three] = checkpoints as [string, string, string];

      const seedPacking = yield* Deferred.make<void>();
      const releaseSeed = yield* Deferred.make<void>();
      const secondReadLineage = yield* Deferred.make<void>();
      const packed: Array<number> = [];
      let fullListings = 0;
      let lookups = 0;
      let lineages = 0;
      const execute: Execute = (input) =>
        Effect.gen(function* () {
          const command = subcommandOf(input.args);
          if (isFullListing(input.args)) fullListings++;
          if (command === "pack-objects") {
            packed.push((input.stdin ?? "").split("\n").filter(Boolean).length);
            if (packed.length === 1) {
              yield* Deferred.succeed(seedPacking, undefined);
              yield* Deferred.await(releaseSeed);
            }
          }
          if (command === "for-each-ref") lookups++;
          const result = yield* f.driver.execute(input);
          if (command === "rev-list" && input.args.includes("--no-walk=unsorted")) {
            if (++lineages === 2) yield* Deferred.succeed(secondReadLineage, undefined);
          }
          return result;
        });
      const scope = yield* Scope.make();
      const repos = f.shadowRepos({ execute, scope });
      yield* repos.ensure(f.shadow, f.source, "test");

      const first = yield* repos
        .materialize(f.shadow, one, "test")
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(seedPacking);
      const second = yield* repos
        .materialize(f.shadow, two, "test")
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(secondReadLineage);
      yield* Fiber.interrupt(first);
      assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(first)));
      assert.deepStrictEqual(packed.length, 1);

      yield* Deferred.succeed(releaseSeed, undefined);
      yield* Fiber.join(second);
      yield* repos.materialize(f.shadow, three, "test");

      assert.isTrue(yield* f.holds(one));
      assert.strictEqual(fullListings, 1);
      assert.strictEqual(lookups, 1);
      assert.isAtLeast(packed[0]!, 40);
      assert.deepStrictEqual(packed.slice(1), [3, 3]);
      assert.deepStrictEqual(yield* f.leftovers, []);
      yield* f.verify(checkpoints);
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("copies onto a cold seed that finished while another caller looked up checkpoints", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture();
    const lookedUp = yield* Deferred.make<void>();
    const releaseLookup = yield* Deferred.make<void>();
    let fullListings = 0;
    let lookups = 0;
    const repos = f.shadowRepos({
      execute: (input) =>
        Effect.gen(function* () {
          if (isFullListing(input.args)) fullListings++;
          const result = yield* f.driver.execute(input);
          if (subcommandOf(input.args) === "for-each-ref" && ++lookups === 1) {
            yield* Deferred.succeed(lookedUp, undefined);
            yield* Deferred.await(releaseLookup);
          }
          return result;
        }),
    });
    yield* repos.ensure(f.shadow, f.source, "test");
    const one = yield* f.commit("one");
    const two = yield* f.commit("two");

    const late = yield* repos
      .materialize(f.shadow, two, "test")
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(lookedUp);
    yield* repos.materialize(f.shadow, one, "test");
    yield* Deferred.succeed(releaseLookup, undefined);
    yield* Fiber.join(late);

    assert.strictEqual(lookups, 2);
    assert.strictEqual(fullListings, 1);
    yield* f.verify([one, two]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("seeds a cold shadow once when the scheduler yields between every operation", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture();
    const processBudget = yield* Scheduler.MaxOpsBeforeYield;
    const bothLookedUp = yield* Deferred.make<void>();
    let fullListings = 0;
    let lookups = 0;
    const repos = f.shadowRepos({
      execute: (input) =>
        Effect.gen(function* () {
          if (isFullListing(input.args)) fullListings++;
          const result = yield* f.driver
            .execute(input)
            .pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, processBudget));
          if (subcommandOf(input.args) === "for-each-ref") {
            if (++lookups === 2) yield* Deferred.succeed(bothLookedUp, undefined);
            yield* Deferred.await(bothLookedUp);
          }
          return result;
        }),
    });
    yield* repos.ensure(f.shadow, f.source, "test");
    const one = yield* f.commit("one");
    const two = yield* f.commit("two");

    yield* Effect.forEach([one, two], (commit) => repos.materialize(f.shadow, commit, "test"), {
      concurrency: "unbounded",
      discard: true,
    }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1));

    assert.strictEqual(lookups, 2);
    assert.strictEqual(fullListings, 1);
    yield* f.verify([one, two]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect.each(["the shadow", "the shadow and its repository"] as const)(
  "copies from scratch once when the tree it last copied was pruned from %s",
  (prunedFrom) =>
    Effect.gen(function* () {
      const f = yield* makeFixture();
      let fullListings = 0;
      let lookups = 0;
      const repos = f.shadowRepos({
        execute: (input) =>
          Effect.suspend(() => {
            const command = subcommandOf(input.args);
            if (command === "for-each-ref") lookups++;
            if (isFullListing(input.args)) fullListings++;
            return f.driver.execute(input);
          }),
      });
      yield* repos.ensure(f.shadow, f.source, "test");
      const pruned = yield* f.commit("pruned");
      const prunedTree = yield* f.stdout(f.source, ["rev-parse", `${pruned}^{tree}`]);
      yield* repos.materialize(f.shadow, pruned, "test");
      if (prunedFrom === "the shadow and its repository") {
        yield* f.stdout(f.source, ["reset", "--quiet", "--hard", "HEAD~1"]);
        yield* f.stdout(f.source, ["reflog", "expire", "--expire=now", "--all"]);
        yield* f.stdout(f.source, ["gc", "--quiet", "--prune=now"]);
      }
      yield* f.inShadow(["gc", "--quiet", "--prune=now"]);
      assert.isFalse(yield* f.holds(prunedTree));

      const next = yield* f.commit("next");
      yield* repos.materialize(f.shadow, next, "test");
      const after = yield* f.commit("after");
      yield* repos.materialize(f.shadow, after, "test");

      assert.strictEqual(fullListings, 2);
      assert.strictEqual(lookups, 2);
      yield* f.verify([next, after]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("copies onto the newest checkpoint's tree when the tree it last copied was pruned", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture();
    let fullListings = 0;
    const packed: Array<number> = [];
    const repos = f.shadowRepos({
      execute: (input) =>
        Effect.suspend(() => {
          const command = subcommandOf(input.args);
          if (isFullListing(input.args)) fullListings++;
          if (command === "pack-objects") {
            packed.push((input.stdin ?? "").split("\n").filter(Boolean).length);
          }
          return f.driver.execute(input);
        }),
    });
    yield* repos.ensure(f.shadow, f.source, "test");
    const kept = yield* f.commit("kept");
    yield* repos.materialize(f.shadow, kept, "test");
    yield* f.inShadow(["update-ref", "refs/t3/checkpoints/test/kept", kept]);
    const pruned = yield* f.commit("pruned");
    const prunedTree = yield* f.stdout(f.source, ["rev-parse", `${pruned}^{tree}`]);
    yield* repos.materialize(f.shadow, pruned, "test");
    yield* f.inShadow(["gc", "--quiet", "--prune=now"]);
    assert.isFalse(yield* f.holds(prunedTree));

    const next = yield* f.commit("next");
    yield* repos.materialize(f.shadow, next, "test");

    assert.strictEqual(fullListings, 1);
    assert.deepStrictEqual(packed.slice(2), [6]);
    yield* f.verify([kept, next]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("fails a cold copy whose object listing fails and keeps nothing from it", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture();
    let breakListing = true;
    const listings: Array<"full" | "onto"> = [];
    const repos = f.shadowRepos({
      execute: (input) => {
        if (subcommandOf(input.args) !== "rev-list" || !input.args.includes("--objects")) {
          return f.driver.execute(input);
        }
        const onto = input.args.some((arg) => arg.startsWith("^"));
        listings.push(onto ? "onto" : "full");
        return f.driver.execute(
          breakListing && !onto ? { ...input, args: [...input.args, "0".repeat(40)] } : input,
        );
      },
    });
    yield* repos.ensure(f.shadow, f.source, "test");
    const first = yield* f.commit("first");

    const error = yield* Effect.flip(repos.materialize(f.shadow, first, "test"));
    assert.instanceOf(error, VcsCheckpointStorageError);
    assert.strictEqual(error.stage, "publish");
    assert.instanceOf(error.cause, VcsProcessExitError);
    assert.isFalse(yield* f.holds(first));

    breakListing = false;
    listings.length = 0;
    yield* repos.materialize(f.shadow, first, "test");
    assert.deepStrictEqual(listings, ["full"]);
    assert.deepStrictEqual(yield* f.leftovers, []);
    yield* f.verify([first]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("interrupts cold copies once the scope that runs them is closed", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture();
    const commands: Array<string | undefined> = [];
    const scope = yield* Scope.make();
    yield* Scope.close(scope, Exit.void);
    const repos = f.shadowRepos({
      scope,
      execute: (input) => {
        commands.push(subcommandOf(input.args));
        return f.driver.execute(input);
      },
    });
    yield* repos.ensure(f.shadow, f.source, "test");
    const first = yield* f.commit("first");

    const exits = yield* Effect.forEach([first, first], (commit) =>
      Effect.exit(repos.materialize(f.shadow, commit, "test")),
    );
    assert.isTrue(exits.every(Exit.hasInterrupts));
    assert.notInclude(commands, "pack-objects");
    assert.isFalse(yield* f.holds(first));
    assert.deepStrictEqual(yield* f.leftovers, []);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect.each(["alone", "beside an ordinary pack of the same objects"] as const)(
  "publishes a promisor pack's marker, then its data, then its index (%s)",
  (twin) =>
    Effect.gen(function* () {
      const f = yield* makeFixture({ cloneArgs: ["--filter=blob:none", "--no-checkout"] });
      const packDir = f.path.join(f.shadow.objectsDir, "pack");
      const published: Array<string> = [];
      const recording: FileSystem.FileSystem = {
        ...f.fs,
        link: (from, to) => {
          if (f.path.dirname(to) === packDir) published.push(f.path.basename(to));
          return f.fs.link(from, to);
        },
        rename: (from, to) => {
          if (f.path.dirname(to) === packDir) published.push(f.path.basename(to));
          return f.fs.rename(from, to);
        },
      };
      const twins = new Map<string, Option.Option<bigint>>();
      const repos = f.shadowRepos({
        fileSystem: recording,
        execute: (input) =>
          subcommandOf(input.args) !== "pack-objects" || twin === "alone"
            ? f.driver.execute(input)
            : f.driver
                .execute({
                  ...input,
                  args: [...input.args.slice(0, -1), f.path.join(packDir, "pack")],
                })
                .pipe(
                  Effect.tap((result) =>
                    f.fs.stat(f.path.join(packDir, `pack-${result.stdout.trim()}.pack`)).pipe(
                      Effect.map((info) => twins.set(result.stdout.trim(), info.ino)),
                      Effect.orDie,
                    ),
                  ),
                  Effect.andThen(f.driver.execute(input)),
                ),
      });
      yield* repos.ensure(f.shadow, f.source, "test");
      const head = yield* f.stdout(f.source, ["rev-parse", "HEAD"]);
      yield* repos.materialize(f.shadow, head, "test");

      const files = yield* f.packFiles;
      const markers = files.filter((file) => file.endsWith(".promisor"));
      assert.strictEqual(markers.length, 1);
      const name = markers[0]!.slice(0, -".promisor".length);
      assert.deepStrictEqual(
        published.filter((file) => file.startsWith(`${name}.`)),
        [".promisor", ".pack", ".rev", ".idx"]
          .map((extension) => `${name}${extension}`)
          .filter((file) => files.includes(file)),
      );
      for (const [hash, ino] of twins) {
        const info = yield* f.fs.stat(f.path.join(packDir, `pack-${hash}.pack`));
        assert.deepStrictEqual(info.ino, ino);
      }
      assert.strictEqual(twins.size, twin === "alone" ? 0 : 2);
      assert.deepStrictEqual(yield* f.leftovers, []);
      yield* f.verify([head]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("copies a partial clone's tree again once the shadow released its promisor packs", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture({ cloneArgs: ["--filter=blob:none", "--no-checkout"] });
    const repos = f.shadowRepos();
    yield* repos.ensure(f.shadow, f.source, "test");
    const head = yield* f.stdout(f.source, ["rev-parse", "HEAD"]);
    yield* repos.materialize(f.shadow, head, "test");
    yield* f.verify([head]);

    yield* f.inShadow(["update-ref", "-d", "refs/t3/checkpoints/test/0"]);
    for (const file of yield* f.packFiles) {
      if (file.endsWith(".promisor")) {
        yield* f.fs.remove(f.path.join(f.shadow.objectsDir, "pack", file));
      }
    }
    yield* f.inShadow(["gc", "--auto", "--quiet"]);

    yield* repos.materialize(f.shadow, head, "test");
    yield* f.verify([head]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
