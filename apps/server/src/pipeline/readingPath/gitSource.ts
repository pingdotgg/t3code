import { ReadingPathConflict, ReadingPathInvalid } from "@t3tools/contracts/pipelineReadingPath";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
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
    const { stdout, exitCode, stdoutTruncated } = yield* git(
      checkout,
      ["cat-file", "blob", `${commitSha}:${relative}`],
      { maxOutputBytes: maxFileBytes, probe: true },
    );
    if (exitCode !== 0 || stdoutTruncated || stdout.includes("\0") || stdout.includes("\uFFFD"))
      return null;
    return stdout;
  });

  return { git, commit, defaultBase, paths, worktreeFile, blob };
});
