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
import { isWindowsAbsolutePath } from "@t3tools/shared/path";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import { directoryCandidateNames } from "@t3tools/shared/directoryEntries";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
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
}

interface FolderReading {
  readonly state: WorkspaceFolder["state"];
  readonly real: string;
}

const EMPTY_WORKSPACE: ThreadWorkspace = { folders: [], extraRoots: [] };
// Each one costs a status per turn.
const THREAD_SUBMODULES_MAX = 32;

/** The OS has not answered for a scanned folder, so what it holds is unknown rather than nothing. */
export class FolderScanStalledError extends Schema.TaggedError<FolderScanStalledError>()(
  "FolderScanStalledError",
  { root: Schema.String },
) {
  override get message(): string {
    return `Reading the folders in ${this.root} is taking too long.`;
  }
}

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
      /** Fail when the disk does not answer, instead of using the folders already known. */
      readonly requireScan?: boolean;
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
// Every scan in the process shares Node's 4 libuv workers, and a started file call can't be
// cancelled (5 s in a folder macOS guards, for good on a dead mount). At most 2 probes run at once.
// While one is slow a third may start, and no root ever has more than 2, so a stuck project leaves
// room for the others and Node keeps a worker.
const PROBE_SLOTS = 2;
const PROBE_SLOW_MS = 1_000;
const PROBE_LIMIT_MS = 10_000;
const probeSlots = Semaphore.makeUnsafe(PROBE_SLOTS);
const rootSlots = new Map<string, { readonly slots: Semaphore.Semaphore; users: number }>();
interface RunningProbe {
  readonly root: string;
  readonly queued: boolean;
  readonly startedAt: number;
  slow: boolean;
}
const runningProbes = new Set<RunningProbe>();
const openSlots = () => PROBE_SLOTS + ([...runningProbes].some((probe) => probe.slow) ? 1 : 0);

/** Runs file calls for `root`. Without `queued` they never wait for another root's. */
const probeIn = (root: string, queued = true) => {
  const run = <A, E, R>(call: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.map(Clock.currentTimeMillis, (startedAt) => {
        const running: RunningProbe = { root, queued, startedAt, slow: false };
        runningProbes.add(running);
        return running;
      }),
      () => Effect.uninterruptible(call),
      (running) =>
        Effect.suspend(() => {
          runningProbes.delete(running);
          return running.slow ? probeSlots.resize(openSlots()) : Effect.void;
        }),
    );
  return <A, E, R>(call: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const own = rootSlots.get(root) ?? { slots: Semaphore.makeUnsafe(PROBE_SLOTS), users: 0 };
        own.users += 1;
        rootSlots.set(root, own);
        return own;
      }),
      (own) => own.slots.withPermit(queued ? probeSlots.withPermit(run(call)) : run(call)),
      (own) =>
        Effect.sync(() => {
          own.users -= 1;
          if (own.users === 0) rootSlots.delete(root);
        }),
    );
};
type Probe = ReturnType<typeof probeIn>;

/** Fails once `root`'s own probe, or every slot it could wait for, has been held past the limit. */
const failWhenStalled =
  (root: string, queued = true) =>
  <A, E, R>(scan: Effect.Effect<A, E, R>): Effect.Effect<A, E | FolderScanStalledError, R> => {
    const check = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const shared = [...runningProbes].filter((probe) => probe.queued);
      const slow = shared.filter((probe) => !probe.slow && now - probe.startedAt >= PROBE_SLOW_MS);
      if (slow.length > 0) {
        for (const probe of slow) probe.slow = true;
        yield* probeSlots.resize(openSlots());
      }
      const own = [...runningProbes].filter((probe) => probe.root === root);
      const since =
        own.length > 0
          ? Math.min(...own.map((probe) => probe.startedAt))
          : queued && shared.length >= openSlots()
            ? Math.max(...shared.map((probe) => probe.startedAt))
            : now;
      const remaining = since + PROBE_LIMIT_MS - now;
      if (remaining <= 0) return yield* new FolderScanStalledError({ root });
      return Math.min(remaining, PROBE_SLOW_MS);
    });
    const stalled = check.pipe(Effect.flatMap(Effect.sleep), Effect.forever);
    // Detached: a stuck probe can't be interrupted, so waiting for the scan to stop would hang too.
    return Effect.andThen(
      check,
      Effect.acquireUseRelease(
        Effect.forkDetach(scan),
        (fiber) => Effect.raceFirst(Fiber.join(fiber), stalled),
        (fiber) => Effect.sync(() => fiber.interruptUnsafe()),
      ),
    );
  };

/** Reads `root`'s folders through its limited probes; fails when the OS stops answering. */
export const withFolderProbes = <A, E, R>(
  root: string,
  use: (probes: Effect.Success<ReturnType<typeof folderProbes>>) => Effect.Effect<A, E, R>,
  queued = true,
) =>
  folderProbes(root, probeIn(root, queued)).pipe(
    Effect.flatMap(use),
    failWhenStalled(root, queued),
  );

const resolveRoot = Effect.fnUntraced(function* (workspaceRoot: string) {
  const path = yield* Path.Path;
  return path.resolve(expandHomePath(workspaceRoot.trim(), yield* HostProcess.HomeDirectory));
});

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
const readRegularFile = Effect.fnUntraced(function* (probe: Probe, filePath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* probe(
    fileSystem.stat(filePath).pipe(
      Effect.filterOrFail((info) => info.type === "File"),
      Effect.flatMap(() => fileSystem.readFileString(filePath)),
    ),
  );
});

/** The submodule paths a `.gitmodules` file declares; fails when it cannot be read. */
const readDeclaredSubmodules =
  (fileSystem: FileSystem.FileSystem, probe: Probe) => (filePath: string) =>
    readRegularFile(probe, filePath).pipe(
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
const folderProbes = Effect.fnUntraced(function* (
  root: string,
  probe: Probe = probeIn(root),
  declaredSubmodules?: DeclaredSubmodules,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const declared = declaredSubmodules ?? readDeclaredSubmodules(fileSystem, probe);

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
  const document = yield* readRegularFile(probeIn(root), filePath).pipe(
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
  const root = yield* resolveRoot(input.workspaceRoot);
  const { exists, realPath, classify, stat, gitEntry, ownsHistory, readEntries, declared } =
    yield* folderProbes(root, undefined, discovery?.declaredSubmodules);
  const ignored = discovery?.ignored ?? [];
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
  const eligible = folderNames(entries, true).filter((name) => !isMixProject || name !== "deps");
  const linkCandidates = (
    folder: string,
    listing: ReadonlyArray<FileSystem.DirectoryEntry>,
    names: ReadonlyArray<string>,
  ) => {
    const candidates = new Set(names);
    return listing
      .filter(
        ({ name, type }) => (type === "SymbolicLink" || type === "Unknown") && candidates.has(name),
      )
      .map(({ name }) => path.join(folder, name));
  };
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
    eligible,
    (name) => {
      const folderPath = path.join(root, name);
      return Effect.gen(function* () {
        const entry = yield* gitEntry(folderPath);
        if (entry !== undefined && (yield* ownsHistory(folderPath, entry)))
          return [{ path: folderPath, name: boundedName(name) }];
        if (entry !== undefined || name.startsWith(".")) return [];
        const listing = yield* readEntries(folderPath).pipe(Effect.orElseSucceed(() => []));
        const names = folderNames(listing);
        const nested = names.map((nestedName) => path.join(folderPath, nestedName));
        if (ignored.length === 0) return yield* nestedRepositories(nested);
        return { wrapper: folderPath, nested, links: linkCandidates(folderPath, listing, names) };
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
    ...linkCandidates(root, entries, eligible),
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
  const realRoot = yield* realPath(root);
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

const discoverIn = Effect.fnUntraced(function* (
  root: string,
): Effect.fn.Return<ReadonlyArray<ProjectTrackedFolder>, never, FileSystem.FileSystem | Path.Path> {
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const probe = probeIn(root);
  // One discovery reads each `.gitmodules` once; a failed read is tried again.
  const declarations = yield* Cache.makeWith(readDeclaredSubmodules(fileSystem, probe), {
    capacity: 64,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
  });
  const declaredSubmodules: DeclaredSubmodules = (filePath) => Cache.get(declarations, filePath);
  const { realPath, ownsHistory } = yield* folderProbes(root, probe, declaredSubmodules);
  const ignored = (
    parseT3ProjectFile(
      yield* readRegularFile(probe, path.join(root, T3_PROJECT_FILE_NAME)).pipe(
        Effect.orElseSucceed(() => ""),
      ),
    )?.ignoreRepositories ?? []
  ).map((entry) => path.resolve(root, entry));
  // Everything the scan could find would be dropped, so skip the walk.
  if (ignored.some((entry) => isWithinRoot(path, root, entry))) return [];
  // Uncapped: the folders outside the project are dropped below, and must not use up the room.
  const scan = yield* scanFolders({ workspaceRoot: root }, Number.POSITIVE_INFINITY, {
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
 * The repositories inside a project folder, read from disk: the ones a scan finds there, less
 * those the project's `t3.json` leaves out. A folder outside it is never found this way, since
 * tracking one grants agents a place they could not reach before. Fails when the OS stops
 * answering: a caller that stores the result must not take that for a project without repositories.
 */
export const discoverFolders = Effect.fn("WorkspaceFolders.discover")(function* (
  workspaceRoot: string,
) {
  const root = yield* resolveRoot(workspaceRoot);
  return yield* discoverIn(root).pipe(failWhenStalled(root));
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
 * the folders someone added. Read from disk each time, so a clone or a removal shows at once. When
 * the disk does not answer it is the stored list, so a turn is not held up by a stuck folder.
 */
export const projectFolders = Effect.fn("WorkspaceFolders.projectFolders")(function* (project: {
  readonly workspaceRoot: string;
  readonly trackedFolders: ReadonlyArray<ProjectTrackedFolder>;
}) {
  return yield* discoverFolders(project.workspaceRoot).pipe(
    Effect.map((discovered) => mergeProjectFolders(discovered, project.trackedFolders)),
    Effect.catchTags({
      FolderScanStalledError: (error) =>
        Effect.logWarning("Using the project's stored folders.", error).pipe(
          Effect.as(project.trackedFolders),
        ),
    }),
  );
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

  const services = Context.make(FileSystem.FileSystem, fileSystem).pipe(
    Context.add(Path.Path, path),
  );
  const unreadable = (error: FolderScanStalledError) =>
    new WorkspaceFoldersError({ operation: "list", detail: error.message });
  // Probes for one operation on `root`, which fails when the disk stops answering.
  const withProbes = <A>(
    root: string,
    use: (probes: Effect.Success<ReturnType<typeof folderProbes>>) => Effect.Effect<A>,
    queued = true,
  ) =>
    withFolderProbes(root, use, queued).pipe(
      Effect.provideContext(services),
      Effect.mapError(unreadable),
    );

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

  // Not `projectFolders`: a rewind must know when the repositories could not be read.
  const foldersOf = (project: {
    readonly workspaceRoot: string;
    readonly trackedFolders: ReadonlyArray<ProjectTrackedFolder>;
  }) =>
    discoverFolders(project.workspaceRoot).pipe(
      Effect.provideContext(services),
      Effect.map((discovered) => mergeProjectFolders(discovered, project.trackedFolders)),
      Effect.mapError(unreadable),
    );

  // `identity` is `root` in the checkout the thread's was made from: it names the same submodule
  // in every worktree. `budget` is shared by one listing: a `.gitmodules` file is untrusted, and
  // one that repeats a path or links back to its parent would otherwise be walked without end.
  const submodulesBelow = (
    probes: Pick<
      Effect.Success<ReturnType<typeof folderProbes>>,
      "declared" | "exists" | "realPath"
    >,
    root: { readonly path: string; readonly identity: string },
    budget: { left: number; readonly visited: Set<string> },
  ): Effect.Effect<ReadonlyArray<ThreadFolder>> =>
    probes.declared(path.join(root.path, ".gitmodules")).pipe(
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
      Effect.flatMap((declared) =>
        Effect.forEach(
          [...new Set(declared)],
          Effect.fnUntraced(function* (relative) {
            const folder = path.resolve(root.path, relative);
            const identity = path.resolve(root.identity, relative);
            if (folder === root.path || !isWithinRoot(path, folder, root.path)) return [];
            // One that was never initialized is an empty folder.
            if (budget.left <= 0 || !(yield* probes.exists(path.join(folder, ".git")))) return [];
            const real = yield* probes.realPath(folder);
            // A committed symlink on the way must not lead the thread out of its repository.
            if (!isWithinRoot(path, real, yield* probes.realPath(root.path))) return [];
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
              ...(yield* submodulesBelow(probes, { path: folder, identity }, budget)),
            ];
          }),
          { concurrency: DETECTION_CONCURRENCY },
        ),
      ),
      Effect.map((found) => found.flat()),
    );

  const submodulesOf = Effect.fnUntraced(function* (
    probes: Parameters<typeof submodulesBelow>[0],
    roots: ReadonlyArray<{ readonly path: string; readonly identity: string }>,
  ) {
    const budget = {
      left: THREAD_SUBMODULES_MAX,
      visited: new Set(
        yield* Effect.forEach(roots, (root) => probes.realPath(root.path), {
          concurrency: DETECTION_CONCURRENCY,
        }),
      ),
    };
    const found = yield* Effect.forEach(roots, (root) => submodulesBelow(probes, root, budget), {
      concurrency: DETECTION_CONCURRENCY,
    });
    const taken = new Set(roots.map((root) => root.path));
    return found.flat().filter((folder) => !taken.has(folder.path));
  });

  // A tracked repository an agent checked out where the task folder would have put it, after the
  // folder was laid out. Only those inside the thread's own folder count: they need no grant.
  const checkedOutSince = Effect.fnUntraced(function* (
    { exists, realPath }: Parameters<typeof submodulesBelow>[0],
    cwd: string,
    taskFolder: TaskFolder,
    tracked: ReadonlyArray<ProjectTrackedFolder>,
  ) {
    const recorded = new Set(
      taskFolder.repositories.flatMap((repository) => [
        repository.repositoryPath,
        repository.worktreePath,
      ]),
    );
    const found = yield* Effect.forEach(
      tracked,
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

  const recordedFolders = (taskFolder: TaskFolder) =>
    taskFolder.repositories.map((repository) => ({
      name: repository.name,
      path: repository.worktreePath,
      isGitRepository: true,
      repositoryPath: repository.repositoryPath,
    }));
  const recordedWorkspace = (worktreePath: string, taskFolder: TaskFolder): ThreadWorkspace => {
    const folders = recordedFolders(taskFolder);
    return {
      folders,
      extraRoots: folders.flatMap((folder) =>
        isWithinRoot(path, folder.path, path.resolve(worktreePath)) ? [] : [folder.path],
      ),
    };
  };

  // A task folder's worktrees stand in for the tracked folders: the thread is told about, granted
  // and checkpoints only those, never the checkouts they were made from.
  const forTaskFolder = Effect.fnUntraced(function* (
    probes: Parameters<typeof submodulesBelow>[0],
    worktreePath: string,
    taskFolder: TaskFolder,
    tracked: ReadonlyArray<ProjectTrackedFolder>,
  ) {
    const { realPath } = probes;
    const cwd = yield* realPath(worktreePath);
    const folders = [
      ...recordedFolders(taskFolder),
      ...(yield* checkedOutSince(probes, cwd, taskFolder, tracked)),
    ];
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

  // What the folders someone added last held, for a turn that starts while the disk is stuck.
  const lastRead = new Map<string, FolderReading>();
  const readFolder = Effect.fnUntraced(function* (
    { classify, realPath }: Effect.Success<ReturnType<typeof folderProbes>>,
    folder: ProjectTrackedFolder,
  ) {
    const { state } = yield* classify(folder);
    const real = state === "missing" ? folder.path : yield* realPath(folder.path);
    const reading: FolderReading = { state, real };
    if (folder.discovered !== true) lastRead.set(folder.path, reading);
    return [folder.path, reading] as const;
  });

  const grantFolders = (
    projectRoot: string,
    tracked: ReadonlyArray<ProjectTrackedFolder>,
    readings: ReadonlyMap<string, FolderReading>,
  ): ThreadWorkspace => {
    const present = tracked.flatMap((folder) => {
      const reading = readings.get(folder.path) ?? {
        state: folder.discovered === true ? "git" : "plain",
        real: folder.path,
      };
      return reading.state === "missing" ? [] : [{ folder, reading }];
    });
    return {
      folders: present.map(({ folder, reading }) => ({
        name: folder.name,
        path: folder.path,
        isGitRepository: reading.state === "git",
      })),
      // Both spellings are granted: agents are told the stored path, sandboxes check the real one.
      extraRoots: [
        ...new Set(
          present.flatMap(({ folder, reading }) =>
            isWithinRoot(path, reading.real, projectRoot) ? [] : [folder.path, reading.real],
          ),
        ),
      ],
    };
  };

  const readTracked = Effect.fnUntraced(function* (project: {
    readonly workspaceRoot: string;
    readonly trackedFolders: ReadonlyArray<ProjectTrackedFolder>;
  }) {
    const root = path.resolve(project.workspaceRoot);
    const readAll = (folders: ReadonlyArray<ProjectTrackedFolder>) =>
      folders.length === 0
        ? Effect.succeed([])
        : withProbes(root, (probes) =>
            Effect.forEach(folders, (folder) => readFolder(probes, folder), {
              concurrency: DETECTION_CONCURRENCY,
            }),
          );
    // The added folders first: they are then known if the scan of the project gets stuck.
    const added = new Map(
      yield* readAll(project.trackedFolders.filter((folder) => folder.discovered !== true)),
    );
    const tracked = yield* foldersOf(project);
    if (tracked.length === 0) return EMPTY_WORKSPACE;
    const found = yield* readAll(tracked.filter((folder) => !added.has(folder.path)));
    const projectRoot = yield* withProbes(root, ({ realPath }) => realPath(project.workspaceRoot));
    return grantFolders(projectRoot, tracked, new Map([...added, ...found]));
  });

  const forThread: WorkspaceFolders["Service"]["forThread"] = Effect.fn(
    "WorkspaceFolders.forThread",
  )(function* (input) {
    const { worktreePath } = input;
    if (worktreePath !== null) {
      const taskFolder = yield* taskFolders
        .findContaining(worktreePath)
        .pipe(
          Effect.mapError(
            (cause) => new WorkspaceFoldersError({ operation: "list", detail: cause.detail }),
          ),
        );
      if (taskFolder === null) return EMPTY_WORKSPACE;
      const project = yield* readProject(taskFolder.projectId).pipe(Effect.option);
      const tracked = Option.isNone(project)
        ? []
        : input.requireScan === true
          ? yield* foldersOf(project.value)
          : yield* projectFolders(project.value).pipe(Effect.provideContext(services));
      const read = withProbes(path.resolve(worktreePath), (probes) =>
        forTaskFolder(probes, worktreePath, taskFolder, tracked),
      );
      if (input.requireScan === true) return yield* read;
      return yield* read.pipe(
        Effect.catchTags({
          WorkspaceFoldersError: (error) =>
            Effect.logWarning("Using the task folder's recorded repositories.", error).pipe(
              Effect.as(recordedWorkspace(worktreePath, taskFolder)),
            ),
        }),
      );
    }
    const project = yield* readProject(input.projectId);
    if (input.requireScan === true) return yield* readTracked(project);
    return yield* readTracked(project).pipe(
      Effect.catchTags({
        WorkspaceFoldersError: (error) =>
          Effect.logWarning("Using the project's stored folders.", error).pipe(
            Effect.as(
              grantFolders(path.resolve(project.workspaceRoot), project.trackedFolders, lastRead),
            ),
          ),
      }),
    );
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
    return yield* withProbes(
      root,
      (probes) =>
        submodulesOf(probes, [
          { path: root, identity },
          ...input.folders.flatMap((folder) =>
            folder.isGitRepository
              ? [{ path: folder.path, identity: folder.repositoryPath ?? folder.path }]
              : [],
          ),
        ]),
      false,
    );
  });

  const list: WorkspaceFolders["Service"]["list"] = Effect.fn("WorkspaceFolders.list")(
    function* (input) {
      const project = yield* readProject(input.projectId);
      const tracked = yield* foldersOf(project);
      const folders = yield* withProbes(path.resolve(project.workspaceRoot), ({ classify }) =>
        Effect.forEach(tracked, classify, { concurrency: DETECTION_CONCURRENCY }),
      );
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
    resolveRoot(input.workspaceRoot).pipe(
      Effect.flatMap((root) => scanFolders(input).pipe(failWhenStalled(root))),
      Effect.catchTags({
        FolderScanStalledError: (error) =>
          Effect.fail(new WorkspaceFoldersError({ operation: "scan", detail: error.message })),
      }),
      Effect.provideContext(services),
    );

  return WorkspaceFolders.of({ forThread, submodules, list, scan });
});

export const layer = Layer.effect(WorkspaceFolders, make);
