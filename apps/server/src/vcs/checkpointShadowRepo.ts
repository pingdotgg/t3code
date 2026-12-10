import { VcsCheckpointStorageError, type VcsError } from "@t3tools/contracts";
import { quoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import * as Cause from "effect/Cause";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import { gitBool } from "./checkpointCaptureIndex.ts";
import type * as VcsDriver from "./VcsDriver.ts";

export interface CheckpointShadowRepo {
  readonly repoDir: string;
  readonly objectsDir: string;
  readonly commonObjectsDir: string;
}

const OBJECT_LIST_MAX_OUTPUT_BYTES = 256 * 1024 * 1024;
const PACK_OBJECTS_TIMEOUT_MS = 120_000;
// Git reports the empty tree present even when nothing stores it, so write it explicitly.
const EMPTY_TREES = new Set([
  "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
  "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321",
]);

type CopyError = VcsError | PlatformError.PlatformError;

export const shadowRepoFor = Effect.fnUntraced(function* (
  digest: Digest.Digest["Service"],
  path: Path.Path,
  reposDir: string,
  realCommonDir: string,
) {
  const name = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(realCommonDir));
  const repoDir = path.join(reposDir, `${name.slice(0, 16)}.git`);
  return {
    repoDir,
    objectsDir: path.join(repoDir, "objects"),
    commonObjectsDir: path.join(realCommonDir, "objects"),
  };
});

/** `safe.bareRepository=explicit` opens a bare repository only when it is named. */
export const gitDirArgs = (repoDir: string) => [`--git-dir=${repoDir}`];

/** Git splits the variable on the path-list separator, so every entry is quoted. */
export const alternateObjectDirectories = (
  directories: ReadonlyArray<string>,
  platform: NodeJS.Platform,
) =>
  directories
    .map((directory) => {
      const quoted = quoteGitPatchPath(directory);
      return quoted.startsWith('"') ? quoted : `"${quoted}"`;
    })
    .join(platform === "win32" ? ";" : ":");

export const sourceObjectsEnv = (
  repo: CheckpointShadowRepo,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv => ({
  GIT_OBJECT_DIRECTORY: repo.objectsDir,
  GIT_ALTERNATE_OBJECT_DIRECTORIES: alternateObjectDirectories([repo.commonObjectsDir], platform),
});

export const make = (options: {
  readonly execute: VcsDriver.VcsDriver["Service"]["execute"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly platform: NodeJS.Platform;
  readonly durableWrite: ReadonlyArray<string>;
  readonly scope: Scope.Scope;
}) => {
  const { execute, fileSystem, path, platform, durableWrite, scope } = options;
  const ready = new Set<string>();
  const partialClones = new Set<string>();
  const partialSources = new Map<string, boolean>();
  const locks = new Map<string, Semaphore.Semaphore>();
  const seededTrees = new Map<string, string>();
  const coldSeeds = new Map<string, Deferred.Deferred<string, CopyError>>();

  const renameUnlessPresent = (from: string, to: string) =>
    fileSystem
      .rename(from, to)
      .pipe(
        Effect.catch((cause) =>
          Effect.flatMap(fileSystem.exists(path.join(to, "HEAD")), (exists) =>
            exists ? Effect.void : Effect.fail(cause),
          ),
        ),
      );

  const createAtomically = Effect.fnUntraced(function* (
    repo: CheckpointShadowRepo,
    objectFormat: string | undefined,
    operation: string,
  ) {
    const reposDir = path.dirname(repo.repoDir);
    yield* fileSystem.makeDirectory(reposDir, { recursive: true });
    const staging = yield* fileSystem.makeTempDirectory({ directory: reposDir, prefix: ".init-" });
    yield* Effect.gen(function* () {
      yield* execute({
        operation,
        cwd: staging,
        args: [
          "init",
          "--bare",
          "--quiet",
          "--template=",
          ...(objectFormat === undefined ? [] : [`--object-format=${objectFormat}`]),
        ],
      });
      yield* renameUnlessPresent(staging, repo.repoDir);
    }).pipe(
      Effect.ensuring(
        fileSystem.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore),
      ),
    );
  });

  const initialize = Effect.fnUntraced(function* (
    repo: CheckpointShadowRepo,
    cwd: string,
    operation: string,
  ) {
    if (yield* fileSystem.exists(path.join(repo.repoDir, "HEAD"))) return;
    const format = yield* execute({
      operation,
      cwd,
      args: ["rev-parse", "--show-object-format"],
      allowNonZeroExit: true,
    });
    // An older Git echoes the unknown option and only writes SHA-1.
    const objectFormat =
      format.exitCode === 0 ? /^(sha1|sha256)$/.exec(format.stdout.trim())?.[1] : undefined;
    yield* createAtomically(repo, objectFormat, operation);
  });

  const once = <E>(done: Set<string>, repoDir: string, effect: Effect.Effect<void, E>) =>
    Effect.suspend(() => {
      if (done.has(repoDir)) return Effect.void;
      let lock = locks.get(repoDir);
      if (lock === undefined) {
        lock = Semaphore.makeUnsafe(1);
        locks.set(repoDir, lock);
      }
      return lock.withPermits(1)(
        Effect.suspend(() =>
          done.has(repoDir)
            ? Effect.void
            : effect.pipe(Effect.tap(() => Effect.sync(() => done.add(repoDir)))),
        ),
      );
    });

  const ensure = (repo: CheckpointShadowRepo, cwd: string, operation: string) =>
    once(ready, repo.repoDir, initialize(repo, cwd, operation)).pipe(
      Effect.mapError(
        (cause) => new VcsCheckpointStorageError({ operation, cwd, stage: "isolate", cause }),
      ),
    );

  // Git tolerates a missing object only when a promisor pack names it and a promisor remote exists.
  const markPartialClone = (repo: CheckpointShadowRepo, operation: string) =>
    once(
      partialClones,
      repo.repoDir,
      Effect.forEach(
        [
          ["core.repositoryformatversion", "1"],
          ["extensions.partialclone", "origin"],
          // Bare repositories write bitmaps on `git gc`, which need every object present.
          ["repack.writeBitmaps", "false"],
        ] as const,
        ([key, value]) =>
          execute({
            operation,
            cwd: repo.repoDir,
            args: [...gitDirArgs(repo.repoDir), "config", key, value],
          }),
        { discard: true },
      ),
    );

  // Git's own writers of `shallow`, such as `git gc` in the shadow, take the same lock.
  const addShallow = Effect.fnUntraced(function* (
    repo: CheckpointShadowRepo,
    commits: ReadonlyArray<string>,
  ) {
    const shallow = path.join(repo.repoDir, "shallow");
    const lock = `${shallow}.lock`;
    const readShallow = fileSystem.readFileString(shallow).pipe(
      Effect.catchIf(
        (cause) => cause.reason._tag === "NotFound",
        () => Effect.succeed(""),
      ),
      Effect.map((text) => new Set(text.split("\n").filter((line) => line !== ""))),
    );
    const current = yield* readShallow;
    if (commits.every((commit) => current.has(commit))) return;
    let locked = false;
    yield* Effect.gen(function* () {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const file = yield* fileSystem.open(lock, { flag: "wx" }).pipe(
            Effect.retry({
              while: (cause) => cause.reason._tag === "AlreadyExists",
              times: 50,
              schedule: Schedule.spaced("20 millis"),
            }),
          );
          locked = true;
          const merged = yield* readShallow;
          for (const commit of commits) merged.add(commit);
          yield* file.writeAll(
            new TextEncoder().encode(
              [...merged]
                .toSorted()
                .map((commit) => `${commit}\n`)
                .join(""),
            ),
          );
          yield* file.sync;
        }),
      );
      yield* fileSystem.rename(lock, shallow);
      locked = false;
    }).pipe(
      Effect.onError(() =>
        locked ? fileSystem.remove(lock, { force: true }).pipe(Effect.ignore) : Effect.void,
      ),
    );
  });

  const publish = (from: string, to: string) =>
    fileSystem.link(from, to).pipe(
      Effect.catchIf(
        (cause) => cause.reason._tag === "PermissionDenied" || cause.reason._tag === "Unknown",
        () =>
          Effect.flatMap(fileSystem.exists(to), (exists) =>
            exists ? Effect.void : fileSystem.rename(from, to),
          ),
      ),
      Effect.catchIf(
        (cause) => cause.reason._tag === "AlreadyExists",
        () => Effect.void,
      ),
    );

  const seedOnce = Effect.fnUntraced(function* (
    repoDir: string,
    tree: string,
    seed: Effect.Effect<void, CopyError>,
    cacheTree: boolean,
  ) {
    while (true) {
      const claim = yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const active = coldSeeds.get(repoDir);
          if (active !== undefined) return { _tag: "wait", done: active } as const;
          const base = cacheTree ? seededTrees.get(repoDir) : undefined;
          if (base !== undefined) return { _tag: "cached", base } as const;
          const done = Deferred.makeUnsafe<string, CopyError>();
          coldSeeds.set(repoDir, done);
          const fiber = yield* Effect.forkIn(Effect.as(seed, tree), scope).pipe(
            Effect.onError((cause) =>
              Effect.sync(() => {
                if (coldSeeds.get(repoDir) === done) coldSeeds.delete(repoDir);
                Deferred.doneUnsafe(done, Effect.failCause(cause));
              }),
            ),
          );
          fiber.addObserver((exit) => {
            if (cacheTree && Exit.isSuccess(exit)) seededTrees.set(repoDir, tree);
            if (coldSeeds.get(repoDir) === done) coldSeeds.delete(repoDir);
            Deferred.doneUnsafe(done, exit);
          });
          return { _tag: "lead", done } as const;
        }),
      );
      if (claim._tag === "cached") return { _tag: "waited", base: claim.base } as const;
      if (claim._tag === "lead") {
        yield* Deferred.await(claim.done);
        return { _tag: "seeded" } as const;
      }
      const exit = yield* Effect.exit(Deferred.await(claim.done));
      if (Exit.isSuccess(exit)) return { _tag: "waited", base: exit.value } as const;
      if (Cause.hasInterruptsOnly(exit.cause)) return yield* Effect.failCause(exit.cause);
    }
  });

  // Only a partial clone may lack objects its own trees name; anywhere else that is corruption.
  const isPartialClone = Effect.fnUntraced(function* (
    repo: CheckpointShadowRepo,
    operation: string,
  ) {
    const known = partialSources.get(repo.repoDir);
    if (known !== undefined) return known;
    const config = yield* execute({
      operation,
      cwd: repo.repoDir,
      args: [
        ...gitDirArgs(path.dirname(repo.commonObjectsDir)),
        "config",
        "-z",
        "--get-regexp",
        "^(extensions\\.partialclone|remote\\..+\\.promisor)$",
      ],
      allowNonZeroExit: true,
    });
    const partial = config.stdout.split("\0").some((record) => {
      const newline = record.indexOf("\n");
      const key = newline === -1 ? record : record.slice(0, newline);
      const value = newline === -1 ? null : record.slice(newline + 1);
      return key === "extensions.partialclone" ? Boolean(value) : key !== "" && gitBool(value);
    });
    partialSources.set(repo.repoDir, partial);
    return partial;
  });

  /**
   * Copies everything a checkpoint commit needs to be read on its own into the shadow: the commit,
   * its parents, and their trees. A parent whose own parents stay behind becomes a shallow
   * boundary, so `git gc` and `git fsck` in the shadow stop there.
   */
  const materialize = Effect.fnUntraced(
    function* (repo: CheckpointShadowRepo, commit: string, operation: string) {
      const borrowing = sourceObjectsEnv(repo, platform);
      const run = (
        args: ReadonlyArray<string>,
        input: Omit<Parameters<typeof execute>[0], "operation" | "cwd" | "args"> = {},
      ) =>
        execute({
          operation,
          cwd: repo.repoDir,
          args: [...gitDirArgs(repo.repoDir), ...args],
          ...input,
        });
      const pack = (objects: Iterable<string>, promisor = false) =>
        Effect.acquireUseRelease(
          fileSystem.makeTempDirectory({ directory: repo.objectsDir, prefix: ".t3-pack-" }),
          Effect.fnUntraced(function* (staging) {
            const hash = (yield* run(
              [
                ...durableWrite,
                "-c",
                "pack.compression=1",
                "pack-objects",
                "--window=0",
                "--depth=0",
                "-q",
                path.join(staging, "pack"),
              ],
              {
                env: borrowing,
                stdin: `${[...objects].join("\n")}\n`,
                timeoutMs: PACK_OBJECTS_TIMEOUT_MS,
              },
            )).stdout.trim();
            if (hash === "") return;
            const name = `pack-${hash}`;
            if (promisor) {
              yield* Effect.scoped(
                Effect.flatMap(
                  fileSystem.open(path.join(staging, `${name}.promisor`), { flag: "w" }),
                  (file) => file.sync,
                ),
              );
            }
            const written = new Set(yield* fileSystem.readDirectory(staging));
            const packDir = path.join(repo.objectsDir, "pack");
            yield* fileSystem.makeDirectory(packDir, { recursive: true });
            yield* Effect.forEach(
              [".promisor", ".pack", ".rev", ".idx"]
                .map((extension) => `${name}${extension}`)
                .filter((file) => written.has(file)),
              (file) => publish(path.join(staging, file), path.join(packDir, file)),
              { discard: true },
            ).pipe(Effect.uninterruptible);
          }),
          (staging) =>
            fileSystem.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore),
        );
      const listObjects = (args: ReadonlyArray<string>, stdin: string, env = borrowing) =>
        run(args, {
          env,
          stdin,
          maxOutputBytes: OBJECT_LIST_MAX_OUTPUT_BYTES,
          outputMode: "error",
        }).pipe(Effect.map((result) => result.stdout));
      // Git keeps an object a promisor pack names only while some promisor pack holds it, so
      // the trees naming a never-fetched object take everything under them along. The rest stays
      // in ordinary packs, which `git gc` prunes once no checkpoint reaches it.
      const promisorObjects = Effect.fnUntraced(function* (
        candidates: ReadonlySet<string>,
        promised: ReadonlySet<string>,
      ) {
        const trees = (yield* listObjects(
          ["cat-file", "--batch-check=%(objecttype) %(objectname)"],
          `${[...candidates].join("\n")}\n`,
        ))
          .split("\n")
          .filter((line) => line.startsWith("tree "))
          .map((line) => line.slice("tree ".length));
        const empty = [...EMPTY_TREES].find((oid) => oid.length === trees[0]?.length);
        if (empty === undefined) return new Set<string>();
        // Each line diffs a tree against the empty one: its own entries, without reading below.
        const entries = yield* listObjects(
          ["diff-tree", "-z", "--stdin"],
          trees.map((tree) => `${empty} ${tree}\n`).join(""),
          { ...borrowing, GIT_NO_LAZY_FETCH: "1" },
        );
        const naming = new Set<string>();
        let tree = "";
        for (const [, header, entry] of entries.matchAll(
          /[0-9a-f]+ ([0-9a-f]+)\n|:\S+ \S+ \S+ (\S+) \S+\0[^\0]*\0/g,
        )) {
          if (header !== undefined) tree = header;
          else if (promised.has(entry!)) naming.add(tree);
        }
        if (naming.size === 0) return naming;
        return new Set(
          (yield* listObjects(
            ["rev-list", "--objects", "--missing=print", "--stdin"],
            `${[...naming].join("\n")}\n`,
          ))
            .split("\n")
            .filter((line) => line !== "" && !line.startsWith("?"))
            .map((line) => line.split(" ", 1)[0]!),
        );
      });
      const lineage = (yield* run(
        ["rev-list", "--no-walk=unsorted", "--format=%H %T %P", commit, `${commit}^@`],
        { env: borrowing },
      )).stdout
        .split("\n")
        .filter((line) => line !== "" && !line.startsWith("commit "))
        .map((line) => line.split(" ").filter((oid) => oid !== ""));
      const parentsOf = new Map(lineage.map(([oid = "", , ...parents]) => [oid, parents]));
      const [, tree = "", ...parents] = lineage[0] ?? [];
      const grandparents = new Set(parents.flatMap((parent) => parentsOf.get(parent) ?? []));

      const partialClone = yield* isPartialClone(repo, operation);
      const copy = Effect.fnUntraced(function* (base: string | undefined) {
        const listed = yield* run(
          [
            "rev-list",
            "--objects",
            ...(partialClone ? ["--missing=print"] : []),
            `${commit}^{tree}`,
            ...parents.map((parent) => `${parent}^{tree}`),
            ...(base === undefined ? [] : [`^${base}`]),
          ],
          {
            env: borrowing,
            allowNonZeroExit: base !== undefined,
            maxOutputBytes: OBJECT_LIST_MAX_OUTPUT_BYTES,
            outputMode: "error",
          },
        );
        if (listed.exitCode !== 0) return false;
        const candidates = new Set([commit, ...parents]);
        const promised = new Set<string>();
        for (const line of listed.stdout.split("\n")) {
          if (line.startsWith("?")) promised.add(line.slice(1));
          else if (line !== "") candidates.add(line.split(" ", 1)[0]!);
        }
        // Without alternates, so only objects the shadow holds itself count as present. A shadow
        // marked as a partial clone would otherwise try to fetch each absent one.
        const checked = yield* run(["cat-file", "--batch-check=%(objectname) %(objecttype)"], {
          env: { GIT_NO_LAZY_FETCH: "1" },
          stdin: `${[...candidates, ...grandparents, ...(base === undefined ? [] : [base])].join("\n")}\n`,
          maxOutputBytes: OBJECT_LIST_MAX_OUTPUT_BYTES,
          outputMode: "error",
        });
        const missing = new Set(
          checked.stdout
            .split("\n")
            .filter((line) => line.endsWith(" missing"))
            .map((line) => line.slice(0, -" missing".length)),
        );
        // Objects under a base the shadow does not hold itself may be missing too.
        if (base !== undefined && missing.has(base)) return false;
        if ([...candidates, base].some((oid) => oid !== undefined && EMPTY_TREES.has(oid))) {
          yield* run([...durableWrite, "hash-object", "-w", "-t", "tree", "--stdin"], {
            stdin: "",
          });
        }
        // A promisor pack takes these even when the shadow already holds them in an ordinary one.
        const promisor =
          promised.size === 0 ? new Set<string>() : yield* promisorObjects(candidates, promised);
        if (promisor.size > 0) {
          yield* markPartialClone(repo, operation);
          yield* pack(promisor, true);
        }
        const copied = [...candidates].filter((oid) => missing.has(oid) && !promisor.has(oid));
        if (copied.length > 0) yield* pack(copied);
        const boundary = parents.filter((parent) =>
          (parentsOf.get(parent) ?? []).some(
            (grandparent) => missing.has(grandparent) && !candidates.has(grandparent),
          ),
        );
        if (boundary.length > 0) yield* addShallow(repo, boundary);
        return true;
      });
      const copyFull = Effect.asVoid(copy(undefined));
      const copyOnto = (base: string) =>
        copy(base).pipe(
          Effect.tap((copied) =>
            Effect.sync(() => {
              if (copied && !partialClone) seededTrees.set(repo.repoDir, tree);
              else if (seededTrees.get(repo.repoDir) === base) seededTrees.delete(repo.repoDir);
            }),
          ),
        );
      const newestRefTree = run(
        ["for-each-ref", "--count=1", "--sort=-committerdate", "--format=%(tree)", "refs/t3/"],
        { allowNonZeroExit: true },
      ).pipe(
        Effect.map((newest) =>
          newest.exitCode === 0 && newest.stdout.trim() !== "" ? newest.stdout.trim() : undefined,
        ),
      );
      const cached = partialClone ? undefined : seededTrees.get(repo.repoDir);
      if (cached !== undefined && (yield* copyOnto(cached))) return;
      const refTree = coldSeeds.has(repo.repoDir) ? undefined : yield* newestRefTree;
      if (refTree !== undefined && refTree !== cached && (yield* copyOnto(refTree))) return;
      while (true) {
        const seeded = yield* seedOnce(repo.repoDir, tree, copyFull, !partialClone);
        if (seeded._tag === "seeded" || (yield* copyOnto(seeded.base))) return;
      }
    },
    (effect, repo, _commit, operation) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new VcsCheckpointStorageError({
              operation,
              cwd: repo.repoDir,
              stage: "publish",
              cause,
            }),
        ),
      ),
  );

  return { ensure, materialize };
};
