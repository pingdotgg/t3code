import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { ServerConfig } from "../config.ts";

/** Where No project threads keep their folders, whether or not this T3 home allows them. */
export const scratchFolderRoot = (baseDir: string, path: Path.Path) =>
  path.resolve(baseDir, "scratch");

export class OutsideProjectRootsError extends Schema.TaggedError<OutsideProjectRootsError>()(
  "OutsideProjectRootsError",
  {
    field: Schema.String,
    roots: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `${this.field} must be a folder inside one of this environment's project roots (${this.roots.join(", ")}). Ask the user to add a project elsewhere from the app.`;
  }
}

/**
 * Folders an MCP client may make or clone a project in: the projects folder, the T3 home's own
 * project, worktree and scratch folders, and the folders `T3CODE_PROJECT_ROOTS` adds (separated
 * like PATH). People add projects anywhere from the app or `t3 project add`; this bounds only
 * what an agent or a linked environment can register.
 */
const projectRoots = Effect.gen(function* () {
  const path = yield* Path.Path;
  const config = yield* ServerConfig;
  const home = yield* HostProcess.HomeDirectory;
  const separator = (yield* HostProcess.Platform) === "win32" ? ";" : ":";
  const extra = Option.getOrUndefined(
    yield* Config.String("T3CODE_PROJECT_ROOTS").pipe(
      Config.option,
      Effect.orElseSucceed(Option.none),
    ),
  );
  return [
    path.join(home, "Documents", "Projects"),
    path.join(home, ".claude"),
    path.resolve(config.baseDir, "projects"),
    config.worktreesDir,
    scratchFolderRoot(config.baseDir, path),
    ...(extra ?? "")
      .split(separator)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0)
      .map((entry) => path.resolve(expandHomePath(entry, home))),
  ];
});

/** The path with its nearest existing ancestor's links resolved, so a link cannot leave a root. */
const realish = Effect.fn("projectRoots.realish")(function* (
  path: Path.Path,
  fileSystem: FileSystem.FileSystem,
  target: string,
) {
  let existing = target;
  const rest: Array<string> = [];
  while (!(yield* fileSystem.exists(existing).pipe(Effect.orElseSucceed(() => false)))) {
    const parent = path.dirname(existing);
    if (parent === existing) return target;
    rest.unshift(path.basename(existing));
    existing = parent;
  }
  const real = yield* fileSystem.realPath(existing).pipe(Effect.orElseSucceed(() => existing));
  return path.join(real, ...rest);
});

/** Refuses a project folder outside every project root, or a root itself. */
export const assertInsideProjectRoots = Effect.fn("assertInsideProjectRoots")(function* (
  requested: string,
  field: string,
) {
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const home = yield* HostProcess.HomeDirectory;
  const windows = (yield* HostProcess.Platform) === "win32";
  const caseFold = (value: string) => (windows ? value.toLowerCase() : value);
  const target = yield* realish(
    path,
    fileSystem,
    path.resolve(expandHomePath(requested.trim(), home)),
  );
  const roots = yield* Effect.forEach(yield* projectRoots, (root) =>
    realish(path, fileSystem, path.resolve(root)),
  );
  const inside = roots.some((root) => {
    const relative = path.relative(caseFold(root), caseFold(target));
    return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative);
  });
  if (inside) return;
  return yield* new OutsideProjectRootsError({ field, roots });
});
