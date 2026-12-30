import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ThreadHandoffError } from "@t3tools/contracts/peerLink";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as IgnoreFile from "effect/IgnoreFile";
import * as Path from "effect/Path";
import * as PathFilter from "effect/PathFilter";
import type * as PlatformError from "effect/PlatformError";
import * as Tar from "tar";

import { type HandoffGit, MAX_HANDOFF_BUNDLE_BYTES, type NestedRepository } from "./HandoffGit.ts";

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

const unreadable = (cause: PlatformError.PlatformError) =>
  Effect.fail(
    new ThreadHandoffError({
      reason: "failed",
      message: "Could not read the No project folder.",
      cause,
    }),
  );

interface Skipped {
  readonly path: string;
  readonly repository?: NestedRepository;
}

/** What a move of the folder carries, and what it leaves behind. */
const scan = Effect.fn("HandoffScratch.scan")(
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
    const skipped: Array<Skipped> = [];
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
          directory &&
          name !== "node_modules" &&
          (yield* fs.exists(path.join(folder, relative, ".git")))
        ) {
          const repository = yield* inspectNested(path.join(folder, relative));
          skipped.push({ path: relative, repository });
          continue;
        }
        if (
          PathFilter.excludes(ignored, relative, { directory }) ||
          name === "node_modules" ||
          name === ".env" ||
          name.startsWith(".env.")
        ) {
          skipped.push({ path: relative });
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
    return { folder, paths, skipped };
  },
  Effect.catchTags({ PlatformError: unreadable }),
);

/** Fails with the reason when the folder cannot move, or would leave unsaved work behind. */
export const check = Effect.fn("HandoffScratch.check")(function* (
  ...args: Parameters<typeof scan>
) {
  const scanned = yield* scan(...args);
  const unsaved = scanned.skipped.flatMap(({ path, repository }) =>
    repository?.unsaved ? [`"${path}" ${repository.unsaved}`] : [],
  );
  if (unsaved.length > 0) {
    return yield* new ThreadHandoffError({
      reason: "refused",
      message: `Git repositories inside a No project folder do not move, and work in them would stay behind: ${listed(unsaved, 5).join(", ")}. Commit and push it, or delete the repository if nobody needs it, then move again.`,
    });
  }
  return scanned;
});

const listed = (items: ReadonlyArray<string>, limit: number) =>
  items.length > limit ? [...items.slice(0, limit), `and ${items.length - limit} more`] : items;

/** Tells the person and the agent there what stayed here, or null when everything moved. */
export const leftBehind = (...args: Parameters<typeof scan>) =>
  scan(...args).pipe(
    Effect.map(({ folder, skipped }) => {
      if (skipped.length === 0) return null;
      const name = (path: string) => `- \`${path.replace(/[\x00-\x1f\x7f`]/g, "?")}\``;
      const repositories = skipped.flatMap(({ path, repository }) =>
        repository === undefined
          ? []
          : [
              `${name(path)}: ${repository.remoteUrl ?? "no remote"}${repository.commit === null ? "" : ` at commit ${repository.commit}`}`,
            ],
      );
      const files = skipped.flatMap(({ path, repository }) =>
        repository === undefined ? [name(path)] : [],
      );
      return [
        `Some of this thread's folder did not move. It is still on the source machine in \`${folder}\`.`,
        ...(repositories.length === 0
          ? []
          : [
              "Git repositories, with any files they ignore. Clone them again if they are needed:",
              listed(repositories, 100).join("\n"),
            ]),
        ...(files.length === 0
          ? []
          : ["Ignored files, `.env` files and `node_modules`:", listed(files, 100).join("\n")]),
      ].join("\n\n");
    }),
    // A retry can outlive the folder. Never let the list go missing without a word.
    Effect.orElseSucceed(
      () =>
        "Git repositories, ignored files, `.env` files and `node_modules` in this thread's folder did not move. The folder could not be read again to list them.",
    ),
  );

export const pack = Effect.fn("HandoffScratch.pack")(
  function* (outDir: string, ...args: Parameters<typeof scan>) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { folder, paths } = yield* check(...args);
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
  Effect.catchTags({ PlatformError: unreadable }),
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
