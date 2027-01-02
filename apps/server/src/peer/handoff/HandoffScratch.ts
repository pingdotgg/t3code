import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";

import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ThreadHandoffError } from "@t3tools/contracts/peerLink";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as IgnoreFile from "effect/IgnoreFile";
import * as Path from "effect/Path";
import * as PathFilter from "effect/PathFilter";
import * as Tar from "tar";

import { MAX_HANDOFF_BUNDLE_BYTES } from "./HandoffGit.ts";

const gzip = NodeUtil.promisify(NodeZlib.gzip);
const gunzip = NodeUtil.promisify(NodeZlib.gunzip);
const MAX_ENTRIES = 10_000;
const tooLarge = new ThreadHandoffError({
  reason: "refused",
  message: "The No project folder exceeds the move limit of 50 MiB or 10,000 entries.",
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

export const pack = Effect.fn("HandoffScratch.pack")(
  function* (root: string, folder: string | null, outDir: string) {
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
    let bytes = 0;
    const pending = [{ dir: "", rules: PathFilter.empty }];
    while (pending.length) {
      const { dir, rules } = pending.pop()!;
      const entries = yield* fs.readDirectoryEntries(path.join(folder, dir));
      let ignored = rules;
      if (entries.some((entry) => entry.name === ".gitignore" && entry.type === "File")) {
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
        if (
          PathFilter.excludes(ignored, relative, { directory }) ||
          name === "node_modules" ||
          name === ".env" ||
          name.startsWith(".env.")
        )
          continue;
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
    const bundlePath = path.join(outDir, "scratch.tar");
    let refused = false;
    yield* Effect.tryPromise({
      try: () =>
        Tar.create(
          {
            cwd: folder,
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
    return { bundlePath, bundleBytes };
  },
  Effect.catchTags({
    PlatformError: (cause) =>
      Effect.fail(
        new ThreadHandoffError({
          reason: "failed",
          message: "Could not read the No project folder.",
          cause,
        }),
      ),
  }),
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
