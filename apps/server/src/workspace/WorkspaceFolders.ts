import { graphemePrefix } from "@t3tools/shared/graphemes";

import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { PROJECT_TRACKED_FOLDERS_MAX, type ProjectTrackedFolder } from "@t3tools/contracts/project";
import { T3_PROJECT_FILE_NAME } from "@t3tools/contracts/t3ProjectFile";
import {
  type TaskFolder,
  type WorkspaceFolder,
  type WorkspaceListFoldersInput,
  type WorkspaceListFoldersResult,
  type WorkspaceScanFoldersInput,
  type WorkspaceScanFoldersResult,
  WorkspaceFoldersError,
} from "@t3tools/contracts/workspaceFolders";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isNetworkPath, isWindowsAbsolutePath } from "@t3tools/shared/path";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import { directoryCandidateNames } from "@t3tools/shared/directoryEntries";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { parseGitfileTarget } from "../project/worktreeContainer.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { isWithinRoot } from "./KnownWorkspaces.ts";
import * as TaskFolderStore from "./TaskFolderStore.ts";

/** A tracked folder a thread works in, besides its own cwd. */
export interface ThreadFolder {
  readonly name: string;
  readonly path: string;
  readonly isGitRepository: boolean;
  /** The folder `path` is a checkout of. Absent when `path` is that folder. */
  readonly repositoryPath?: string;
}

export interface ThreadWorkspace {
  readonly folders: ReadonlyArray<ThreadFolder>;
  /** Paths of the folders outside the thread's cwd, which an agent needs granted to reach. */
  readonly extraRoots: ReadonlyArray<string>;
  /** Shared linked-worktree VCS dirs outside cwd for mount-isolated sandboxes (kept out of extraRoots). */
  readonly vcsRoots?: ReadonlyArray<string>;
}

const EMPTY_WORKSPACE: ThreadWorkspace = { folders: [], extraRoots: [] };
// Each one costs a status per turn.
const THREAD_SUBMODULES_MAX = 32;

export class WorkspaceFolders extends Context.Service<
  WorkspaceFolders,
  {
    /**
     * The tracked folders a thread reaches. A thread in a task folder reaches that folder's
     * worktrees; one in a single worktree reaches none, since the project's checkouts are shared.
     */
    readonly forThread: (input: {
      readonly projectId: ProjectId;
      readonly worktreePath: string | null;
    }) => Effect.Effect<ThreadWorkspace, WorkspaceFoldersError>;
    /**
     * Submodules checked out inside the thread's cwd or its folders. Their repository owns how
     * they get there, so they are reviewed like the folders but never granted or announced.
     */
    readonly submodules: (input: {
      readonly projectId: ProjectId;
      readonly worktreePath: string | null;
      /** The thread's `forThread` folders; passed in so the project is walked once. */
      readonly folders: ReadonlyArray<ThreadFolder>;
    }) => Effect.Effect<ReadonlyArray<ThreadFolder>, WorkspaceFoldersError>;
    readonly list: (
      input: WorkspaceListFoldersInput,
    ) => Effect.Effect<WorkspaceListFoldersResult, WorkspaceFoldersError>;
    readonly scan: (
      input: WorkspaceScanFoldersInput,
    ) => Effect.Effect<WorkspaceScanFoldersResult, WorkspaceFoldersError>;
  }
>()("t3/workspace/WorkspaceFolders") {}

const DETECTION_CONCURRENCY = 8;
// Every scan in the process shares Node's 4 libuv workers. A folder macOS privacy protection
// guards holds one for about 5 s per call, so at most 2 probes run at once, leaving the rest free.
const probePermits = Semaphore.makeUnsafe(2);
const probe = probePermits.withPermits(1);
// What `ProjectTrackedFolder.name` allows.
const FOLDER_NAME_MAX = 128;
const boundedName = (name: string) => graphemePrefix(name.trim(), FOLDER_NAME_MAX).trimEnd();
const CODE_WORKSPACE_EXTENSION = ".code-workspace";

const decodeCodeWorkspace = Schema.decodeUnknownEffect(
  fromLenientJson(
    Schema.Struct({
      folders: Schema.Array(
        Schema.Struct({
          path: Schema.optional(Schema.String),
          name: Schema.optional(Schema.String),
        }),
      ),
    }),
  ),
);

const GIT_CONFIG_ESCAPES: Record<string, string> = { n: "\n", t: "\t", b: "\b" };
const GIT_CONFIG_SECTION = /^\s*\[((?:"(?:\\.|[^"\\])*"|[^\]"])*)\]/s;
const GIT_SUBMODULE_SECTION = /^submodule(?:\.([a-z0-9.-]*))?(?:\s+"((?:\\.|[^"\\])*)")?$/is;

/** Submodule paths a `.gitmodules` file declares, relative to its folder with `/` separators. */
export const parseGitmodulesPaths = (text: string): ReadonlyArray<string> => {
  const lines = text.split(/\r?\n/);
  const paths = new Map<string, string>();
  let submoduleName: string | undefined;
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    // Git allows a key, or another section, on the same line after a section header.
    let rest = lines[lineIndex] ?? "";
    let header = GIT_CONFIG_SECTION.exec(rest);
    while (header !== null) {
      const [, dottedName, quotedName] = GIT_SUBMODULE_SECTION.exec(header[1] ?? "") ?? [];
      const dotted = dottedName?.toLowerCase();
      const quoted = quotedName?.replace(/\\(.)/gs, "$1");
      submoduleName =
        dotted !== undefined && quoted !== undefined ? `${dotted}.${quoted}` : (dotted ?? quoted);
      rest = rest.slice(header[0].length);
      header = GIT_CONFIG_SECTION.exec(rest);
    }
    const entry = /^\s*([a-z][a-z0-9-]*)\s*=(.*)$/is.exec(rest);
    if (entry === null) continue;
    // Git's value syntax: unquoted whitespace at either end is dropped, `#` or `;` outside quotes
    // starts a comment, and a backslash escapes a character or continues onto the next line,
    // so every key's value is read even though only `path` is kept.
    let raw = entry[2] ?? "";
    let value = "";
    let blank = "";
    let quoted = false;
    for (let index = 0; index < raw.length; index++) {
      const char = raw[index] ?? "";
      if (!quoted && " \t\r".includes(char)) {
        if (value !== "") blank += char;
        continue;
      }
      if (!quoted && (char === "#" || char === ";")) break;
      value += blank;
      blank = "";
      if (char === '"') quoted = !quoted;
      else if (char !== "\\") value += char;
      else if (index === raw.length - 1) raw += lines[++lineIndex] ?? "";
      else {
        const next = raw[++index] ?? "";
        value += GIT_CONFIG_ESCAPES[next] ?? next;
      }
    }
    if (submoduleName !== undefined && entry[1]?.toLowerCase() === "path") {
      paths.set(submoduleName, value.replace(/\/+$/, ""));
    }
  }
  return [...paths.values()].filter((path) => path !== "");
};

// Only a regular file is read: a FIFO with no writer would block the read forever.
const readRegularFile = Effect.fnUntraced(function* (filePath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* probe(
    fileSystem.stat(filePath).pipe(
      Effect.filterOrFail((info) => info.type === "File"),
      Effect.flatMap(() => fileSystem.readFileString(filePath)),
    ),
  );
});

/** The submodule paths a `.gitmodules` file declares; fails when it cannot be read. */
const readDeclaredSubmodules = (fileSystem: FileSystem.FileSystem) => (filePath: string) =>
  readRegularFile(filePath).pipe(
    Effect.map(parseGitmodulesPaths),
    Effect.provideService(FileSystem.FileSystem, fileSystem),
  );
type DeclaredSubmodules = ReturnType<typeof readDeclaredSubmodules>;

// Dot-folders (`.venv`, `.cache`) are never looked inside. `includeHidden` keeps them as candidates
// so the caller can offer one that owns its own `.git` (`.github`, `.docs`).
const folderNames = (
  entries: ReadonlyArray<FileSystem.DirectoryEntry>,
  includeHidden: boolean = false,
) =>
  directoryCandidateNames(entries)
    .filter(
      (name) =>
        name !== ".git" && name !== "node_modules" && (includeHidden || !name.startsWith(".")),
    )
    .toSorted();

// Built once per operation: the probes share the caller's file system and path services.
const folderProbes = Effect.fnUntraced(function* (declaredSubmodules?: DeclaredSubmodules) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const declared = declaredSubmodules ?? readDeclaredSubmodules(fileSystem);

  const exists = (target: string) =>
    probe(fileSystem.exists(target)).pipe(Effect.orElseSucceed(() => false));

  // Sandboxes and containment checks work on what a path resolves to, not on a symlink's name.
  const realPath = (target: string) =>
    probe(fileSystem.realPath(target)).pipe(Effect.orElseSucceed(() => target));

  // A repository is a folder with its own `.git`; a folder deeper inside one is plain files.
  // Untraced: it runs once per folder inside the calling operation's span.
  const classify = Effect.fnUntraced(function* (
    folder: ProjectTrackedFolder,
  ): Effect.fn.Return<WorkspaceFolder> {
    if (yield* exists(path.join(folder.path, ".git"))) return { ...folder, state: "git" };
    return { ...folder, state: (yield* exists(folder.path)) ? "plain" : "missing" };
  });

  const stat = (target: string) =>
    probe(fileSystem.stat(target)).pipe(Effect.orElseSucceed(() => undefined));
  const gitEntry = (folder: string) => stat(path.join(folder, ".git"));
  // A T3 project can start below a Git root, where its own scan cannot see the .gitmodules file.
  const isDeclaredSubmodule = Effect.fnUntraced(function* (folder: string) {
    for (let parent = path.dirname(folder); ; parent = path.dirname(parent)) {
      if ((yield* gitEntry(parent)) !== undefined) {
        const declarations = yield* declared(path.join(parent, ".gitmodules")).pipe(
          Effect.orElseSucceed((): ReadonlyArray<string> => []),
        );
        const relative = path.relative(parent, folder).split(path.sep).join("/");
        return declarations.includes(relative);
      }
      if (path.dirname(parent) === parent) return false;
    }
  });
  const ownsHistory = Effect.fnUntraced(function* (
    folder: string,
    knownGitEntry?: FileSystem.File.Info,
  ) {
    const info = knownGitEntry ?? (yield* gitEntry(folder));
    if (info?.type === "Directory") return true;
    // Git itself only reads gitfiles up to 1 MiB.
    if (info?.type !== "File" || info.size > 1024n * 1024n) return false;
    const target = yield* probe(fileSystem.readFileString(path.join(folder, ".git"))).pipe(
      Effect.map(parseGitfileTarget),
      Effect.orElseSucceed(() => undefined),
    );
    if (target === undefined) return false;
    const checkout = yield* realPath(folder);
    const gitDir = path.resolve(checkout, target);
    // A linked worktree's metadata names the repository that owns its history.
    if (yield* exists(path.join(gitDir, "commondir"))) return false;
    const [head, objects, refs] = yield* Effect.all([
      stat(path.join(gitDir, "HEAD")),
      stat(path.join(gitDir, "objects")),
      stat(path.join(gitDir, "refs")),
    ]);
    return (
      head?.type === "File" &&
      objects?.type === "Directory" &&
      refs?.type === "Directory" &&
      !(yield* isDeclaredSubmodule(checkout))
    );
  });

  // Node may lstat an entry of unknown type. If it vanished, retry by name so siblings survive.
  const readEntries = (folder: string) =>
    probe(
      fileSystem
        .readDirectoryEntries(folder)
        .pipe(
          Effect.catchReason("PlatformError", "NotFound", () =>
            fileSystem
              .readDirectory(folder)
              .pipe(
                Effect.map((names) => names.map((name) => ({ name, type: "Unknown" as const }))),
              ),
          ),
        ),
    );

  return { exists, realPath, classify, stat, gitEntry, ownsHistory, readEntries, declared };
});

const readCodeWorkspaceFolders = Effect.fn("WorkspaceFolders.readCodeWorkspaceFolders")(function* (
  root: string,
  fileName: string,
) {
  const path = yield* Path.Path;
  const filePath = path.join(root, fileName);
  const document = yield* readRegularFile(filePath).pipe(
    Effect.flatMap(decodeCodeWorkspace),
    Effect.option,
  );
  if (Option.isNone(document)) return null;
  return document.value.folders.flatMap((folder) => {
    const folderPath = folder.path;
    if (folderPath === undefined || folderPath === "") return [];
    const resolved = path.resolve(root, folderPath);
    if (resolved !== resolved.trim()) return [];
    return [
      {
        path: resolved,
        name: boundedName(folder.name?.trim() ?? "") || boundedName(path.basename(resolved)),
      },
    ];
  });
});

/**
 * Finds the repositories under `workspaceRoot` and the folders its `.code-workspace` file lists.
 */
const scanFolders = Effect.fn("WorkspaceFolders.scan")(function* (
  input: WorkspaceScanFoldersInput,
  limit: number = PROJECT_TRACKED_FOLDERS_MAX,
  // Discovery only: folders it drops anyway, and its shared `.gitmodules` reads.
  discovery?: {
    readonly ignored: ReadonlyArray<string>;
    readonly declaredSubmodules: DeclaredSubmodules;
  },
): Effect.fn.Return<
  WorkspaceScanFoldersResult,
  WorkspaceFoldersError,
  FileSystem.FileSystem | Path.Path
> {
  const path = yield* Path.Path;
  const { exists, realPath, classify, stat, gitEntry, ownsHistory, readEntries, declared } =
    yield* folderProbes(discovery?.declaredSubmodules);
  const ignored = discovery?.ignored ?? [];
  const root = path.resolve(
    expandHomePath(input.workspaceRoot.trim(), yield* HostProcess.HomeDirectory),
  );
  const entries = yield* readEntries(root).pipe(
    Effect.mapError(
      // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error with no cause field; clients show only this detail
      () => new WorkspaceFoldersError({ operation: "scan", detail: `Could not read ${root}.` }),
    ),
  );
  // The first workspace file that reads is used: a broken one must not hide a valid one after it.
  let codeWorkspaceFile: string | null = null;
  let listed: ReadonlyArray<{ readonly path: string; readonly name: string }> | null = null;
  const workspaceFiles = entries
    .map(({ name }) => name)
    .filter((name) => name.endsWith(CODE_WORKSPACE_EXTENSION))
    .toSorted();
  for (const name of workspaceFiles) {
    listed = yield* readCodeWorkspaceFolders(root, name);
    if (listed !== null) {
      codeWorkspaceFile = name;
      break;
    }
  }
  // A worktree of another repository is that repository's, so only folders with their own
  // history are offered. A plain child is looked into once: wrappers keep repositories under
  // folders such as `src` or `packages`. Mix clones git dependencies into `deps`.
  const isMixProject = entries.some(({ name }) => name === "mix.exs");
  const realRoot = yield* realPath(root);
  const fileSystem = yield* FileSystem.FileSystem;
  const candidatesIn = Effect.fnUntraced(function* (
    folder: string,
    listing: ReadonlyArray<FileSystem.DirectoryEntry>,
  ) {
    const names =
      folder === root
        ? folderNames(listing, true).filter((name) => !isMixProject || name !== "deps")
        : folderNames(listing);
    if (!discovery) return { names, links: [] };
    const possibleLinks = listing.filter(
      ({ type }) => type === "SymbolicLink" || type === "Unknown",
    );
    if (possibleLinks.length === 0) return { names, links: [] };
    const candidates = new Set(names);
    const links = possibleLinks.filter(({ name }) => candidates.has(name));
    // Even stat(link/.git) can wake an external drive. Only automatic discovery skips
    // outward links, and the real-path check still decides which repositories are inside.
    const parent = folder === root ? realRoot : yield* realPath(folder);
    const external = yield* Effect.filter(
      links,
      ({ name }) =>
        probe(fileSystem.readLink(path.join(folder, name))).pipe(
          Effect.map((link) => {
            const target = path.resolve(parent, link);
            return !isWithinRoot(path, target, root) && !isWithinRoot(path, target, realRoot);
          }),
          Effect.orElseSucceed(() => false),
        ),
      { concurrency: DETECTION_CONCURRENCY },
    );
    for (const { name } of external) candidates.delete(name);
    return {
      names: [...candidates],
      links:
        ignored.length === 0
          ? []
          : links
              .filter(({ name }) => candidates.has(name))
              .map(({ name }) => path.join(folder, name)),
    };
  });
  const eligible = yield* candidatesIn(root, entries);
  const isIgnored = (folder: string) => ignored.some((entry) => isWithinRoot(path, folder, entry));
  const nestedRepositories = (folders: ReadonlyArray<string>) =>
    Effect.filter(folders, (folder) => ownsHistory(folder), {
      concurrency: DETECTION_CONCURRENCY,
    }).pipe(
      Effect.map((nested) =>
        nested.map((nestedPath) => ({
          path: nestedPath,
          name: boundedName(path.basename(nestedPath)),
        })),
      ),
    );
  const staged = yield* Effect.forEach(
    eligible.names,
    (name) => {
      const folderPath = path.join(root, name);
      return Effect.gen(function* () {
        const entry = yield* gitEntry(folderPath);
        if (entry !== undefined && (yield* ownsHistory(folderPath, entry)))
          return [{ path: folderPath, name: boundedName(name) }];
        if (entry !== undefined || name.startsWith(".")) return [];
        const listing = yield* readEntries(folderPath).pipe(Effect.orElseSucceed(() => []));
        const { names, links } = yield* candidatesIn(folderPath, listing);
        const nested = names.map((nestedName) => path.join(folderPath, nestedName));
        if (ignored.length === 0) return yield* nestedRepositories(nested);
        return { wrapper: folderPath, nested, links };
      });
    },
    { concurrency: DETECTION_CONCURRENCY },
  );
  // A folder link in or into an ignored folder is another spelling of a folder the scan dedupes
  // by sort order, so skipping ignored folders could change which spelling is kept.
  const realIgnored = yield* Effect.forEach(ignored, realPath);
  const overlapsIgnored = Effect.fnUntraced(function* (link: string) {
    if ((yield* stat(link))?.type !== "Directory") return false;
    if (isIgnored(link)) return true;
    const real = yield* realPath(link);
    return realIgnored.some(
      (entry) => isWithinRoot(path, real, entry) || isWithinRoot(path, entry, real),
    );
  });
  const links = [
    ...eligible.links,
    ...staged.flatMap((child) => (Array.isArray(child) ? [] : child.links)),
  ];
  const prunable =
    ignored.length > 0 &&
    !(yield* Effect.forEach(links, overlapsIgnored, { concurrency: DETECTION_CONCURRENCY })).some(
      Boolean,
    );
  const children = yield* Effect.forEach(
    staged,
    (child) =>
      Array.isArray(child)
        ? Effect.succeed(child)
        : !prunable
          ? nestedRepositories(child.nested)
          : isIgnored(child.wrapper)
            ? Effect.succeed([])
            : nestedRepositories(child.nested.filter((folder) => !isIgnored(folder))),
    { concurrency: DETECTION_CONCURRENCY },
  );
  const submodules = new Set(
    yield* declared(path.join(root, ".gitmodules")).pipe(
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    ),
  );
  const resolved = yield* Effect.forEach(
    [
      ...(listed ?? []).map((folder) => ({ ...folder, source: "code-workspace" as const })),
      ...children.flat().map((folder) => ({ ...folder, source: "child" as const })),
    ],
    (folder) => realPath(folder.path).pipe(Effect.map((real) => ({ folder, real }))),
    { concurrency: DETECTION_CONCURRENCY },
  );
  const seen = new Set<string>();
  const candidates = resolved.flatMap(({ folder, real }) => {
    // The scanned folder and its parents are never tracked, however a symlink names them.
    if (seen.has(real) || isWithinRoot(path, realRoot, real)) return [];
    seen.add(real);
    // Submodules follow their parent repository.
    return submodules.has(path.relative(root, folder.path).split(path.sep).join("/"))
      ? []
      : [folder];
  });
  // Capped after the missing ones are dropped: dead entries must not hide the folders that exist.
  const folders = yield* Effect.forEach(
    candidates,
    (folder) =>
      classify(folder).pipe(
        Effect.map((classified) =>
          classified.state === "missing"
            ? []
            : [{ ...folder, isGitRepository: classified.state === "git" }],
        ),
      ),
    { concurrency: DETECTION_CONCURRENCY },
  );
  return {
    workspaceRoot: root,
    isGitRepository: yield* exists(path.join(root, ".git")),
    codeWorkspaceFile: codeWorkspaceFile === null ? null : path.join(root, codeWorkspaceFile),
    folders: folders.flat().slice(0, limit),
  };
});

/**
 * The repositories inside a project folder, read from disk: the ones a scan finds there, less
 * those the project's `t3.json` leaves out. A folder outside it is never found this way, since
 * tracking one grants agents a place they could not reach before.
 */
export const discoverFolders = Effect.fn("WorkspaceFolders.discover")(function* (
  workspaceRoot: string,
): Effect.fn.Return<ReadonlyArray<ProjectTrackedFolder>, never, FileSystem.FileSystem | Path.Path> {
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  // One discovery reads each `.gitmodules` once; a failed read is tried again.
  const declarations = yield* Cache.makeWith(readDeclaredSubmodules(fileSystem), {
    capacity: 64,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
  });
  const declaredSubmodules: DeclaredSubmodules = (filePath) => Cache.get(declarations, filePath);
  const { realPath, ownsHistory } = yield* folderProbes(declaredSubmodules);
  const root = path.resolve(expandHomePath(workspaceRoot.trim(), yield* HostProcess.HomeDirectory));
  const ignored = (
    parseT3ProjectFile(
      yield* readRegularFile(path.join(root, T3_PROJECT_FILE_NAME)).pipe(
        Effect.orElseSucceed(() => ""),
      ),
    )?.ignoreRepositories ?? []
  ).map((entry) => path.resolve(root, entry));
  // Everything the scan could find would be dropped, so skip the walk.
  if (ignored.some((entry) => isWithinRoot(path, root, entry))) return [];
  // Uncapped: the folders outside the project are dropped below, and must not use up the room.
  const scan = yield* scanFolders({ workspaceRoot }, Number.POSITIVE_INFINITY, {
    ignored,
    declaredSubmodules,
  }).pipe(Effect.option);
  if (Option.isNone(scan)) return [];
  const realRoot = yield* realPath(root);
  const inside = yield* Effect.filter(
    scan.value.folders.filter(
      (folder) =>
        folder.isGitRepository &&
        !ignored.some((entry) => folder.path === entry || isWithinRoot(path, folder.path, entry)),
    ),
    // A link to a repository elsewhere is not inside the project, whatever its name says, and a
    // worktree a workspace file lists follows another repository.
    (folder) =>
      Effect.all([realPath(folder.path), ownsHistory(folder.path)]).pipe(
        Effect.map(
          ([real, owns]) => owns && real !== realRoot && isWithinRoot(path, real, realRoot),
        ),
      ),
    { concurrency: DETECTION_CONCURRENCY },
  );
  return inside.map((folder) => ({ path: folder.path, name: folder.name, discovered: true }));
});

/**
 * The found repositories, then the folders someone added. Someone chose the added ones, so the
 * found ones give way when both do not fit.
 */
export const mergeProjectFolders = (
  discovered: ReadonlyArray<ProjectTrackedFolder>,
  trackedFolders: ReadonlyArray<ProjectTrackedFolder>,
): ReadonlyArray<ProjectTrackedFolder> => {
  // Both lists already use resolved paths. Trimming would merge distinct folder names.
  const key = ({ path }: ProjectTrackedFolder) =>
    isWindowsAbsolutePath(path) ? path.toLowerCase() : path;
  const added = new Map<string, ProjectTrackedFolder>();
  for (const folder of trackedFolders) {
    if (added.size === PROJECT_TRACKED_FOLDERS_MAX) break;
    if (folder.discovered !== true && !added.has(key(folder))) added.set(key(folder), folder);
  }

  // Reserve each added folder's place until its discovered spelling actually fits.
  const found: ProjectTrackedFolder[] = [];
  let available = PROJECT_TRACKED_FOLDERS_MAX - added.size;
  for (const folder of discovered) {
    if (!added.delete(key(folder))) {
      if (available === 0) break;
      available--;
    }
    found.push(folder);
  }
  return [...found, ...added.values()];
};

/**
 * Every folder a project works in besides its own: the repositories found inside it now, then
 * the folders someone added. Read from disk each time, so a clone or a removal shows at once.
 */
export const projectFolders = Effect.fn("WorkspaceFolders.projectFolders")(function* (project: {
  readonly workspaceRoot: string;
  readonly trackedFolders: ReadonlyArray<ProjectTrackedFolder>;
}): Effect.fn.Return<
  ReadonlyArray<ProjectTrackedFolder>,
  never,
  FileSystem.FileSystem | Path.Path
> {
  return mergeProjectFolders(yield* discoverFolders(project.workspaceRoot), project.trackedFolders);
});

/** Whether two tracked lists name the same folders in the same order. */
export const sameProjectFolders = (
  left: ReadonlyArray<ProjectTrackedFolder>,
  right: ReadonlyArray<ProjectTrackedFolder>,
) =>
  left.length === right.length &&
  left.every((folder, index) => {
    const other = right[index]!;
    return (
      folder.path === other.path &&
      folder.name === other.name &&
      (folder.discovered === true) === (other.discovered === true)
    );
  });

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const taskFolders = yield* TaskFolderStore.TaskFolderStore;
  const git = yield* GitVcsDriver.GitVcsDriver;

  const { exists, realPath, classify, stat, gitEntry } = yield* folderProbes();
  const hostPlatform = yield* HostProcess.Platform;
  const lstat = (target: string) =>
    probe(fileSystem.lstat(target)).pipe(Effect.orElseSucceed(() => undefined));
  // Match TaskFolders path normalization: macOS accepts NFD/NFC interchangeably and Windows ignores case.
  const comparablePath = (target: string) => {
    const normalized = hostPlatform === "darwin" ? target.normalize("NFC") : target;
    return hostPlatform === "win32" ? normalized.toLowerCase() : normalized;
  };
  const isWithinNormalizedRoot = (candidate: string, root: string) =>
    isWithinRoot(path, comparablePath(candidate), comparablePath(root));

  const isGitCommonDir = Effect.fnUntraced(function* (candidate: string) {
    const [head, objects] = yield* Effect.all([
      stat(path.join(candidate, "HEAD")),
      stat(path.join(candidate, "objects")),
    ]);
    return head?.type === "File" && objects?.type === "Directory";
  });

  const gitCommonDir = Effect.fnUntraced(function* (dir: string) {
    const dotGit = path.join(dir, ".git");
    const info = yield* stat(dotGit);
    if (info?.type === "Directory") {
      return (yield* isGitCommonDir(dotGit)) ? dotGit : undefined;
    }
    if (info?.type !== "File" || info.size > 1024n * 1024n) return undefined;
    const raw = yield* probe(fileSystem.readFileString(dotGit)).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    const target = raw === undefined ? undefined : parseGitfileTarget(raw);
    if (target === undefined || isNetworkPath(target)) return undefined;
    const rawGitDir = path.resolve(dir, target);
    // Linked worktree admin dirs live under `<common>/worktrees/<name>`. Resolve the enclosing
    // common dir lexically first so a symlink planted in writable `worktrees/` cannot redirect auth.
    const parent = path.dirname(rawGitDir);
    if (path.basename(parent) === "worktrees") {
      const common = path.dirname(parent);
      if (yield* isGitCommonDir(common)) return common;
      // Standalone separate-git-dir repos can live under a folder named `worktrees`; reject if
      // `worktrees` or `<name>` itself was replaced by a symlink.
      const [parentInfo, leafInfo] = yield* Effect.all([lstat(parent), lstat(rawGitDir)]);
      if (parentInfo?.type !== "Directory" || leafInfo?.type !== "Directory") return undefined;
      return (yield* isGitCommonDir(rawGitDir)) ? rawGitDir : undefined;
    }
    if ((yield* lstat(rawGitDir))?.type !== "Directory") return undefined;
    return (yield* isGitCommonDir(rawGitDir)) ? rawGitDir : undefined;
  });

  const strictRealPath = (target: string) =>
    probe(fileSystem.realPath(target)).pipe(Effect.orElseSucceed(() => undefined));

  const authorizedGitRoot = Effect.fnUntraced(function* (anchor: string) {
    let current = anchor;
    for (;;) {
      // Stop at any existing `.git` entry so invalidating a nested repo's metadata cannot jump to an outer repo.
      if ((yield* lstat(path.join(current, ".git"))) !== undefined) {
        const gitDir = yield* gitCommonDir(current);
        return gitDir === undefined ? undefined : yield* strictRealPath(gitDir);
      }
      const parent = path.dirname(current);
      if (parent === current) return undefined;
      current = parent;
    }
  });

  // Linked Git worktrees store shared metadata outside the thread's writable roots. Bind
  // discovered targets to the trusted anchor outside writableRoots and grant only the canonical path.
  const linkedGitRoots = Effect.fnUntraced(function* (
    checkout: string,
    anchor: string,
    writableRoots: ReadonlyArray<string>,
  ) {
    const anchorReal = yield* strictRealPath(anchor);
    if (anchorReal === undefined) return [];
    if (writableRoots.some((root) => isWithinNormalizedRoot(anchorReal, root))) return [];
    const allowed = yield* authorizedGitRoot(anchorReal);
    if (allowed === undefined) return [];
    if (
      writableRoots.some(
        (root) => isWithinNormalizedRoot(allowed, root) || isWithinNormalizedRoot(root, allowed),
      )
    ) {
      return [];
    }
    const checkoutReal = yield* strictRealPath(checkout);
    if (checkoutReal === undefined) return [];
    const gitDir = yield* gitCommonDir(checkoutReal);
    if (gitDir === undefined) return [];
    const real = yield* strictRealPath(gitDir);
    if (real === undefined) return [];
    return comparablePath(real) === comparablePath(allowed) ? [allowed] : [];
  });

  const readProject = Effect.fn("WorkspaceFolders.readProject")(function* (projectId: ProjectId) {
    const row = yield* projects.get(projectId).pipe(
      Effect.mapError(
        // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error with no cause field; clients show only this detail
        () => new WorkspaceFoldersError({ operation: "list", detail: "Failed to read project." }),
      ),
    );
    if (Option.isNone(row)) {
      return yield* new WorkspaceFoldersError({
        operation: "list",
        detail: `Project ${projectId} was not found.`,
      });
    }
    return row.value;
  });

  const classifyAll = (folders: ReadonlyArray<ProjectTrackedFolder>) =>
    Effect.forEach(folders, classify, { concurrency: DETECTION_CONCURRENCY });
  const foldersOf = (project: {
    readonly workspaceRoot: string;
    readonly trackedFolders: ReadonlyArray<ProjectTrackedFolder>;
  }) =>
    projectFolders(project).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  // `identity` is `root` in the checkout the thread's was made from: it names the same submodule
  // in every worktree. `budget` is shared by one listing: a `.gitmodules` file is untrusted, and
  // one that repeats a path or links back to its parent would otherwise be walked without end.
  const submodulesBelow = (
    root: { readonly path: string; readonly identity: string },
    budget: { left: number; readonly visited: Set<string> },
  ): Effect.Effect<ReadonlyArray<ThreadFolder>> =>
    fileSystem.readFileString(path.join(root.path, ".gitmodules")).pipe(
      Effect.orElseSucceed(() => ""),
      Effect.flatMap((text) =>
        Effect.forEach(
          [...new Set(parseGitmodulesPaths(text))],
          Effect.fnUntraced(function* (relative) {
            const folder = path.resolve(root.path, relative);
            const identity = path.resolve(root.identity, relative);
            if (folder === root.path || !isWithinRoot(path, folder, root.path)) return [];
            // One that was never initialized is an empty folder.
            if (budget.left <= 0 || !(yield* exists(path.join(folder, ".git")))) return [];
            const real = yield* realPath(folder);
            // A committed symlink on the way must not lead the thread out of its repository.
            if (!isWithinRoot(path, real, yield* realPath(root.path))) return [];
            if (budget.left <= 0 || budget.visited.has(real)) return [];
            budget.visited.add(real);
            budget.left -= 1;
            return [
              {
                name: path.basename(folder),
                path: folder,
                isGitRepository: true,
                ...(identity === folder ? {} : { repositoryPath: identity }),
              },
              ...(yield* submodulesBelow({ path: folder, identity }, budget)),
            ];
          }),
          { concurrency: DETECTION_CONCURRENCY },
        ),
      ),
      Effect.map((found) => found.flat()),
    );

  const submodulesOf = Effect.fnUntraced(function* (
    roots: ReadonlyArray<{ readonly path: string; readonly identity: string }>,
  ) {
    const budget = {
      left: THREAD_SUBMODULES_MAX,
      visited: new Set(
        yield* Effect.forEach(roots, (root) => realPath(root.path), {
          concurrency: DETECTION_CONCURRENCY,
        }),
      ),
    };
    const found = yield* Effect.forEach(roots, (root) => submodulesBelow(root, budget), {
      concurrency: DETECTION_CONCURRENCY,
    });
    const taken = new Set(roots.map((root) => root.path));
    return found.flat().filter((folder) => !taken.has(folder.path));
  });

  // A tracked repository an agent checked out where the task folder would have put it, after the
  // folder was laid out. Only those inside the thread's own folder count: they need no grant.
  const checkedOutSince = Effect.fnUntraced(function* (cwd: string, taskFolder: TaskFolder) {
    const project = yield* readProject(taskFolder.projectId).pipe(Effect.option);
    if (Option.isNone(project)) return [];
    const recorded = new Set(
      taskFolder.repositories.flatMap((repository) => [
        repository.repositoryPath,
        repository.worktreePath,
      ]),
    );
    const found = yield* Effect.forEach(
      yield* foldersOf(project.value),
      Effect.fnUntraced(function* (folder) {
        if (recorded.has(folder.path) || !isWithinRoot(path, folder.path, taskFolder.anchor))
          return [];
        const checkout = path.join(taskFolder.root, path.relative(taskFolder.anchor, folder.path));
        if (recorded.has(checkout) || !(yield* exists(path.join(checkout, ".git")))) return [];
        const real = yield* realPath(checkout);
        if (real === cwd || !isWithinRoot(path, real, cwd)) return [];
        return [
          { name: folder.name, path: checkout, isGitRepository: true, repositoryPath: folder.path },
        ];
      }),
      { concurrency: DETECTION_CONCURRENCY },
    );
    return found.flat();
  });

  // A task folder's worktrees stand in for the tracked folders: the thread is told about, granted
  // and checkpoints only those, never the checkouts they were made from.
  const forTaskFolder = Effect.fnUntraced(function* (worktreePath: string, taskFolder: TaskFolder) {
    const cwd = yield* realPath(worktreePath);
    const recorded = taskFolder.repositories.map((repository) => ({
      name: repository.name,
      path: repository.worktreePath,
      isGitRepository: true,
      repositoryPath: repository.repositoryPath,
    }));
    const folders = [...recorded, ...(yield* checkedOutSince(cwd, taskFolder))];
    const outside = yield* Effect.forEach(
      folders,
      (folder) =>
        realPath(folder.path).pipe(
          Effect.map((real) => (isWithinRoot(path, real, cwd) ? [] : [folder.path, real])),
        ),
      { concurrency: DETECTION_CONCURRENCY },
    );
    return { folders, extraRoots: [...new Set(outside.flat())] };
  });

  const forThread: WorkspaceFolders["Service"]["forThread"] = Effect.fn(
    "WorkspaceFolders.forThread",
  )(function* (input) {
    if (input.worktreePath !== null) {
      const cwd = input.worktreePath;
      const taskFolder = yield* taskFolders
        .findContaining(cwd)
        .pipe(
          Effect.mapError(
            (cause) => new WorkspaceFoldersError({ operation: "list", detail: cause.detail }),
          ),
        );
      let base: ThreadWorkspace;
      let vcsPairs: ReadonlyArray<readonly [checkout: string, anchor: string]> = [];
      if (taskFolder === null) {
        base = EMPTY_WORKSPACE;
        if ((yield* gitEntry(cwd))?.type === "File") {
          const project = yield* readProject(input.projectId).pipe(Effect.option);
          if (Option.isSome(project)) vcsPairs = [[cwd, project.value.workspaceRoot]];
        }
      } else {
        base = yield* forTaskFolder(cwd, taskFolder);
        // Only recorded task-folder repositories may grant external Git metadata, never agent-created checkouts.
        vcsPairs = [
          ...(taskFolder.projectIsWorktree
            ? ([[taskFolder.projectPath, taskFolder.projectRoot]] as const)
            : []),
          ...taskFolder.repositories.map(
            (repository) => [repository.worktreePath, repository.repositoryPath] as const,
          ),
        ];
      }
      const writableRoots =
        vcsPairs.length === 0
          ? []
          : yield* Effect.forEach([cwd, ...base.extraRoots], strictRealPath, {
              concurrency: DETECTION_CONCURRENCY,
            });
      // An unresolved writable root could overlap the Git metadata unseen, so nothing is granted.
      const gitRoots = writableRoots.every((root) => root !== undefined)
        ? yield* Effect.forEach(
            vcsPairs,
            ([checkout, anchor]) => linkedGitRoots(checkout, anchor, writableRoots),
            { concurrency: DETECTION_CONCURRENCY },
          )
        : [];
      const vcsRoots = [...new Set(gitRoots.flat())];
      return base.folders.length === 0 && base.extraRoots.length === 0 && vcsRoots.length === 0
        ? EMPTY_WORKSPACE
        : {
            folders: base.folders,
            extraRoots: base.extraRoots,
            ...(vcsRoots.length === 0 ? {} : { vcsRoots }),
          };
    }
    const project = yield* readProject(input.projectId);
    const tracked = yield* foldersOf(project);
    if (tracked.length === 0) return EMPTY_WORKSPACE;
    const folders = (yield* classifyAll(tracked)).flatMap((folder) =>
      folder.state === "missing"
        ? []
        : [{ name: folder.name, path: folder.path, isGitRepository: folder.state === "git" }],
    );
    const projectRoot = yield* realPath(project.workspaceRoot);
    // Both spellings are granted: agents are told the stored path, sandboxes check the real one.
    const outside = yield* Effect.forEach(
      folders,
      (folder) =>
        realPath(folder.path).pipe(
          Effect.map((real) => (isWithinRoot(path, real, projectRoot) ? [] : [folder.path, real])),
        ),
      { concurrency: DETECTION_CONCURRENCY },
    );
    return { folders, extraRoots: [...new Set(outside.flat())] };
  });

  const submodules: WorkspaceFolders["Service"]["submodules"] = Effect.fn(
    "WorkspaceFolders.submodules",
  )(function* (input) {
    // A worktree can outlive its project record; its submodules are then named by where they are.
    const projectRoot = yield* readProject(input.projectId).pipe(
      Effect.map((project) => path.resolve(project.workspaceRoot)),
      Effect.option,
    );
    const own = input.worktreePath === null ? null : path.resolve(input.worktreePath);
    const root = own ?? Option.getOrNull(projectRoot);
    if (root === null) return [];
    const identity = Option.getOrElse(projectRoot, () => root);
    return yield* submodulesOf([
      { path: root, identity },
      ...input.folders.flatMap((folder) =>
        folder.isGitRepository
          ? [{ path: folder.path, identity: folder.repositoryPath ?? folder.path }]
          : [],
      ),
    ]);
  });

  const list: WorkspaceFolders["Service"]["list"] = Effect.fn("WorkspaceFolders.list")(
    function* (input) {
      const project = yield* readProject(input.projectId);
      const folders = yield* classifyAll(yield* foldersOf(project));
      return {
        folders: yield* Effect.forEach(
          folders,
          (folder) =>
            folder.state !== "git"
              ? Effect.succeed(folder)
              : git
                  .execute({
                    operation: "WorkspaceFolders.list.hasCommits",
                    cwd: folder.path,
                    args: ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
                    allowNonZeroExit: true,
                  })
                  .pipe(
                    // With `--quiet`, an unresolved HEAD exits 1; a broken repository exits 128.
                    Effect.map((result) =>
                      result.exitCode === 1 ? { ...folder, hasCommits: false } : folder,
                    ),
                    // Unknown: leave it to the worktree plan, which checks again.
                    Effect.orElseSucceed(() => folder),
                  ),
          { concurrency: DETECTION_CONCURRENCY },
        ),
      };
    },
  );

  const scan: WorkspaceFolders["Service"]["scan"] = (input) =>
    scanFolders(input).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  return WorkspaceFolders.of({ forThread, submodules, list, scan });
});

export const layer = Layer.effect(WorkspaceFolders, make);
