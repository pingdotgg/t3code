import { ReadingPathConflict, ReadingPathInvalid } from "@t3tools/contracts/pipelineReadingPath";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
export class ReadingPathSourceError extends Schema.TaggedError<ReadingPathSourceError>()(
  "ReadingPathSourceError",
  { code: Schema.Literals(["git", "github", "workspace", "limit"]), cause: Schema.Defect() },
) {}

interface Checkout {
  readonly cwd: string;
}

const objectId = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
export const GitObject = Schema.String.check(Schema.isPattern(objectId));
const maxFileBytes = 1024 * 1024;
const maxGitOutputBytes = 8 * 1024 * 1024;
const MAX_BLOB_CACHE_ENTRIES = 64;
const MAX_BLOB_CACHE_CHARS = 16_000_000;

export function restricted(relative: string) {
  if (relative.includes("\\") || relative.includes("\0")) return true;
  return relative
    .split("/")
    .some(
      (segment) =>
        !segment ||
        segment === "." ||
        segment === ".." ||
        /^(?:\.env(?:\.|$)|auth\.json$|\.npmrc$|.*\.(pem|key|p12)$|\.git$|\.ssh$|\.aws$|credentials(?:\.|$)|secrets(?:\.|$))/i.test(
          segment,
        ),
    );
}

function isSafeRefPath(refName: string) {
  return (
    refName.length > 0 &&
    !refName.startsWith("/") &&
    !refName.includes("\\") &&
    !refName.includes("\0") &&
    !refName.split("/").some((segment) => !segment || segment === "." || segment === "..")
  );
}

function findPackedRef(packedRefs: string, refName: string): string | null {
  const suffix = ` ${refName}`;
  for (const line of packedRefs.split("\n")) {
    if (!line || line[0] === "#" || line[0] === "^") continue;
    const trimmed = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (!trimmed.endsWith(suffix)) continue;
    const sha = trimmed.slice(0, trimmed.length - suffix.length);
    if (objectId.test(sha)) return sha;
  }
  return null;
}

export const makeGitSource = Effect.gen(function* () {
  const gitDriver = yield* GitVcsDriver.GitVcsDriver;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gitDirCache = new Map<string, { readonly gitDir: string; readonly commonDir: string }>();
  const realDirCache = new Map<string, boolean>();
  const blobCache = new Map<string, string>();
  let blobCacheChars = 0;

  const isCanonicalDir = Effect.fn("ReadingPath.isCanonicalDir")(function* (dir: string) {
    const cached = realDirCache.get(dir);
    if (cached !== undefined) return cached;
    const real = yield* fs.realPath(dir).pipe(Effect.orElseSucceed(() => null));
    const ok = real === dir;
    realDirCache.set(dir, ok);
    if (realDirCache.size > 256) realDirCache.delete(realDirCache.keys().next().value!);
    return ok;
  });

  const readTextOrNull = (filePath: string) =>
    fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => null));

  const resolveGitDirs = Effect.fn("ReadingPath.resolveGitDirs")(function* (cwd: string) {
    const cached = gitDirCache.get(cwd);
    if (cached) return cached;
    const dotGit = path.join(cwd, ".git");
    const stat = yield* fs.lstat(dotGit).pipe(Effect.orElseSucceed(() => null));
    if (!stat) return null;
    let gitDir: string;
    let commonDir: string;
    if (stat.type === "Directory") {
      gitDir = dotGit;
      commonDir = dotGit;
    } else if (stat.type === "File") {
      const pointer = yield* readTextOrNull(dotGit);
      const line = pointer?.split(/\r?\n/, 1)[0]?.trim() ?? "";
      if (!line.startsWith("gitdir:")) return null;
      gitDir = path.resolve(cwd, line.slice("gitdir:".length).trim());
      const commonRel = (yield* readTextOrNull(path.join(gitDir, "commondir")))?.trim();
      commonDir = commonRel ? path.resolve(gitDir, commonRel) : gitDir;
    } else {
      return null;
    }
    const resolved = { gitDir, commonDir };
    gitDirCache.set(cwd, resolved);
    if (gitDirCache.size > 64) gitDirCache.delete(gitDirCache.keys().next().value!);
    return resolved;
  });

  const resolveHeadFast = Effect.fn("ReadingPath.resolveHeadFast")(function* (cwd: string) {
    const dirs = yield* resolveGitDirs(cwd);
    if (!dirs) return undefined;
    const headRaw = (yield* readTextOrNull(path.join(dirs.gitDir, "HEAD")))?.trim();
    if (!headRaw) return undefined;
    if (objectId.test(headRaw)) return headRaw;
    if (!headRaw.startsWith("ref:")) return undefined;
    const refName = headRaw.slice(4).trim();
    if (!isSafeRefPath(refName)) return undefined;
    const looseLocal = (yield* readTextOrNull(path.join(dirs.gitDir, refName)))?.trim();
    if (looseLocal && objectId.test(looseLocal)) return looseLocal;
    if (dirs.commonDir !== dirs.gitDir) {
      const looseCommon = (yield* readTextOrNull(path.join(dirs.commonDir, refName)))?.trim();
      if (looseCommon && objectId.test(looseCommon)) return looseCommon;
    }
    const packed = yield* readTextOrNull(path.join(dirs.commonDir, "packed-refs"));
    if (packed) {
      const found = findPackedRef(packed, refName);
      if (found) return found;
    }
    return undefined;
  });

  const git = Effect.fn("ReadingPath.git")(function* (
    checkout: Checkout,
    args: readonly string[],
    options: {
      readonly probe?: boolean;
      readonly maxOutputBytes?: number;
      readonly stdin?: string;
    } = {},
  ) {
    const result = yield* gitDriver
      .execute({
        operation: "ReadingPath.git",
        cwd: checkout.cwd,
        args,
        allowNonZeroExit: options.probe ?? false,
        maxOutputBytes: options.maxOutputBytes ?? maxGitOutputBytes,
        env: { GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
        ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
      })
      .pipe(Effect.mapError((cause) => new ReadingPathSourceError({ code: "git", cause })));
    if (result.stdoutTruncated && options.maxOutputBytes === undefined) {
      return yield* new ReadingPathSourceError({ code: "limit", cause: args[0] });
    }
    return result;
  });

  const commit = Effect.fn("ReadingPath.commit")(function* (checkout: Checkout, ref: string) {
    if (ref === "HEAD") {
      const fast = yield* resolveHeadFast(checkout.cwd);
      if (fast !== undefined) return fast;
    }
    const { stdout, exitCode } = yield* git(
      checkout,
      ["rev-parse", "--verify", "--quiet", "--end-of-options", ref + "^{commit}"],
      { probe: true },
    );
    const sha = stdout.trim();
    return exitCode === 0 && objectId.test(sha) ? sha : null;
  });

  const mergeBase = Effect.fn("ReadingPath.mergeBase")(function* (
    checkout: Checkout,
    base: string,
    head: string,
  ) {
    const { stdout, exitCode } = yield* git(checkout, ["merge-base", base, head], { probe: true });
    const sha = stdout.trim();
    return exitCode === 0 && objectId.test(sha) ? sha : null;
  });

  const defaultBase = Effect.fn("ReadingPath.defaultBase")(function* (
    checkout: Checkout,
    headSha: string,
    baseRef?: string,
  ) {
    for (const ref of baseRef ? [baseRef] : ["origin/HEAD", "main", "master", "HEAD~1"]) {
      const base = yield* commit(checkout, ref);
      const sha = base && (yield* mergeBase(checkout, base, headSha));
      if (sha) return { ref, sha };
    }
    if (baseRef) return yield* new ReadingPathInvalid({ code: "reference" });
    // Git recognizes the empty tree without writing an object, including in a SHA-256 checkout.
    const empty = yield* git(checkout, ["hash-object", "-t", "tree", "--stdin"], { stdin: "" });
    return { ref: "EMPTY", sha: empty.stdout.trim() };
  });

  const worktreeStamp = Effect.fn("ReadingPath.worktreeStamp")(function* (
    checkout: Checkout,
    relative: string,
  ) {
    if (restricted(relative)) return null;
    const absolute = path.join(checkout.cwd, relative);
    const stat = yield* fs.lstat(absolute).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.succeed(null)
            : Effect.fail(new ReadingPathSourceError({ code: "workspace", cause })),
      }),
    );
    if (!stat || stat.type !== "File" || stat.size > BigInt(maxFileBytes)) return null;
    if (!(yield* isCanonicalDir(path.dirname(absolute)))) return null;
    const mtimeMs = Option.map(stat.mtime, (date) => date.getTime()).pipe(
      Option.getOrElse(() => -1),
    );
    const ino = Option.getOrElse(stat.ino, () => -1);
    return { stamp: `${mtimeMs}:${stat.size}:${ino}`, mtimeMs };
  });

  const worktreeFile = Effect.fn("ReadingPath.worktreeFile")(function* (
    checkout: Checkout,
    relative: string,
  ) {
    if (restricted(relative)) return null;
    const absolute = path.join(checkout.cwd, relative);
    const stat = yield* fs.lstat(absolute).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.succeed(null)
            : Effect.fail(new ReadingPathSourceError({ code: "workspace", cause })),
      }),
    );
    if (!stat || stat.type !== "File" || stat.size > BigInt(maxFileBytes)) return null;
    const real = yield* fs
      .realPath(absolute)
      .pipe(Effect.mapError((cause) => new ReadingPathSourceError({ code: "workspace", cause })));
    // Open only the indexed path in a real checkout. Never follow a worktree symlink.
    if (real !== absolute) return null;
    const bytes = yield* fs
      .readFile(absolute)
      .pipe(Effect.mapError((cause) => new ReadingPathSourceError({ code: "workspace", cause })));
    if (bytes.length > maxFileBytes) return yield* new ReadingPathConflict();
    const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
    return text.includes("\0") || text.includes("\uFFFD") ? null : text;
  });

  const paths = Effect.fn("ReadingPath.paths")(function* (checkout: Checkout) {
    const { stdout } = yield* git(checkout, [
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
    ]);
    return new Set(stdout.split("\0").filter((value) => value && !restricted(value)));
  });

  const blob = Effect.fn("ReadingPath.blob")(function* (
    checkout: Checkout,
    commitSha: string,
    relative: string,
  ) {
    if (restricted(relative)) return null;
    const cacheKey = `${checkout.cwd}\0${commitSha}\0${relative}`;
    const cached = blobCache.get(cacheKey);
    if (cached !== undefined) {
      blobCache.delete(cacheKey);
      blobCache.set(cacheKey, cached);
      return cached;
    }
    const { stdout, exitCode, stdoutTruncated } = yield* git(
      checkout,
      ["cat-file", "blob", `${commitSha}:${relative}`],
      { maxOutputBytes: maxFileBytes, probe: true },
    );
    if (exitCode !== 0 || stdoutTruncated || stdout.includes("\0") || stdout.includes("\uFFFD"))
      return null;
    if (stdout.length <= MAX_BLOB_CACHE_CHARS) {
      blobCache.set(cacheKey, stdout);
      blobCacheChars += stdout.length;
      while (blobCache.size > MAX_BLOB_CACHE_ENTRIES || blobCacheChars > MAX_BLOB_CACHE_CHARS) {
        const oldestKey = blobCache.keys().next().value;
        if (oldestKey === undefined) break;
        blobCacheChars -= blobCache.get(oldestKey)!.length;
        blobCache.delete(oldestKey);
      }
    }
    return stdout;
  });

  return { git, commit, defaultBase, paths, worktreeFile, worktreeStamp, blob };
});
