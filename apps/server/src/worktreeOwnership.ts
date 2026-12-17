import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";

import * as ServerConfig from "./config.ts";
import { parseGitfileTarget } from "./project/worktreeContainer.ts";

const markerName = "t3-worktree-owner";

export interface WorktreeOwnershipRecord {
  readonly raw: string;
  readonly commonDir: string;
}

function parseOwnershipRecord(raw: string): WorktreeOwnershipRecord | null {
  const separator = raw.indexOf("\0");
  if (separator <= 0) return null;
  return { raw, commonDir: raw.slice(0, separator) };
}

// Resolve as Git does, following symlinks in the nearest existing ancestor.
export const makeResolveWorktreeLocation = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolve = (target: string): Effect.Effect<string> =>
    fs.realPath(target).pipe(
      Effect.catch(() => {
        const parent = path.dirname(target);
        return parent === target
          ? Effect.succeed(target)
          : Effect.map(resolve(parent), (real) => path.join(real, path.basename(target)));
      }),
    );
  return resolve;
});

export const makeWorktreeOwnershipReader = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const resolveLocation = yield* makeResolveWorktreeLocation;

  const recordPath = Effect.fnUntraced(function* (worktreePath: string) {
    const parent = yield* resolveLocation(path.dirname(worktreePath));
    const location = path.join(parent, path.basename(worktreePath));
    const hash = yield* digest.digest(Digest.sha256, new TextEncoder().encode(location));
    return path.join(stateDir, "worktree-ownership", Hex.encode(hash));
  });

  const read = (worktreePath: string) =>
    typeof stateDir !== "string"
      ? Effect.succeed(null)
      : recordPath(worktreePath).pipe(
          Effect.flatMap((file) => fs.readFileString(file)),
          Effect.map(parseOwnershipRecord),
          Effect.orElseSucceed(() => null),
        );

  const resolveGitDirCommonDir = Effect.fnUntraced(function* (gitDir: string) {
    const common = (yield* fs
      .readFileString(path.join(gitDir, "commondir"))
      .pipe(Effect.orElseSucceed(() => ""))).trim();
    return common === "" ? gitDir : yield* resolveLocation(path.resolve(gitDir, common));
  });

  const isGitDir = Effect.fnUntraced(function* (dir: string) {
    const head = yield* fs.stat(path.join(dir, "HEAD")).pipe(Effect.option);
    if (Option.isNone(head) || head.value.type !== "File") return false;
    const commondir = yield* fs.stat(path.join(dir, "commondir")).pipe(Effect.option);
    if (Option.isSome(commondir) && commondir.value.type === "File") return true;
    const objects = yield* fs.stat(path.join(dir, "objects")).pipe(Effect.option);
    if (Option.isNone(objects) || objects.value.type !== "Directory") return false;
    const refs = yield* fs.stat(path.join(dir, "refs")).pipe(Effect.option);
    if (Option.isSome(refs) && refs.value.type === "Directory") return true;
    const reftable = yield* fs.stat(path.join(dir, "reftable")).pipe(Effect.option);
    return Option.isSome(reftable) && reftable.value.type === "Directory";
  });

  const resolveWorktreeGitDirs = Effect.fnUntraced(function* (worktreePath: string) {
    const pointer = yield* fs.readFileString(path.join(worktreePath, ".git")).pipe(
      Effect.map(parseGitfileTarget),
      Effect.orElseSucceed(() => undefined),
    );
    if (pointer === undefined) return null;
    const adminDir = yield* resolveLocation(path.resolve(worktreePath, pointer));
    const commonDir = yield* resolveGitDirCommonDir(adminDir);
    return { adminDir, commonDir };
  });

  const resolveRepositoryCommonDir = Effect.fnUntraced(function* (repositoryPath: string) {
    let cursor = yield* resolveLocation(path.resolve(repositoryPath));
    while (true) {
      const dotGit = path.join(cursor, ".git");
      const info = yield* fs.stat(dotGit).pipe(Effect.option);
      if (Option.isSome(info)) {
        if (info.value.type === "Directory") {
          return yield* resolveLocation(dotGit);
        }
        if (info.value.type === "File") {
          const dirs = yield* resolveWorktreeGitDirs(cursor);
          return dirs?.commonDir ?? null;
        }
        return null;
      }
      if (yield* isGitDir(cursor)) {
        return yield* resolveGitDirCommonDir(cursor);
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) return null;
      cursor = parent;
    }
  });

  return {
    recordPath,
    read,
    resolveWorktreeGitDirs,
    resolveRepositoryCommonDir,
    matches: Effect.fn("WorktreeOwnership.matches")(function* (
      worktreePath: string,
      adminDir: string,
    ) {
      const stored = yield* read(worktreePath);
      if (stored === null) return false;
      return (
        stored.raw ===
        (yield* fs
          .readFileString(path.join(adminDir, markerName))
          .pipe(Effect.orElseSucceed(() => null)))
      );
    }),
  };
});

export const makeWorktreeOwnership = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const reader = yield* makeWorktreeOwnershipReader;

  // The host record survives removal. The matching Git admin marker identifies this checkout
  // even when another worktree later reuses its path or branch.
  const record = Effect.fn("WorktreeOwnership.record")(function* (
    worktreePath: string,
    adminDir: string,
    commonDir: string,
  ) {
    if (typeof stateDir !== "string") return;
    const contents = `${commonDir}\0${yield* random.uuidV4()}`;
    yield* fs.writeFileString(path.join(adminDir, markerName), contents);
    yield* writeFileStringAtomically({
      filePath: yield* reader.recordPath(worktreePath),
      contents,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
  });

  const recordCheckout = Effect.fn("WorktreeOwnership.recordCheckout")(function* (
    worktreePath: string,
  ) {
    const dirs = yield* reader.resolveWorktreeGitDirs(worktreePath);
    if (dirs === null) return;
    yield* record(worktreePath, dirs.adminDir, dirs.commonDir);
  });

  const forget = Effect.fn("WorktreeOwnership.forget")(function* (worktreePath: string) {
    if (typeof stateDir !== "string") return;
    yield* fs.remove(yield* reader.recordPath(worktreePath), { force: true });
  });

  return {
    read: reader.read,
    matches: reader.matches,
    resolveRepositoryCommonDir: reader.resolveRepositoryCommonDir,
    record,
    recordCheckout,
    forget,
  };
});
