import { ReadingPathConflict, ReadingPathInvalid } from "@t3tools/contracts/pipelineReadingPath";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { type FileChange, type SourceContent, digest } from "./diffBuilder.ts";

export class ReadingPathSourceError extends Schema.TaggedError<ReadingPathSourceError>()(
  "ReadingPathSourceError",
  { code: Schema.Literals(["git", "github", "workspace", "limit"]), cause: Schema.Defect() },
) {}

export interface Checkout {
  readonly cwd: string;
  readonly bare?: true;
}

const objectId = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
export const GitObject = Schema.String.check(Schema.isPattern(objectId));
const zeroObject = /^0+$/;
const maxFileBytes = 1024 * 1024;
const maxCaptureBytes = 24 * 1024 * 1024;
const maxGitOutputBytes = 8 * 1024 * 1024;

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

interface ChangedPath {
  readonly path: string;
  readonly oldPath?: string;
  readonly status: FileChange["status"];
  readonly baseOid: string | null;
  readonly headOid: string | null;
  readonly baseMode: string;
  readonly headMode: string;
}

const rawRecord = /^:(\d{6}) (\d{6}) ([a-f0-9]+) ([a-f0-9]+) ([A-Z])\d*$/;
function changedPaths(raw: string) {
  const fields = raw.split("\0");
  const files = new Map<string, ChangedPath>();
  for (let index = 0; index < fields.length - 1;) {
    const metadata = fields[index++];
    const firstPath = fields[index++];
    const record = rawRecord.exec(metadata ?? "");
    if (!record || !firstPath) return null;
    const [, baseMode = "", headMode = "", baseOid = "", headOid = "", change] = record;
    const path = change === "R" ? fields[index++] : firstPath;
    if (!path) return null;
    files.set(path, {
      path,
      ...(change === "R" ? { oldPath: firstPath } : {}),
      status:
        change === "A"
          ? "added"
          : change === "D"
            ? "deleted"
            : change === "R"
              ? "renamed"
              : "modified",
      baseOid: zeroObject.test(baseOid) ? null : baseOid,
      headOid: zeroObject.test(headOid) ? null : headOid,
      baseMode,
      headMode,
    });
  }
  return files;
}

function textContent(text: string, fingerprint: string): SourceContent {
  return text.includes("\0") || text.includes("\uFFFD")
    ? { reason: "binary", fingerprint }
    : { text, fingerprint };
}

function decodeWorktreeBytes(bytes: Uint8Array): SourceContent {
  const fingerprint = digest(bytes);
  try {
    return textContent(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
      fingerprint,
    );
  } catch {
    return { reason: "binary", fingerprint };
  }
}

export const makeGitSource = Effect.gen(function* () {
  const gitDriver = yield* GitVcsDriver.GitVcsDriver;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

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
        args: checkout.bare ? ["--git-dir=.", ...args] : args,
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

  const blob = Effect.fn("ReadingPath.blob")(function* (
    checkout: Checkout,
    oid: string,
    mode: string,
    relative: string,
  ): Effect.fn.Return<SourceContent, ReadingPathSourceError> {
    if (restricted(relative)) return { reason: "restricted", fingerprint: oid };
    if (mode === "160000") return { reason: "binary", fingerprint: oid };
    const { stdout, stdoutTruncated } = yield* git(checkout, ["cat-file", "blob", oid], {
      maxOutputBytes: maxFileBytes,
    });
    return stdoutTruncated ? { reason: "large", fingerprint: oid } : textContent(stdout, oid);
  });

  const worktreeFile = Effect.fn("ReadingPath.worktreeFile")(function* (
    checkout: Checkout,
    relative: string,
    mode?: string,
  ): Effect.fn.Return<SourceContent | null, ReadingPathSourceError | ReadingPathConflict> {
    const absolute = path.join(checkout.cwd, relative);
    const stat = yield* fs.lstat(absolute).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.succeed(null)
            : Effect.fail(new ReadingPathSourceError({ code: "workspace", cause })),
      }),
    );
    if (!stat) return null;
    const stamp = () =>
      String(stat.size) + ":" + (stat.mtime._tag === "Some" ? stat.mtime.value.getTime() : 0);
    if (restricted(relative) || stat.type === "SymbolicLink")
      return { reason: "restricted", fingerprint: stamp() };
    const real = yield* fs
      .realPath(absolute)
      .pipe(Effect.mapError((cause) => new ReadingPathSourceError({ code: "workspace", cause })));
    // Open only the indexed path in a real checkout. Never follow a worktree symlink.
    if (real !== absolute) return { reason: "restricted", fingerprint: stamp() };
    if (stat.type === "Directory" && mode === "160000") {
      const sha = yield* commit({ cwd: absolute }, "HEAD");
      return { reason: "binary", fingerprint: sha ?? stamp() };
    }
    if (stat.type !== "File") return null;
    if (stat.size > BigInt(maxFileBytes)) {
      const hash = yield* git(checkout, ["hash-object", "--no-filters", "--", relative]);
      return { reason: "large", fingerprint: hash.stdout.trim() };
    }
    const bytes = yield* fs
      .readFile(absolute)
      .pipe(Effect.mapError((cause) => new ReadingPathSourceError({ code: "workspace", cause })));
    if (bytes.length > maxFileBytes) return yield* new ReadingPathConflict();
    return decodeWorktreeBytes(bytes);
  });

  const paths = Effect.fn("ReadingPath.paths")(function* (
    checkout: Checkout,
    head: string,
    worktree: boolean,
  ) {
    const { stdout } = yield* git(
      checkout,
      worktree
        ? ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]
        : ["ls-tree", "-r", "-z", "--name-only", head],
    );
    return new Set(stdout.split("\0").filter((value) => value && !restricted(value)));
  });

  const sourceAt = Effect.fn("ReadingPath.sourceAt")(function* (
    checkout: Checkout,
    commitSha: string,
    relative: string,
    worktree: boolean,
  ) {
    if (restricted(relative)) return null;
    if (worktree) {
      const content = yield* worktreeFile(checkout, relative);
      return content && "text" in content ? content.text : null;
    }
    const { stdout, exitCode, stdoutTruncated } = yield* git(
      checkout,
      ["cat-file", "blob", `${commitSha}:${relative}`],
      { maxOutputBytes: maxFileBytes, probe: true },
    );
    if (exitCode !== 0 || stdoutTruncated || stdout.includes("\0") || stdout.includes("\uFFFD"))
      return null;
    return stdout;
  });

  const working = Effect.fn("ReadingPath.working")(function* (checkout: Checkout, base: string) {
    const [{ stdout: raw }, { stdout: untracked }] = yield* Effect.all(
      [
        git(checkout, [
          "diff-index",
          "--raw",
          "-z",
          "--no-abbrev",
          "-M",
          "--no-ext-diff",
          base,
          "--",
        ]),
        git(checkout, ["ls-files", "--others", "--exclude-standard", "-z", "--"]),
      ],
      { concurrency: 2 },
    );
    const files = changedPaths(raw);
    if (!files)
      return yield* new ReadingPathSourceError({
        code: "git",
        cause: "Invalid diff-index listing",
      });
    for (const relative of untracked.split("\0")) {
      if (!relative) continue;
      const prior = files.get(relative);
      files.set(relative, {
        path: relative,
        status: prior?.baseOid ? "modified" : "added",
        baseOid: prior?.baseOid ?? null,
        headOid: null,
        baseMode: prior?.baseMode ?? "000000",
        headMode: "100644",
      });
    }
    let bytes = 0;
    return yield* Effect.forEach(
      [...files.values()],
      (file) =>
        Effect.gen(function* () {
          const head =
            file.status === "deleted"
              ? null
              : yield* worktreeFile(checkout, file.path, file.headMode);
          if (head && "text" in head) bytes += Buffer.byteLength(head.text);
          if (bytes > maxCaptureBytes)
            return yield* new ReadingPathSourceError({
              code: "limit",
              cause: "Worktree snapshot size",
            });
          return { ...file, head };
        }),
      { concurrency: 4 },
    );
  });

  const changes = Effect.fn("ReadingPath.changes")(function* (
    checkout: Checkout,
    base: string,
    head: string,
    worktree: readonly (ChangedPath & { readonly head: SourceContent | null })[] | null,
  ) {
    let fileEntries: readonly (ChangedPath & { readonly head?: SourceContent | null })[];
    if (worktree) {
      fileEntries = worktree;
    } else {
      const { stdout } = yield* git(checkout, [
        "diff-tree",
        "-r",
        "--no-commit-id",
        "--raw",
        "-z",
        "--no-abbrev",
        "-M",
        base,
        head,
        "--",
      ]);
      const files = changedPaths(stdout);
      if (!files)
        return yield* new ReadingPathSourceError({
          code: "git",
          cause: "Invalid diff-tree listing",
        });
      fileEntries = [...files.values()];
    }
    let bytes = 0;
    const changes = yield* Effect.forEach(
      fileEntries,
      (file) =>
        Effect.gen(function* () {
          const { baseOid, headOid, baseMode, headMode, path, oldPath, status } = file;
          const [base, head] = yield* Effect.all([
            baseOid ? blob(checkout, baseOid, baseMode, oldPath ?? path) : Effect.succeed(null),
            "head" in file
              ? Effect.succeed(file.head)
              : headOid
                ? blob(checkout, headOid, headMode, path)
                : Effect.succeed(null),
          ]);
          for (const side of [base, head]) {
            if (side && "text" in side) bytes += Buffer.byteLength(side.text);
          }
          if (bytes > maxCaptureBytes)
            return yield* new ReadingPathSourceError({
              code: "limit",
              cause: "Diff snapshot size",
            });
          if (
            status === "modified" &&
            baseMode === headMode &&
            base &&
            head &&
            "text" in base &&
            "text" in head &&
            base.text === head.text
          )
            return null;
          return {
            path,
            ...(oldPath === undefined ? {} : { oldPath }),
            status,
            base,
            head,
            modes: baseMode + ":" + headMode,
          };
        }),
      { concurrency: 4 },
    );
    return changes.filter((file) => file !== null).sort((a, b) => a.path.localeCompare(b.path));
  });

  return { git, commit, mergeBase, defaultBase, paths, sourceAt, working, changes };
});
