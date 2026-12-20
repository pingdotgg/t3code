import { OrchestratorMcpFailure, ThreadHandoffError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as IgnoreFile from "effect/IgnoreFile";
import * as Path from "effect/Path";
import * as PathFilter from "effect/PathFilter";
import * as Tar from "tar";

import { MAX_HANDOFF_BUNDLE_BYTES } from "./HandoffGit.ts";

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
            // tar's portable mode keeps setuid/setgid/sticky bits that unpack rejects.
            onWriteEntry: (entry) => {
              if (entry.stat) entry.stat.mode &= ~0o7000;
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

export const unpack = Effect.fn("HandoffScratch.unpack")(function* (file: string, cwd: string) {
  const paths = new Set<string>();
  let bytes = 0;
  let refused = false;
  const invalid = new OrchestratorMcpFailure({
    code: "invalid_request",
    message: "The No project folder could not be unpacked safely.",
  });
  const fs = yield* FileSystem.FileSystem;
  const archive = yield* fs.readFile(file).pipe(Effect.mapError(() => invalid));
  // pack always starts with the "./" directory. Reject compression before tar can auto-detect it.
  if (archive.byteLength > MAX_HANDOFF_BUNDLE_BYTES || archive[0] !== 0x2e || archive[1] !== 0x2f) {
    return yield* invalid;
  }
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
