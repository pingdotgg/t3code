import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";

import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ThreadHandoffError } from "@t3tools/contracts/peerLink";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as IgnoreFile from "effect/IgnoreFile";
import * as Path from "effect/Path";
import * as PathFilter from "effect/PathFilter";
import type * as PlatformError from "effect/PlatformError";
import * as Tar from "tar";

import { type HandoffGit, MAX_HANDOFF_BUNDLE_BYTES } from "./HandoffGit.ts";

const gzip = NodeUtil.promisify(NodeZlib.gzip);
const gunzip = NodeUtil.promisify(NodeZlib.gunzip);
const MAX_ENTRIES = 10_000;
const tooLarge = new ThreadHandoffError({
  reason: "refused",
  message:
    "The No project folder exceeds the move limit of 50 MiB or 10,000 entries, or more than 10,000 folders in it would stay behind.",
});

const invalidName = (name: string) =>
  !name ||
  name === "." ||
  name === ".." ||
  name.toLowerCase() === ".git" ||
  name.includes("\\") ||
  name.includes(":");

const unsupported = new ThreadHandoffError({
  reason: "refused",
  message: "A No project move cannot include links or special files.",
});

const unreadable = (cause: PlatformError.PlatformError) =>
  Effect.fail(
    new ThreadHandoffError({
      reason: "failed",
      message: "Could not read the No project folder.",
      cause,
    }),
  );

/** Lists what a move carries. Refuses a folder that cannot move or would leave unsaved work. */
export const scan = Effect.fn("HandoffScratch.scan")(
  function* (
    root: string,
    folder: string | null,
    inspectNested: HandoffGit["Service"]["inspectNested"],
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // Never walk the shared scratch root, a replacement symlink, or an unrelated workspace.
    if (
      folder === null ||
      path.dirname(path.resolve(folder)) !== path.resolve(root) ||
      (yield* fs.lstat(folder)).type !== "Directory"
    ) {
      return yield* new ThreadHandoffError({
        reason: "refused",
        message: "This thread needs its own No project folder to move.",
      });
    }

    // Include the root for an empty folder. Prefix each name so tar treats a leading @ literally.
    const paths = ["./"];
    const repositories: Array<string> = [];
    let bytes = 0;
    let searched = 0;
    // Without rules a folder stays behind and is only searched for repositories.
    const pending: Array<{ dir: string; rules: PathFilter.PathFilter | null }> = [
      { dir: "", rules: PathFilter.empty },
    ];
    while (pending.length) {
      const { dir, rules } = pending.pop()!;
      if (rules === null && ++searched > MAX_ENTRIES) return yield* tooLarge;
      const entries = yield* fs.readDirectoryEntries(path.join(folder, dir));
      let ignored = rules;
      if (rules && entries.some((entry) => entry.name === ".gitignore" && entry.type === "File")) {
        const file = path.join(folder, dir, ".gitignore");
        if (Number((yield* fs.lstat(file)).size) > MAX_HANDOFF_BUNDLE_BYTES) return yield* tooLarge;
        ignored = PathFilter.concat(
          rules,
          IgnoreFile.gitignore(yield* fs.readFileString(file), { scope: dir }),
        );
      }
      for (const { name, type } of entries) {
        const relative = dir ? `${dir}/${name}` : name;
        const directory = type === "Directory";
        const repository =
          directory &&
          name !== "node_modules" &&
          (yield* fs.exists(path.join(folder, relative, ".git")));
        if (repository) {
          const { unsaved, commit } = yield* inspectNested(path.join(folder, relative));
          const label = relative.slice(0, 200).replace(/[\x00-\x1f\x7f`]/g, "?");
          if (unsaved !== undefined) {
            return yield* new ThreadHandoffError({
              reason: "refused",
              message: `Git repositories inside a No project folder stay behind, and "${label}" ${unsaved}. Commit and push any work in it, or delete it if nobody needs it, then move again.`,
            });
          }
          repositories.push(`- \`${label}\` at commit ${commit}`);
        }
        if (
          repository ||
          ignored === null ||
          PathFilter.excludes(ignored, relative, { directory }) ||
          name === "node_modules" ||
          name === ".env" ||
          name.startsWith(".env.")
        ) {
          if (directory && name !== "node_modules" && name !== ".git") {
            pending.push({ dir: relative, rules: null });
          }
          continue;
        }
        if (invalidName(name)) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: `Cannot move "${relative}". No project moves exclude Git repositories and names with colons or backslashes.`,
          });
        }
        if (!directory && type !== "File") return yield* unsupported;
        if (directory) pending.push({ dir: relative, rules: ignored });
        else bytes += Number((yield* fs.lstat(path.join(folder, relative))).size);
        if (bytes > MAX_HANDOFF_BUNDLE_BYTES || paths.length > MAX_ENTRIES) return yield* tooLarge;
        paths.push(`./${relative}`);
      }
    }
    return { cwd: folder, paths, repositories };
  },
  Effect.catchTags({ PlatformError: unreadable }),
);

/** Tells the person and the agent there which repositories stayed. Unknown after a restart. */
export const leftBehind = (repositories?: ReadonlyArray<string>): ReadonlyArray<string> => {
  if (repositories === undefined) {
    return [
      "Any Git repositories in this thread's folder did not move. They are still on the source machine.",
    ];
  }
  if (repositories.length === 0) return [];
  const more = repositories.length - 20;
  return [
    [
      "These Git repositories did not move. They are still in this thread's folder on the source machine, with any later changes, ignored files and local tags. Clone them again if they are needed:\n",
      ...repositories.slice(0, 20),
      ...(more > 0 ? [`- and ${more} more`] : []),
    ].join("\n"),
  ];
};

export const pack = Effect.fn("HandoffScratch.pack")(
  function* (
    root: string,
    folder: string | null,
    outDir: string,
    inspectNested: HandoffGit["Service"]["inspectNested"],
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { cwd, paths, repositories } = yield* scan(root, folder, inspectNested);
    const bundlePath = path.join(outDir, "scratch.tar");
    let refused = false;
    yield* Effect.tryPromise({
      try: () =>
        Tar.create(
          {
            cwd,
            file: bundlePath,
            noDirRecurse: true,
            portable: true,
            strict: true,
            // Check tar's own stat before its async packer queues hardlinks, which can stall forever.
            filter: (_, stat) => {
              if ("isFile" in stat && (stat.isDirectory() || (stat.isFile() && stat.nlink === 1))) {
                return true;
              }
              refused = true;
              return false;
            },
          },
          paths,
        ),
      catch: (cause) =>
        new ThreadHandoffError({
          reason: "failed",
          message: "Could not pack the No project folder.",
          cause,
        }),
    });
    if (refused) return yield* unsupported;
    const bundleBytes = Number((yield* fs.stat(bundlePath)).size);
    if (bundleBytes > MAX_HANDOFF_BUNDLE_BYTES) return yield* tooLarge;
    return { bundlePath, bundleBytes, repositories };
  },
  Effect.catchTags({ PlatformError: unreadable }),
);

const compress = (bytes: Uint8Array) =>
  Effect.promise(() => gzip(bytes, { level: 1 }).catch(() => bytes));

export const forUpload = Effect.fn("HandoffScratch.forUpload")(function* (
  archive: Uint8Array,
  acceptsGzip: boolean,
) {
  const raw = { bytes: archive, name: "scratch.tar", mimeType: "application/x-tar" };
  if (!acceptsGzip) return raw;
  // Skip the full pass if samples across a large archive save less than 1%.
  if (archive.byteLength > 1024 * 1024) {
    const sample = Buffer.concat(
      [0.25, 0.5, 0.75].map((fraction) => {
        const start = Math.floor(archive.byteLength * fraction);
        return archive.subarray(start, start + 16 * 1024);
      }),
    );
    if ((yield* compress(sample)).byteLength >= sample.byteLength * 0.99) return raw;
  }
  const bytes = yield* compress(archive);
  return bytes.byteLength < archive.byteLength
    ? { bytes, name: "scratch.tar.gz", mimeType: "application/gzip" }
    : raw;
});

export const unpack = Effect.fn("HandoffScratch.unpack")(function* (file: string, cwd: string) {
  const paths = new Set<string>();
  let bytes = 0;
  let refused = false;
  const invalid = new OrchestratorMcpFailure({
    code: "invalid_request",
    message: "The No project folder could not be unpacked safely.",
  });
  const fs = yield* FileSystem.FileSystem;
  const upload = yield* fs.readFile(file).pipe(Effect.mapError(() => invalid));
  if (upload.byteLength > MAX_HANDOFF_BUNDLE_BYTES) return yield* invalid;
  const archive =
    upload[0] === 0x1f && upload[1] === 0x8b
      ? yield* Effect.tryPromise({
          try: () => gunzip(upload, { maxOutputLength: MAX_HANDOFF_BUNDLE_BYTES }),
          catch: () => invalid,
        })
      : upload;
  // pack starts with "./". Never let tar auto-detect another layer of compression.
  if (archive[0] !== 0x2e || archive[1] !== 0x2f) return yield* invalid;
  yield* Effect.callback<void, OrchestratorMcpFailure>((resume) => {
    const extractor = Tar.extract({
      cwd,
      strict: true,
      preserveOwner: false,
      keep: true,
      zstd: false,
      brotli: false,
      filter: (name, entry) => {
        const relative = name.replace(/^\.\//, "").replace(/\/$/, "");
        if (name === "./" && "type" in entry && entry.type === "Directory") return false;
        bytes += entry.size;
        if (
          !("type" in entry) ||
          (entry.type !== "File" && entry.type !== "Directory") ||
          ((entry.mode ?? 0) & 0o7000) !== 0 ||
          relative.split("/").some(invalidName) ||
          paths.has(relative) ||
          paths.size >= MAX_ENTRIES ||
          bytes > MAX_HANDOFF_BUNDLE_BYTES
        ) {
          refused = true;
        }
        if (!refused) paths.add(relative);
        return !refused;
      },
    });
    extractor.on("error", () => resume(Effect.fail(invalid)));
    extractor.once("close", () => resume(Effect.void));
    extractor.end(Buffer.from(archive.buffer, archive.byteOffset, archive.byteLength));
  });
  if (refused) return yield* invalid;
  // The destination filesystem decides which names collide. Every archived entry must survive.
  const written = yield* fs
    .readDirectory(cwd, { recursive: true })
    .pipe(Effect.mapError(() => invalid));
  if (
    written.length !== paths.size ||
    written.some((name) => !paths.has(name.replaceAll("\\", "/")))
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        "The destination cannot preserve all file names in this folder. Check for names that differ only by case.",
    });
  }
});
