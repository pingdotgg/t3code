import { isNetworkPath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

const MAX_SYMLINKS = 40;

/** The part of FileSystem used here, so callers can bound each call. */
export type LinkInspector = Pick<FileSystem.FileSystem, "readLink"> & {
  readonly lstat: (
    path: string,
  ) => Effect.Effect<Pick<FileSystem.File.Info, "type">, PlatformError.PlatformError>;
};

export const resolveLocalDirectory = Effect.fn("resolveLocalDirectory")(function* (
  folder: string,
  path: Path.Path,
  fileSystem: LinkInspector,
): Effect.fn.Return<
  { kind: "local"; path: string } | { kind: "network" } | { kind: "not_directory" },
  PlatformError.PlatformError
> {
  if (isNetworkPath(folder)) return { kind: "network" };
  const separator = path.sep === "\\" ? /[/\\]/ : "/";
  let directory = path.parse(folder).root;
  const pending = folder.slice(directory.length).split(separator).reverse();
  let links = 0;
  while (pending.length > 0) {
    const component = pending.pop();
    if (component === undefined || component === "" || component === ".") continue;
    if (component === "..") {
      directory = path.dirname(directory);
      continue;
    }
    // lstat only avoids following the final component, so inspect each ancestor in order.
    const candidate = path.join(directory, component);
    if (isNetworkPath(candidate)) return { kind: "network" };
    const info = yield* fileSystem.lstat(candidate);
    if (info.type === "Directory") {
      directory = candidate;
      continue;
    }
    if (info.type !== "SymbolicLink") return { kind: "not_directory" };
    if (++links > MAX_SYMLINKS) {
      return yield* PlatformError.systemError({
        _tag: "InvalidData",
        module: "FileSystem",
        method: "resolveLocalDirectory",
        pathOrDescriptor: folder,
        description: "Too many symbolic links",
      });
    }
    const target = yield* fileSystem.readLink(candidate);
    if (isNetworkPath(target)) return { kind: "network" };
    const { root } = path.parse(target);
    if (root !== "") {
      directory = path.resolve(directory, root);
      if (isNetworkPath(directory)) return { kind: "network" };
    }
    pending.push(...target.slice(root.length).split(separator).reverse());
  }
  return { kind: "local", path: directory };
});
