import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Hash from "effect/Hash";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { VcsCheckpointStorageError } from "@t3tools/contracts/vcs";

import {
  IN_PROCESS_INDEX_DIFF_MAX_BYTES,
  IN_PROCESS_INDEX_MAX_BYTES,
  indexHasAdditionalEntries,
  indexInodePaths,
} from "./gitIndexStat.ts";
import type * as VcsDriver from "./VcsDriver.ts";
import * as VcsProcess from "./VcsProcess.ts";

/**
 * Each checkpoint scope keeps the scratch index of its last capture, so the next capture's
 * `git add` trusts the stat data of files it already hashed instead of rehashing every untracked
 * or modified file. The index lives in the common Git directory, never in the worktree.
 */
const DIRECTORY = "t3-checkpoint-indexes";
// Archived threads stop capturing; their indexes age out instead of waiting for a delete.
const IDLE_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_INDEXES = 32;
// A revert reads the index of the checkpoint it returns to, and its own capture before it already
// replaced the newest. One earlier index always stays if a revert can read it; more while small.
const EARLIER_INDEXES = 8;
const EARLIER_INDEX_BYTES = 8 * 1024 * 1024;
const MAX_REMEMBERED_FOLDERS = 128;
const LIST_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
// A listing grows with the workspace, not the change, so Git is asked about parts of this size.
const LISTING_PART_BYTES = 4 * 1024 * 1024;
// About 300,000 files. A longer listing rebuilds the index instead of filling the server's memory.
const LISTING_MAX_BYTES = 64 * 1024 * 1024;

const operation = VcsProcess.CHECKPOINT_CAPTURE_OPERATION;

const Meta = Schema.Struct({
  scope: Schema.String,
  cwd: Schema.String,
  tree: Schema.String,
  checksum: Schema.optionalKey(Schema.NullOr(Schema.String)),
  fingerprint: Schema.String,
  size: Schema.optionalKey(Schema.Number),
  // When the capture began: its `git add` then checked every file against this index.
  verifiedAt: Schema.optionalKey(Schema.Number),
  earlier: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ tree: Schema.String, size: Schema.Number, verifiedAt: Schema.Number }),
    ),
  ),
});
const MetaJson = Schema.fromJsonString(Meta);
const decodeMeta = Schema.decodeEffect(MetaJson);
const encodeMeta = Schema.encodeEffect(MetaJson);

/** The capture index no longer matches what a rebuilt index would stage; capture again without it. */
export class StaleCaptureIndex extends Schema.TaggedError<StaleCaptureIndex>()(
  "StaleCaptureIndex",
  {},
) {}

/** Refs of one scope differ only in their last segment; pre-rewind shares the scope's ordinal index. */
const scopeOf = (checkpointRef: string) => {
  const nameStart = checkpointRef.lastIndexOf("/") + 1;
  const scope = checkpointRef.slice(0, nameStart);
  return checkpointRef.startsWith("pre-rewind", nameStart) ? `${scope}ordinal/` : scope;
};

const hex = (value: string) => (Hash.string(value) >>> 0).toString(16).padStart(8, "0");

/** Names every capture index of a scope, whatever folder it captured. */
export const scopeDirectoryPrefix = (scopeRefPrefix: string) => `${hex(scopeRefPrefix)}-`;

export const storeRoot = (path: Path.Path, gitCommonDir: string) =>
  path.join(gitCommonDir, DIRECTORY);

/** Removes the capture indexes of scopes whose refs were deleted. */
export const removeForScopes = Effect.fn("GitVcsDriver.checkpoints.removeCaptureIndexes")(
  function* (
    fileSystem: FileSystem.FileSystem,
    path: Path.Path,
    gitCommonDir: string,
    scopeRefPrefixes: Iterable<string>,
  ) {
    const root = storeRoot(path, gitCommonDir);
    const prefixes = [...scopeRefPrefixes].map(scopeDirectoryPrefix);
    const entries = yield* fileSystem.readDirectory(root);
    yield* Effect.forEach(
      entries.filter((entry) => prefixes.some((prefix) => entry.startsWith(prefix))),
      (entry) => fileSystem.remove(path.join(root, entry), { recursive: true, force: true }),
      { discard: true },
    );
  },
  (effect) => Effect.ignore(effect),
);

/**
 * The value Git uses for `key` in `git config --null --get-regexp` output: the last one, as local
 * config follows global and system. Null marks a key written without a value.
 */
export const lastConfigValue = (stdout: string, key: string) => {
  let value: string | null | undefined;
  for (const record of stdout.split("\0")) {
    const newline = record.indexOf("\n");
    if ((newline === -1 ? record : record.slice(0, newline)) === key)
      value = newline === -1 ? null : record.slice(newline + 1);
  }
  return value;
};

/**
 * Git's boolean rules: a valueless key is true, an empty value false, and an integer true unless
 * zero. Integers parse as strtoimax base 0 does (leading space, 0x hex, 0 octal), then a k/m/g unit.
 */
export const gitBool = (value: string | null) => {
  if (value === null) return true;
  if (/^(?:true|yes|on)$/i.test(value)) return true;
  const integer = /^\s*[+-]?(?:0x([\da-f]+)|([1-9]\d*|0[0-7]*))[kmg]?$/i.exec(value);
  return integer !== null && /[1-9a-f]/i.test(integer[1] ?? integer[2]!);
};

const statSignature = (fileSystem: FileSystem.FileSystem, file: string) =>
  fileSystem.stat(file).pipe(
    Effect.map(
      (info) =>
        `${Option.match(info.mtime, { onNone: () => "", onSome: (at) => at.getTime() })}:${info.size}:${Option.getOrElse(info.ino, () => "")}`,
    ),
    Effect.orElseSucceed(() => "-"),
  );

export const make = (
  execute: VcsDriver.VcsDriver["Service"]["execute"],
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
) => {
  const checksumAndSize = Effect.fn("GitVcsDriver.checkpoints.indexChecksum")(
    function* (indexPath: string) {
      const file = yield* fileSystem.open(indexPath, { flag: "r" });
      const { size } = yield* file.stat;
      const unidentified = { checksum: null, size: Number(size) };
      // Header is 12 bytes; the trailer is a SHA-1 or SHA-256 digest, read as the last 32 bytes.
      if (size < 44n) return unidentified;
      const tail = yield* file.readAlloc(32, { position: size - 32n });
      if (Option.isNone(tail) || tail.value.length !== 32) return unidentified;
      // `index.skipHash` writes a zero trailer, which identifies nothing.
      if (tail.value.subarray(12).every((byte) => byte === 0)) return unidentified;
      return { checksum: Buffer.from(tail.value).toString("hex"), size: Number(size) };
    },
    (effect) =>
      effect.pipe(
        Effect.scoped,
        Effect.orElseSucceed(() => ({ checksum: null, size: undefined })),
      ),
  );
  const checksum = (indexPath: string) =>
    checksumAndSize(indexPath).pipe(Effect.map((index) => index.checksum));

  const locate = (input: {
    readonly gitCommonDir: string;
    readonly checkpointRef: string;
    readonly cwd: string;
  }) => {
    const scope = scopeOf(input.checkpointRef);
    const directory = path.join(
      storeRoot(path, input.gitCommonDir),
      `${scopeDirectoryPrefix(scope)}${hex(input.cwd)}`,
    );
    return { scope, cwd: input.cwd, directory };
  };
  type Location = ReturnType<typeof locate>;
  /** Each folder's last saved index, by its cwd. */
  const lastSaved = new Map<string, Location & { readonly excludePaths: ReadonlyArray<string> }>();

  /**
   * What decides the blob `git add` records for a file whose stat is unchanged, outside the files
   * a capture stages: conversion config and attribute files above the folder or outside the tree.
   */
  const fingerprint = Effect.fn("GitVcsDriver.checkpoints.captureIndexFingerprint")(
    function* (input: {
      readonly cwd: string;
      readonly config: string;
      readonly gitCommonDir: string;
      readonly topLevel: string;
      readonly prefix: string;
      readonly hostEnv: NodeJS.ProcessEnv;
    }) {
      const { HOME: home, XDG_CONFIG_HOME: xdgConfigHome } = input.hostEnv;
      // Git expands ~, ~user and %(prefix) itself, so only a configured value costs a command.
      const globalAttributes =
        lastConfigValue(input.config, "core.attributesfile") === undefined
          ? xdgConfigHome
            ? path.join(xdgConfigHome, "git", "attributes")
            : home
              ? path.join(home, ".config", "git", "attributes")
              : ""
          : (yield* execute({
              operation,
              cwd: input.cwd,
              args: ["config", "--type=path", "--get", "core.attributesFile"],
              allowNonZeroExit: true,
            })).stdout.replace(/\n$/, "");
      // Files inside the folder are staged, so a change to a tracked or untracked .gitattributes
      // there shows in the tree; an ignored one above it, the root included, does not.
      const parents = [""];
      for (
        let end = input.prefix.indexOf("/");
        end !== -1;
        end = input.prefix.indexOf("/", end + 1)
      ) {
        if (end + 1 < input.prefix.length) parents.push(input.prefix.slice(0, end + 1));
      }
      const signatures = yield* Effect.forEach(
        [
          path.join(input.gitCommonDir, "info", "attributes"),
          // Git reads relative paths after moving to the working-tree root.
          globalAttributes === "" ? "" : path.resolve(input.topLevel, globalAttributes),
          ...parents.map((parent) => path.join(input.topLevel, parent, ".gitattributes")),
        ],
        (file) => (file === "" ? Effect.succeed("-") : statSignature(fileSystem, file)),
        { concurrency: 16 },
      );
      return `${input.config}\0${signatures.join("\0")}`;
    },
  );

  /** Whether a capture stages a path, given from the working-tree root. Undefined to rebuild. */
  const stagedPaths = (input: {
    readonly prefix: string;
    readonly excludePaths: ReadonlyArray<string>;
  }) => {
    const excluded = input.excludePaths.map(
      (entry) => `${input.prefix}${entry.replace(/^\.\//, "").replace(/\/+$/, "")}`,
    );
    if (excluded.some((entry) => entry === input.prefix || /(?:^|\/)\.\.(?:\/|$)/.test(entry))) {
      return undefined;
    }
    return (entryPath: string) =>
      entryPath.startsWith(input.prefix) &&
      !excluded.some((entry) => entryPath === entry || entryPath.startsWith(`${entry}/`));
  };

  /**
   * Of captured paths HEAD lacks, the ones a rebuilt index would leave out: unstaged paths that
   * are now ignored, and paths inside a directory that became a repository. Undefined when Git
   * cannot say.
   */
  const noLongerStaged = Effect.fnUntraced(function* (
    topLevel: string,
    paths: ReadonlyArray<string>,
  ) {
    // ./ avoids leading : pathspec magic; check-ignore rejects --literal-pathspecs.
    const candidates = paths.map((entryPath) => `./${entryPath}\0`).join("");
    const checkIgnore = (stdin: string, options: ReadonlyArray<string>) =>
      execute({
        operation,
        cwd: topLevel,
        args: ["check-ignore", ...options, "-z", "--stdin"],
        stdin,
        allowNonZeroExit: true,
        maxOutputBytes: Buffer.byteLength(candidates),
        outputMode: "error",
      });
    // Git scans the whole index for each path without --no-index, so only matches are asked again.
    let ignored = yield* checkIgnore(candidates, ["--no-index"]);
    if (ignored.exitCode === 0) ignored = yield* checkIgnore(ignored.stdout, []);
    if (ignored.exitCode > 1) return undefined;
    const ignoredPaths = new Set(
      ignored.stdout.split("\0").map((entryPath) => entryPath.replace(/^\.\//, "")),
    );
    const directories = new Set<string>();
    for (const entryPath of paths) {
      for (
        let end = entryPath.lastIndexOf("/");
        end > 0 && !directories.has(entryPath.slice(0, end));
        end = entryPath.lastIndexOf("/", end - 1)
      ) {
        directories.add(entryPath.slice(0, end));
      }
    }
    const repositories = new Set<string>();
    yield* Effect.forEach(
      directories,
      (directory) =>
        fileSystem.exists(path.join(topLevel, directory, ".git")).pipe(
          Effect.map((exists) => {
            if (exists) repositories.add(directory);
          }),
        ),
      { concurrency: 64, discard: true },
    );
    const insideRepository = (entryPath: string) => {
      for (
        let end = entryPath.lastIndexOf("/");
        end > 0;
        end = entryPath.lastIndexOf("/", end - 1)
      ) {
        if (repositories.has(entryPath.slice(0, end))) return true;
      }
      return false;
    };
    return new Set(
      paths.filter((entryPath) => ignoredPaths.has(entryPath) || insideRepository(entryPath)),
    );
  });

  /**
   * Of captured paths HEAD lacks, the ones no longer spelled as on disk. Where the filesystem
   * ignores case or Unicode normalization, `git add -A` matches a renamed file to the kept entry
   * and keeps its old spelling; a rebuilt index records the new one.
   */
  const respelled = Effect.fn("GitVcsDriver.checkpoints.respelledCapturePaths")(function* (
    topLevel: string,
    paths: ReadonlyArray<string>,
    fingerprint: string,
    head: string,
  ) {
    // The fingerprint starts with the capture's Git config.
    const ignoreCase = lastConfigValue(fingerprint, "core.ignorecase");
    const precompose = lastConfigValue(fingerprint, "core.precomposeunicode");
    const ignoresCase = ignoreCase !== undefined && gitBool(ignoreCase);
    if (!ignoresCase && precompose === undefined) {
      return new Set<string>();
    }
    // Git reads names from disk as NFC then, so only a change beyond normalization respells.
    const normalize =
      precompose !== undefined && gitBool(precompose)
        ? (name: string) => name.normalize("NFC")
        : (name: string) => name;
    const directories = new Set([""]);
    for (const entryPath of paths) {
      for (let end = entryPath.indexOf("/"); end !== -1; end = entryPath.indexOf("/", end + 1)) {
        directories.add(entryPath.slice(0, end));
      }
    }
    const listings = new Map<string, Set<string>>();
    yield* Effect.forEach(
      directories,
      (directory) =>
        fileSystem.readDirectory(path.join(topLevel, directory)).pipe(
          Effect.map((names) => {
            listings.set(directory, new Set(names.map(normalize)));
          }),
          Effect.ignore,
        ),
      { concurrency: 64, discard: true },
    );
    const misspelled = (names: ReadonlyArray<string>, index: number) =>
      !listings.get(names.slice(0, index).join("/"))?.has(normalize(names[index] ?? ""));
    const suspects = paths.filter((entryPath) =>
      entryPath.split("/").some((_name, index, names) => misspelled(names, index)),
    );
    const folders = new Set<string>();
    for (const entryPath of suspects) {
      const names = entryPath.split("/");
      for (let index = 0; index < names.length - 1; index += 1) {
        if (misspelled(names, index)) folders.add(names.slice(0, index + 1).join("/"));
      }
    }
    if (folders.size === 0 || !ignoresCase) return new Set(suspects);
    // With core.ignorecase, Git spells a new file's folders as HEAD does, whatever the disk
    // says, so a folder HEAD tracks under this spelling is not a rename.
    const listed = yield* execute({
      operation,
      cwd: topLevel,
      args: ["ls-tree", "-d", "--name-only", "-z", head, "--", ...folders],
      env: { GIT_LITERAL_PATHSPECS: "1" },
      allowNonZeroExit: true,
      maxOutputBytes: LIST_MAX_OUTPUT_BYTES,
      outputMode: "truncate",
    });
    const tracked = new Set<string>();
    if (listed.exitCode === 0 && !listed.stdoutTruncated) {
      // A folder listed with one beneath it is reported only through the deeper one.
      for (const folder of listed.stdout.split("\0")) {
        for (let end = folder.length; end > 0; end = folder.lastIndexOf("/", end - 1)) {
          tracked.add(folder.slice(0, end));
        }
      }
    }
    return new Set(
      suspects.filter((entryPath) =>
        entryPath
          .split("/")
          .some(
            (_name, index, names) =>
              misspelled(names, index) &&
              (index === names.length - 1 || !tracked.has(names.slice(0, index + 1).join("/"))),
          ),
      ),
    );
  });

  /**
   * Links this folder's last saved index (or the scope's own) to `indexFile` and makes it
   * hold what a rebuilt index would before `git add`: HEAD outside the staged pathspec and for
   * changed gitlinks, and otherwise every captured path `git add -A` would still stage.
   * Returns the saved tree and index checksum, or undefined to rebuild.
   */
  const claim = Effect.fn("GitVcsDriver.checkpoints.claimCaptureIndex")(
    function* (input: {
      readonly location: Location;
      readonly fingerprint: string;
      readonly topLevel: string;
      readonly prefix: string;
      readonly excludePaths: ReadonlyArray<string>;
      readonly head: string;
      readonly indexFile: string;
      readonly env: NodeJS.ProcessEnv;
      readonly indexConfig: ReadonlyArray<string>;
    }) {
      const { location } = input;
      const recent = lastSaved.get(location.cwd);
      const readSource = (source: Location) =>
        fileSystem.readFileString(path.join(source.directory, "meta.json")).pipe(
          Effect.flatMap(decodeMeta),
          Effect.map((meta) => ({ source, meta })),
        );
      const readOwn = readSource(location);
      const { source, meta } = yield* recent === undefined ||
      recent.directory === location.directory ||
      path.dirname(recent.directory) !== path.dirname(location.directory)
        ? readOwn
        : // Saved after the scope's own, so for the same files its stat data is at least as fresh.
          recent.excludePaths.join("\0") === input.excludePaths.join("\0")
          ? readSource(recent).pipe(Effect.catch(() => readOwn))
          : readOwn.pipe(Effect.catch(() => readSource(recent)));
      if (
        meta.scope !== source.scope ||
        meta.cwd !== location.cwd ||
        meta.fingerprint !== input.fingerprint
      ) {
        return undefined;
      }
      // The saved index stays until `save` replaces it, so a failed or killed capture costs the
      // next one nothing. Git replaces an index instead of writing into it, and a link keeps the
      // timestamp its racy-entry check depends on.
      yield* fileSystem.link(path.join(source.directory, `index.${meta.tree}`), input.indexFile);
      const staged = stagedPaths(input);
      if (staged === undefined) return undefined;

      // Read from stdout: Git exits 0 when `--output` runs out of disk and leaves a cut file.
      const chunks: Uint8Array[] = [];
      let listingBytes = 0;
      yield* execute({
        operation,
        cwd: input.topLevel,
        args: [
          "diff-tree",
          "-r",
          "-z",
          "--raw",
          "--no-abbrev",
          "--no-renames",
          meta.tree,
          input.head,
        ],
        maxOutputBytes: 4_096,
        outputMode: "truncate",
        onStdoutChunk: (chunk) => {
          listingBytes += chunk.length;
          if (listingBytes <= LISTING_MAX_BYTES) chunks.push(chunk);
          else chunks.length = 0;
        },
      });
      if (listingBytes > LISTING_MAX_BYTES) return undefined;
      const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
      let pending = "";
      while (chunks.length > 0) {
        let part = pending;
        while (chunks.length > 0 && part.length < LISTING_PART_BYTES) {
          part += decoder.decode(chunks.shift(), { stream: true });
        }
        const fields = part.split("\0");
        const complete = fields.length - 1 - ((fields.length - 1) % 2);
        pending = fields.slice(complete).join("\0");
        // Records are ":<old mode> <new mode> <old oid> <new oid> <status> NUL <path> NUL".
        const updates: string[] = [];
        const candidates: Array<{ path: string; oid: string }> = [];
        const kept = new Set<string>();
        for (let field = 0; field < complete; field += 2) {
          const [oldMode = "", newMode = "", oldOid = "", newOid = ""] =
            fields[field]!.slice(1).split(" ");
          const entryPath = fields[field + 1]!;
          // U+FFFD marks a name that is not UTF-8 and so cannot be fed back to Git from here.
          if (entryPath.includes("�")) return undefined;
          if (
            !staged(entryPath) ||
            oldMode === "000000" ||
            // add -A leaves an unpopulated submodule's entry as it finds it, and runs git status
            // inside a nested checkout whose gitlink HEAD lacks.
            oldMode === "160000" ||
            newMode === "160000"
          ) {
            // HEAD's entry, as a rebuilt index holds it; add -A then decides as it would there.
            updates.push(
              newMode === "000000"
                ? `0 ${oldOid}\t${entryPath}`
                : `${newMode} ${newOid}\t${entryPath}`,
            );
          } else if (newMode === "000000") {
            candidates.push({ path: entryPath, oid: oldOid });
          } else {
            kept.add(oldOid);
          }
        }

        const candidatePaths = candidates.map((entry) => entry.path);
        const none: ReadonlySet<string> = new Set();
        const { dropped, renamed } = yield* Effect.all(
          {
            dropped:
              candidates.length === 0
                ? Effect.succeed(none)
                : noLongerStaged(input.topLevel, candidatePaths),
            renamed:
              candidates.length === 0
                ? Effect.succeed(none)
                : respelled(input.topLevel, candidatePaths, input.fingerprint, input.head),
          },
          { concurrency: "unbounded" },
        );
        if (dropped === undefined) return undefined;
        for (const entry of candidates) {
          if (dropped.has(entry.path) || renamed.has(entry.path)) {
            updates.push(`0 ${entry.oid}\t${entry.path}`);
          } else {
            kept.add(entry.oid);
          }
        }
        if (kept.size > 0) {
          // Only refs keep objects from gc; a blob whose checkpoint was deleted may be gone. Checked
          // last, so a prune during the reads above cannot leave a checkpoint without it.
          const objects = yield* execute({
            operation,
            cwd: input.topLevel,
            args: ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
            stdin: `${[...kept].join("\n")}\n`,
            maxOutputBytes: kept.size * 128,
            outputMode: "error",
          });
          const present = new Set(objects.stdout.split("\n"));
          for (const oid of kept) if (!present.has(`${oid} blob`)) return undefined;
        }

        if (updates.length > 0) {
          // Restore the timestamp Git's racy check reads; update-index advances it.
          const { mtime } = yield* fileSystem.stat(input.indexFile);
          const indexTime = Option.isSome(mtime) ? Math.floor(mtime.value.getTime() / 1000) : 0;
          if (indexTime <= 0) return undefined;
          yield* execute({
            operation,
            cwd: input.topLevel,
            args: [...input.indexConfig, "update-index", "-z", "--index-info"],
            stdin: `${updates.join("\0")}\0`,
            env: input.env,
          });
          yield* fileSystem.utimes(input.indexFile, indexTime, indexTime);
        }
      }
      // A record without its end is a cut listing; the paths after it were never checked.
      if (pending + decoder.decode() !== "") return undefined;
      return { tree: meta.tree, checksum: meta.checksum };
    },
    (effect, input) =>
      effect.pipe(
        Effect.orElseSucceed(() => undefined),
        // Left behind, the link would let the rebuild write through to the saved index.
        Effect.tap((claimed) =>
          claimed === undefined
            ? fileSystem.remove(input.indexFile, { force: true }).pipe(
                Effect.mapError(
                  (cause) =>
                    new VcsCheckpointStorageError({
                      operation,
                      cwd: input.location.cwd,
                      stage: "isolate",
                      cause,
                    }),
                ),
              )
            : Effect.void,
        ),
      ),
  );

  /**
   * Whether a capture now would write `tree` again: the scope's index is the one that wrote it,
   * and the `git add -A` of a capture would change nothing a rebuilt index would not also hold.
   * It only reads, so the index stays as it is for the next capture. False when Git cannot say.
   */
  const unchanged = Effect.fn("GitVcsDriver.checkpoints.captureIndexUnchanged")(
    function* <E>(input: {
      readonly location: Location;
      /** Read only once the index is known to be the tree's. */
      readonly fingerprint: Effect.Effect<string, E>;
      readonly topLevel: string;
      readonly prefix: string;
      readonly excludePaths: ReadonlyArray<string>;
      /** The commit the index was captured on. */
      readonly head: string;
      readonly tree: string;
      readonly userIndexPath: string;
      readonly indexConfig: ReadonlyArray<string>;
    }) {
      const { directory } = input.location;
      const meta = yield* decodeMeta(
        yield* fileSystem.readFileString(path.join(directory, "meta.json")),
      );
      if (
        meta.tree !== input.tree ||
        meta.scope !== input.location.scope ||
        meta.cwd !== input.location.cwd ||
        meta.fingerprint !== (yield* input.fingerprint)
      ) {
        return false;
      }
      const staged = stagedPaths(input);
      if (staged === undefined) return false;
      // The first column compares the index with HEAD, the second the files with the index.
      const status = yield* execute({
        operation,
        cwd: input.location.cwd,
        args: [
          ...input.indexConfig,
          "status",
          "--porcelain=v2",
          "--branch",
          "--no-ahead-behind",
          "-z",
          "--no-renames",
          "--untracked-files=all",
          // A gitlink records the commit a nested checkout is on, not the files in it.
          "--ignore-submodules=dirty",
          "--",
          ".",
        ],
        // A status that refreshes the index would rewrite the timestamp its racy check reads.
        env: {
          GIT_INDEX_FILE: path.join(directory, `index.${meta.tree}`),
          GIT_OPTIONAL_LOCKS: "0",
        },
        maxOutputBytes: LIST_MAX_OUTPUT_BYTES,
        outputMode: "truncate",
      });
      if (status.stdoutTruncated) return false;
      let head: string | undefined;
      const added: string[] = [];
      const deleted: string[] = [];
      for (const record of status.stdout.split("\0")) {
        if (record === "") continue;
        if (record.startsWith("# ")) {
          if (record.startsWith("# branch.oid ")) head = record.slice(13);
          continue;
        }
        if (record.startsWith("? ")) {
          if (staged(record.slice(2))) return false;
          continue;
        }
        // "1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>"; an unmerged entry is a change.
        const fields = record.split(" ");
        if (fields[0] !== "1" || fields.length < 9) return false;
        const [, state = "", , , indexMode] = fields;
        const entryPath = fields.slice(8).join(" ");
        if (!staged(entryPath)) {
          // A capture holds HEAD's entry for a path it does not stage.
          if (state[0] !== ".") return false;
          continue;
        }
        if (state[1] !== ".") return false;
        if (state[0] !== "A" && state[0] !== "D") continue;
        // U+FFFD marks a name that is not UTF-8, which the checks below could not look up.
        if (entryPath.includes("\uFFFD")) return false;
        if (state[0] === "D") {
          deleted.push(entryPath);
          continue;
        }
        // A rebuilt index stages a nested checkout HEAD lacks afresh; claim drops it for that.
        if (indexMode === "160000") return false;
        added.push(entryPath);
      }
      if (head !== input.head) return false;
      // Status lists a file that came back as untracked, unless it is ignored; add -A stages it
      // either way, since HEAD tracks it.
      const restored = yield* Effect.forEach(
        deleted,
        (entryPath) => {
          const file = path.join(input.topLevel, entryPath);
          return fileSystem.exists(file).pipe(
            // A dangling symlink does not exist to a stat that follows it.
            Effect.flatMap((exists) =>
              exists ? Effect.succeed(true) : Effect.isSuccess(fileSystem.readLink(file)),
            ),
          );
        },
        { concurrency: 64 },
      );
      if (restored.includes(true)) return false;
      // Status against the kept index skips newly force-added ignored paths; check the real index.
      const keptIndexPath = path.join(directory, `index.${meta.tree}`);
      const userSize = yield* fileSystem.stat(input.userIndexPath).pipe(
        Effect.map((info): bigint | null => info.size),
        Effect.catchIf(
          (cause) => cause.reason._tag === "NotFound",
          () => Effect.succeed(null),
        ),
      );
      if (userSize !== null) {
        const keptSize = (yield* fileSystem.stat(keptIndexPath)).size;
        let needsGitCheck = true;
        if (
          userSize <= IN_PROCESS_INDEX_DIFF_MAX_BYTES &&
          keptSize <= IN_PROCESS_INDEX_DIFF_MAX_BYTES
        ) {
          const [userBytes, keptBytes] = yield* Effect.all([
            fileSystem.readFile(input.userIndexPath),
            fileSystem.readFile(keptIndexPath),
          ]);
          const ignoreCase = lastConfigValue(meta.fingerprint, "core.ignorecase");
          const extra = indexHasAdditionalEntries(userBytes, keptBytes, {
            prefix: input.prefix,
            ignoreCase: ignoreCase !== undefined && gitBool(ignoreCase),
            ...(deleted.length > 0 ? { ignorePaths: new Set(deleted) } : {}),
          });
          if (extra === false) needsGitCheck = false;
        }
        if (needsGitCheck) {
          const additions = yield* execute({
            operation,
            cwd: input.location.cwd,
            args: [
              "-c",
              "diff.relative=false",
              "diff",
              "--cached",
              "--name-only",
              "-z",
              "--no-renames",
              "--ignore-submodules=none",
              "--no-color",
              "--no-ext-diff",
              "--no-textconv",
              "--ita-visible-in-index",
              "--diff-filter=A",
              "--",
              ".",
              ...input.excludePaths.map((relativePath) => `:(exclude,literal)${relativePath}`),
            ],
            env: { GIT_OPTIONAL_LOCKS: "0" },
            maxOutputBytes: LIST_MAX_OUTPUT_BYTES,
            outputMode: "error",
          });
          if (additions.stdout.length > 0) {
            const capturedAdded = new Set(added);
            if (
              additions.stdout
                .split("\0")
                .some((entryPath) => entryPath !== "" && !capturedAdded.has(entryPath))
            ) {
              return false;
            }
          }
        }
      }
      if (added.length === 0) return true;
      if ((yield* respelled(input.topLevel, added, meta.fingerprint, input.head)).size > 0)
        return false;
      return (yield* noLongerStaged(input.topLevel, added))?.size === 0;
    },
    Effect.orElseSucceed(() => false),
  );

  /** Throws a capture's index away when `git add` may have trusted stale conversion rules. */
  const attributesChanged = (input: {
    readonly cwd: string;
    readonly previousTree: string;
    readonly tree: string;
    /** The capture's environment, whose private object store holds the new tree. */
    readonly env: NodeJS.ProcessEnv;
  }) =>
    execute({
      operation,
      cwd: input.cwd,
      env: input.env,
      args: [
        "diff-tree",
        "-r",
        "-z",
        "--name-only",
        "--no-renames",
        input.previousTree,
        input.tree,
        "--",
        ":(top,glob)**/.gitattributes",
      ],
      maxOutputBytes: 1,
      outputMode: "truncate",
    }).pipe(Effect.map((result) => result.stdoutTruncated));

  /** Keeps a published capture's index, hard-linked before anything else rewrote it, for the next. */
  const save = Effect.fn("GitVcsDriver.checkpoints.saveCaptureIndex")(
    function* (input: {
      readonly location: Location;
      readonly indexFile: string;
      readonly tree: string;
      readonly fingerprint: string;
      readonly verifiedAt: number;
      readonly excludePaths: ReadonlyArray<string>;
    }) {
      const { directory } = input.location;
      const root = path.dirname(directory);
      const metaFile = path.join(directory, "meta.json");
      yield* fileSystem.makeDirectory(directory, { recursive: true });
      const readPreviousMeta = fileSystem
        .readFileString(metaFile)
        .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("")));
      const [index, previousMeta] = yield* Effect.all(
        [checksumAndSize(input.indexFile), readPreviousMeta],
        { concurrency: "unbounded" },
      );
      const previous = yield* decodeMeta(previousMeta).pipe(Effect.option);
      const earlier: Array<NonNullable<typeof Meta.Type.earlier>[number]> = [];
      if (Option.isSome(previous)) {
        const { tree, size, verifiedAt, earlier: older = [] } = previous.value;
        let bytes = 0;
        for (const entry of [
          ...(size === undefined || verifiedAt === undefined ? [] : [{ tree, size, verifiedAt }]),
          ...older,
        ]) {
          if (entry.tree === input.tree) continue;
          bytes += entry.size;
          if (
            earlier.length === EARLIER_INDEXES ||
            entry.size > IN_PROCESS_INDEX_MAX_BYTES ||
            (earlier.length > 0 && bytes > EARLIER_INDEX_BYTES)
          ) {
            break;
          }
          earlier.push(entry);
        }
      }
      yield* fileSystem.writeFileString(
        `${metaFile}.tmp`,
        yield* encodeMeta({
          scope: input.location.scope,
          cwd: input.location.cwd,
          tree: input.tree,
          checksum: index.checksum,
          fingerprint: input.fingerprint,
          ...(index.size === undefined ? {} : { size: index.size }),
          verifiedAt: input.verifiedAt,
          earlier,
        }),
      );
      // The same tree reuses the index's name. Its old meta must not vouch for entries hashed
      // under other conversion rules if the server stops between the two renames.
      const rulesChanged = Option.exists(
        previous,
        (meta) => meta.fingerprint !== input.fingerprint,
      );
      if (rulesChanged) yield* fileSystem.remove(metaFile);
      // Named by its tree, so a racing save can never pair one capture's index with another's meta.
      const indexName = `index.${input.tree}`;
      yield* fileSystem.rename(input.indexFile, path.join(directory, indexName));
      yield* fileSystem.rename(`${metaFile}.tmp`, metaFile);
      lastSaved.delete(input.location.cwd);
      lastSaved.set(input.location.cwd, { ...input.location, excludePaths: input.excludePaths });
      if (lastSaved.size > MAX_REMEMBERED_FOLDERS) {
        lastSaved.delete(lastSaved.keys().next().value!);
      }
      const kept = new Set([indexName, ...earlier.map(({ tree }) => `index.${tree}`)]);
      yield* Effect.forEach(
        (yield* fileSystem.readDirectory(directory)).filter(
          (entry) => entry.startsWith("index.") && !kept.has(entry),
        ),
        (entry) => fileSystem.remove(path.join(directory, entry), { force: true }),
        { discard: true },
      );

      const now = yield* Clock.currentTimeMillis;
      const others = yield* Effect.forEach(
        (yield* fileSystem.readDirectory(root)).filter(
          (entry) => path.join(root, entry) !== directory,
        ),
        (entry) =>
          fileSystem.stat(path.join(root, entry)).pipe(
            Effect.map((info) => ({
              entry,
              at: Option.match(info.mtime, { onNone: () => 0, onSome: (at) => at.getTime() }),
            })),
            Effect.orElseSucceed(() => ({ entry, at: 0 })),
          ),
        { concurrency: 16 },
      );
      const stale = others
        .toSorted((left, right) => right.at - left.at)
        .filter((other, index) => index >= MAX_INDEXES - 1 || now - other.at > IDLE_MS);
      yield* Effect.forEach(
        stale,
        ({ entry }) =>
          fileSystem
            .remove(path.join(root, entry), { recursive: true, force: true })
            .pipe(Effect.ignore),
        { discard: true },
      );
    },
    (effect, input) =>
      effect.pipe(
        Effect.ignore,
        Effect.ensuring(fileSystem.remove(input.indexFile, { force: true }).pipe(Effect.ignore)),
      ),
  );

  /** The path an index file holds for each inode. Undefined when it cannot say. */
  const inodePaths = Effect.fn("GitVcsDriver.checkpoints.indexInodePaths")(
    function* (indexFile: string) {
      if ((yield* fileSystem.stat(indexFile)).size > BigInt(IN_PROCESS_INDEX_MAX_BYTES)) {
        return undefined;
      }
      const paths = indexInodePaths(yield* fileSystem.readFile(indexFile));
      return paths === null || paths.size === 0 ? undefined : paths;
    },
    Effect.orElseSucceed(() => undefined),
  );

  const unchangedFile = (location: Location) => path.join(location.directory, "unchanged");
  /**
   * Notes that the folder still matched `tree` at `at`, when its checkpoint was copied instead of
   * captured again: the copy keeps the time of the commit it points to.
   */
  const markUnchanged = (location: Location, tree: string, at: number) =>
    fileSystem.writeFileString(unchangedFile(location), `${tree} ${at}`).pipe(Effect.ignore);
  /** When the folder was last found to match `tree` without a capture, or 0. */
  const unchangedAt = (location: Location, tree: string) =>
    fileSystem.readFileString(unchangedFile(location)).pipe(
      Effect.map((mark) => {
        const [markedTree, at] = mark.split(" ");
        return markedTree === tree ? Number(at) || 0 : 0;
      }),
      Effect.orElseSucceed(() => 0),
    );

  /**
   * The files the capture that wrote `tree` recorded, by inode, while its index is kept. That
   * capture staged every file it did not ignore, so one made before `verifiedAt` and absent here
   * was in no checkpoint. Undefined when the index is gone, too large, or lacks inodes.
   */
  const recordedInodes = Effect.fn("GitVcsDriver.checkpoints.recordedInodes")(
    function* (location: Location, tree: string) {
      const meta = yield* decodeMeta(
        yield* fileSystem.readFileString(path.join(location.directory, "meta.json")),
      );
      const verifiedAt =
        meta.tree === tree
          ? meta.verifiedAt
          : meta.earlier?.find((entry) => entry.tree === tree)?.verifiedAt;
      if (verifiedAt === undefined) return undefined;
      const inodes = yield* inodePaths(path.join(location.directory, `index.${tree}`));
      return inodes === undefined ? undefined : { inodes, verifiedAt };
    },
    Effect.orElseSucceed(() => undefined),
  );

  return {
    locate,
    checksum,
    fingerprint,
    claim,
    unchanged,
    attributesChanged,
    save,
    recordedInodes,
    inodePaths,
    markUnchanged,
    unchangedAt,
  };
};
