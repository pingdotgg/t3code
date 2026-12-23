import {
  FILESYSTEM_METADATA_BATCH_LIMIT,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expandHomePath, joinPath } from "@t3tools/shared/fileLinks";
import {
  isAbsolutePath,
  isNetworkPath,
  isSameOrInsideProjectPath,
  isWindowsAbsolutePath,
  resolveWorkspaceFilePath,
} from "@t3tools/shared/path";
import type { ThreadStructureTurnItem } from "./state/models.ts";

export const WORKSPACE_BASENAME_LOOKUP_LIMIT = 25;

export interface WorkspaceEntryCandidate {
  readonly path: string;
  readonly kind: "file" | "directory";
}

interface WorkspaceSearch {
  readonly root: string;
  readonly entries: ReadonlyArray<WorkspaceEntryCandidate>;
}

function basenameOfPath(path: string): string {
  const separatorIndex = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return separatorIndex >= 0 ? path.slice(separatorIndex + 1) : path;
}

export function needsWorkspaceBasenameLookup(relativePath: string): boolean {
  const trimmed = relativePath.trim();
  return (
    trimmed !== "." &&
    trimmed !== ".." &&
    trimmed.length > 0 &&
    !trimmed.includes("/") &&
    !trimmed.includes("\\")
  );
}

export function pickWorkspaceBasenameMatch(
  basename: string,
  entries: ReadonlyArray<WorkspaceEntryCandidate>,
): string | null {
  const target = basename.trim();
  if (!target) return null;
  const files = entries.filter((entry) => entry.kind === "file");
  const exact = files.find((entry) => basenameOfPath(entry.path) === target);
  if (exact) return exact.path;
  const folded = target.toLowerCase();
  const foldedMatches = files.filter(
    (entry) => basenameOfPath(entry.path).toLowerCase() === folded,
  );
  return foldedMatches.length === 1 ? (foldedMatches[0]?.path ?? null) : null;
}

// Repository-relative paths can repeat the project's suffix in subfolder projects.
function stripRepeatedWorkspacePrefix(relativePath: string, cwd: string): string | null {
  if (isAbsolutePath(relativePath)) return null;
  const pathSegments = relativePath.split(/[\\/]+/);
  const cwdSegments = cwd.split(/[\\/]+/).filter(Boolean);
  const fold = isWindowsAbsolutePath(cwd)
    ? (segment: string | undefined) => segment?.toLowerCase()
    : (segment: string | undefined) => segment;
  for (let count = Math.min(cwdSegments.length, pathSegments.length - 1); count > 0; count--) {
    const prefix = cwdSegments.slice(-count);
    if (prefix.every((segment, index) => fold(segment) === fold(pathSegments[index]))) {
      return pathSegments.slice(count).join("/") || null;
    }
  }
  return null;
}

/**
 * The project search query that may find a chat file link's real file, or null when the link
 * names its file exactly. Agents often cite paths relative to a package (`cloud/http.ts`).
 */
export function workspaceLinkLookupQuery(relativePath: string, cwd: string): string | null {
  const trimmed = relativePath.trim();
  if (isAbsolutePath(trimmed) || /^(?:\.{1,2}|~)[\\/]/.test(trimmed) || /[\\/]$/.test(trimmed)) {
    return null;
  }
  if (needsWorkspaceBasenameLookup(trimmed)) return trimmed;
  return stripRepeatedWorkspacePrefix(trimmed, cwd) ?? trimmed;
}

/** The one file a chat link names: its basename, its path past a repeated prefix, or its suffix. */
export function pickWorkspaceLinkMatch(
  relativePath: string,
  cwd: string,
  entries: ReadonlyArray<WorkspaceEntryCandidate>,
): string | null {
  const trimmed = relativePath.trim();
  if (needsWorkspaceBasenameLookup(trimmed)) return pickWorkspaceBasenameMatch(trimmed, entries);
  const matches = workspaceQualifiedPathMatches(trimmed, cwd, entries);
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

function workspaceQualifiedPathMatches(
  relativePath: string,
  cwd: string,
  entries: ReadonlyArray<WorkspaceEntryCandidate>,
): ReadonlyArray<string> {
  const stripped = stripRepeatedWorkspacePrefix(relativePath, cwd);
  const strippedMatch =
    stripped === null ? null : pickStrippedWorkspaceMatch(stripped, cwd, entries);
  if (strippedMatch !== null) return [strippedMatch];
  return suffixMatches(relativePath, entries, (path) => path.replaceAll("\\", "/"));
}

function suffixMatches(
  relativePath: string,
  entries: ReadonlyArray<WorkspaceEntryCandidate>,
  key: (path: string) => string,
): ReadonlyArray<string> {
  const suffix = key(relativePath);
  return entries.flatMap((entry) => {
    if (entry.kind !== "file") return [];
    const path = key(entry.path);
    return path === suffix || path.endsWith(`/${suffix}`) ? [entry.path] : [];
  });
}

function pickStrippedWorkspaceMatch(
  strippedPath: string,
  cwd: string,
  entries: ReadonlyArray<WorkspaceEntryCandidate>,
): string | null {
  const caseInsensitive = isWindowsAbsolutePath(cwd);
  const key = (path: string) => {
    const normalized = path.replaceAll("\\", "/");
    return caseInsensitive ? normalized.toLowerCase() : normalized;
  };
  const files = entries.filter((entry) => entry.kind === "file");
  return files.find((entry) => key(entry.path) === key(strippedPath))?.path ?? null;
}

/**
 * The absolute path of the one file a chat link names across project roots, or null when
 * no root has it or roots name different files. Agents cite paths relative to their repo.
 * Nested project roots list the same file more than once, which still names one file.
 */
export function pickProjectLinkMatch(
  relativePath: string,
  searches: ReadonlyArray<WorkspaceSearch>,
): string | null {
  const target = relativePath.trim();
  const isBasename = needsWorkspaceBasenameLookup(target);
  const folded = target.toLowerCase();
  const isFoldedMatch = (entry: WorkspaceEntryCandidate) =>
    entry.kind === "file" && basenameOfPath(entry.path).toLowerCase() === folded;
  const matches = new Map<string, string>();
  let rootHits = 0;
  const addMatch = (path: string) => {
    // Windows paths that differ only by case stay distinct: a directory can be case-sensitive.
    const key = isWindowsAbsolutePath(path) ? path.replaceAll("/", "\\") : path;
    if (!matches.has(key)) matches.set(key, path);
  };
  for (const { root, entries } of searches) {
    if (isBasename) {
      if (!entries.some(isFoldedMatch)) continue;
      rootHits += 1;
      const match = pickWorkspaceBasenameMatch(target, entries);
      if (match !== null) addMatch(resolveWorkspaceFilePath(match, root));
    } else {
      for (const match of workspaceQualifiedPathMatches(target, root, entries)) {
        addMatch(resolveWorkspaceFilePath(match, root));
      }
    }
  }
  if (isBasename && rootHits > 1) {
    // A root's pick, or a root left ambiguous by case, can hide another file elsewhere.
    for (const { root, entries } of searches) {
      for (const entry of entries) {
        if (isFoldedMatch(entry)) addMatch(resolveWorkspaceFilePath(entry.path, root));
      }
    }
  }
  return matches.size === 1 ? ([...matches.values()][0] ?? null) : null;
}

/**
 * The one file a path with a folder names once case is ignored, as Windows reads paths: in the
 * thread's workspace, else its absolute path across `projects`. Callers try it only after every
 * lookup that keeps case has missed, so it never replaces a file a link spells exactly.
 */
export function pickCaseInsensitiveLinkMatch(
  relativePath: string,
  own: WorkspaceSearch,
  projects: ReadonlyArray<WorkspaceSearch>,
): string | null {
  const target = relativePath.trim();
  if (needsWorkspaceBasenameLookup(target)) return null;
  const matchesIn = ({ root, entries }: WorkspaceSearch) =>
    isWindowsAbsolutePath(root)
      ? suffixMatches(target, entries, (path) => path.replaceAll("\\", "/").toLowerCase())
      : [];
  const ownMatches = matchesIn(own);
  if (ownMatches.length === 1) return ownMatches[0] ?? null;
  const matches = new Map<string, string>();
  for (const search of [own, ...projects]) {
    for (const match of matchesIn(search)) {
      const path = resolveWorkspaceFilePath(match, search.root);
      matches.set(path.replaceAll("/", "\\"), path);
    }
  }
  return matches.size === 1 ? ([...matches.values()][0] ?? null) : null;
}

const AGENT_DIRECTORY_SEARCH_LIMIT = 4;

/**
 * The file a bare name cites in the latest folder the agent worked in that has one of that name.
 * Folders are searched one at a time: the latest usually has it, and each search walks a tree.
 */
export async function findAgentDirectoryMatch(
  relativePath: string,
  directories: ReadonlyArray<string>,
  searchRoot: (root: string) => Promise<{
    readonly root: string;
    readonly entries: ReadonlyArray<WorkspaceEntryCandidate>;
  }>,
): Promise<string | null> {
  for (const directory of directories.slice(0, AGENT_DIRECTORY_SEARCH_LIMIT)) {
    const { root, entries } = await searchRoot(directory);
    const match = pickWorkspaceLinkMatch(relativePath, root, entries);
    if (match !== null) return resolveWorkspaceFilePath(match, root);
  }
  return null;
}

// A quoted string or a comment is one token, so `cd` inside either is not read as a command.
const SHELL_TOKEN = /(?<![^\s;&|()])#[^\n]*|"[^"]*"|'[^']*'|[;&|()\n]|[ \t]+|[^\s;&|()"']+/g;
const SHELL_NAME = /(?:^|\/)(?:ba|z|da|k|mk|a)?sh$/;
const GIT_NAME = /(?:^|\/)git$/;
const CD_OPTION = /^-[LPe@]+$/;
// A word that can name a path outside the current folder, quoted or not.
const LEAVES_FOLDER = /^["']?(?:\/|[A-Za-z]:[\\/]|~[\\/]|\.\.(?:[\\/]|["']?$))/;

interface ShellFolders {
  /** The folders its commands ran in, in order. */
  readonly worked: Array<string>;
  /** Those of them a `cd` named in full. */
  readonly entered: Array<string>;
  /** The other paths outside the current folder its commands were given, in order. */
  readonly named: Array<string>;
}

/** Adds the folders `script` reaches from `start` to `found`, through `sh -c "<script>"`. */
function readShellFolders(
  script: string,
  start: string | null,
  workspaceRoot: string,
  found: ShellFolders,
): void {
  // Null once a `cd` leads somewhere only the shell knows.
  let folder = start;
  const outerFolders: Array<string | null> = [];
  let words: Array<string> = [];
  let wordOpen = false;
  const endCommand = () => {
    const [name = "", ...rest] = words;
    words = [];
    wordOpen = false;
    if (name === "cd") {
      let index = 0;
      while (index < rest.length && CD_OPTION.test(rest[index]!)) index++;
      if (rest[index] === "--") index++;
      const operand = rest[index] ?? "~";
      const absolute = shellFolder(operand, null, workspaceRoot);
      folder = operand === "-" ? null : (absolute ?? shellFolder(operand, folder, workspaceRoot));
      // Only a few folders are searched, so steps around the workspace must not crowd out others.
      if (
        folder !== null &&
        (absolute !== null || !isSameOrInsideProjectPath(workspaceRoot, folder))
      ) {
        found.worked.push(folder);
        if (absolute !== null) found.entered.push(folder);
      }
      return;
    }
    if (SHELL_NAME.test(name)) {
      const endOfOptions = rest.indexOf("--");
      const options = endOfOptions < 0 ? rest : rest.slice(0, endOfOptions);
      // `-o`/`-O` take an argument, which would move the script past the next word.
      const flag = options.findIndex((word) => /^-[a-np-zA-NP-Z]*c[a-np-zA-NP-Z]*$/.test(word));
      const inner = flag < 0 ? undefined : rest[rest[flag + 1] === "--" ? flag + 2 : flag + 1];
      if (inner !== undefined && /^(["']).*\1$/s.test(inner)) {
        readShellFolders(inner.slice(1, -1), folder, workspaceRoot, found);
      }
      return;
    }
    if (GIT_NAME.test(name)) {
      const gitFolder = gitCommandFolder(rest, folder, workspaceRoot);
      if (gitFolder !== null && !isSameOrInsideProjectPath(workspaceRoot, gitFolder)) {
        found.worked.push(gitFolder);
      }
    }
    for (const word of rest) {
      if (!LEAVES_FOLDER.test(word)) continue;
      const path = shellFolder(word, folder, workspaceRoot);
      if (path !== null) found.named.push(path);
    }
  };
  for (const [token] of script.matchAll(SHELL_TOKEN)) {
    // A here-document's body is data, and where it ends is the shell's to say.
    if (!/^["'#]/.test(token) && /(?<!<)<<(?!<)/.test(token)) break;
    if (/^[;&|()\n]/.test(token)) {
      endCommand();
      // A `cd` in a subshell ends with it.
      if (token === "(") outerFolders.push(folder);
      else if (token === ")" && outerFolders.length > 0) folder = outerFolders.pop()!;
    } else if (/^[ \t]/.test(token) || (!wordOpen && token.startsWith("#"))) wordOpen = false;
    else if (wordOpen) words[words.length - 1] += token;
    else {
      words.push(token);
      wordOpen = true;
    }
  }
  endCommand();
}

/** The folder `git -C <folder>` runs in, or null without one. Each `-C` starts from the last. */
function gitCommandFolder(
  args: ReadonlyArray<string>,
  start: string | null,
  workspaceRoot: string,
): string | null {
  let folder = start;
  let moved = false;
  for (let index = 0; args[index]?.startsWith("-"); index++) {
    if (args[index] === "-C") {
      folder = shellFolder(args[++index] ?? "", folder, workspaceRoot);
      moved = true;
    } else if (/^(?:-c|--git-dir|--work-tree|--namespace)$/.test(args[index]!)) index++;
  }
  return moved ? folder : null;
}

/** The path a shell word names from `folder`, or null when only the shell could tell. */
function shellFolder(word: string, folder: string | null, workspaceRoot: string): string | null {
  const quoted = /^["']/.test(word);
  const path = quoted ? word.slice(1, -1) : word;
  // The shell would expand these, and only it knows to what. It keeps a quoted `~/` as written.
  if (/[$`*?[\]{}"']/.test(path) || (quoted && path.startsWith("~"))) return null;
  return resolveFolder(path, folder, workspaceRoot);
}

// Longer than any system opens, and it bounds the work one command can ask for.
const MAX_PATH_LENGTH = 4096;

function resolveFolder(path: string, folder: string | null, workspaceRoot: string): string | null {
  if (path.length > MAX_PATH_LENGTH) return null;
  const isHome =
    path === "~" ||
    path.startsWith("~/") ||
    (isWindowsAbsolutePath(workspaceRoot) && path.startsWith("~\\"));
  const resolved = isHome
    ? path === "~"
      ? expandHomePath("~/", workspaceRoot)?.slice(0, -1)
      : expandHomePath(path, workspaceRoot)
    : isAbsolutePath(path)
      ? path
      : folder === null || path.startsWith("~")
        ? undefined
        : joinFolder(folder, path);
  // Search roots are local directories; the server stats each one.
  if (resolved === undefined || resolved.length > MAX_PATH_LENGTH || isNetworkPath(resolved)) {
    return null;
  }
  return resolved.includes("\\") && !isWindowsAbsolutePath(resolved) ? null : resolved;
}

function joinFolder(folder: string, relativePath: string): string {
  const isWindows = isWindowsAbsolutePath(folder);
  let path = directoryKey(folder);
  for (const segment of relativePath.split(isWindows ? /[\\/]/ : "/")) {
    if (segment === "..") path = parentFolder(path);
    else if (segment !== "" && segment !== ".") {
      path = joinPath(path, segment, isWindows ? "\\" : "/");
    }
  }
  return path;
}

function parentFolder(path: string): string {
  const key = directoryKey(path);
  const separator = isWindowsAbsolutePath(key) ? "\\" : "/";
  return directoryKey(key.slice(0, key.lastIndexOf(separator) + 1));
}

interface TimelineItemSource {
  readonly sourceThreadId: string;
  readonly sourceItemId: string;
}

/** The items above `reply` in a thread's timeline, the latest first. */
function itemsBefore<Item>(
  items: ReadonlyArray<TimelineItemSource & { readonly item: Item }>,
  reply: TimelineItemSource,
): ReadonlyArray<Item> {
  const replyIndex = items.findIndex(
    (row) => row.sourceThreadId === reply.sourceThreadId && row.sourceItemId === reply.sourceItemId,
  );
  return items
    .slice(0, Math.max(replyIndex, 0))
    .map((row) => row.item)
    .reverse();
}

interface CommandItem {
  readonly type: string;
  readonly input?: unknown;
  readonly cwd?: unknown;
}

function commandFolders(item: CommandItem, workspaceRoot: string): ShellFolders {
  const found: ShellFolders = { worked: [], entered: [], named: [] };
  if (item.type !== "command_execution" || typeof item.input !== "string") return found;
  const cwd =
    typeof item.cwd === "string" ? resolveFolder(item.cwd, workspaceRoot, workspaceRoot) : null;
  if (cwd !== null && !isSameOrInsideProjectPath(workspaceRoot, cwd)) found.worked.push(cwd);
  readShellFolders(item.input, cwd ?? workspaceRoot, workspaceRoot, found);
  return found;
}

/**
 * The folders the commands above `reply` in a thread's timeline ran in, the latest first.
 * A reply cites paths relative to where the agent worked, which no project has to be rooted at.
 * Rows below the reply, a fork's own commands under an inherited one included, came after it.
 * `entered` lists only the folders a `cd` named in full.
 */
export function agentWorkingDirectories(
  items: ReadonlyArray<TimelineItemSource & { readonly item: CommandItem }>,
  reply: TimelineItemSource,
  workspaceRoot: string,
  kind: "worked" | "entered" = "worked",
): ReadonlyArray<string> {
  const directories = new Set<string>();
  for (const item of itemsBefore(items, reply)) {
    for (const directory of commandFolders(item, workspaceRoot)[kind].reverse()) {
      directories.add(directory);
      if (directories.size === FILESYSTEM_METADATA_BATCH_LIMIT) return [...directories];
    }
  }
  return [...directories];
}

function itemPaths(item: ThreadStructureTurnItem, workspaceRoot: string): ReadonlyArray<string> {
  switch (item.type) {
    case "command_execution":
      return commandFolders(item, workspaceRoot).named.reverse();
    case "file_change":
      return [item.fileName, ...(item.changes ?? []).map((change) => change.path)];
    case "file_search":
      return (item.results ?? []).map((result) => result.fileName);
    case "dynamic_tool": {
      const { input } = item;
      if (typeof input !== "object" || input === null) return [];
      return ["path", "filePath", "file_path"].flatMap((key) => {
        const path: unknown = Reflect.get(input, key);
        return typeof path === "string" ? [path] : [];
      });
    }
    default:
      return [];
  }
}

/**
 * The folders `relativePath` can start from, going by the paths outside the workspace that the
 * tool calls above `reply` were given: first where a path goes through the link's first name
 * (`/guides/docs` puts `docs/setup.md` in `/guides`), then each path and the folder it is in.
 */
function agentNamedDirectories(
  items: ReadonlyArray<TimelineItemSource & { readonly item: ThreadStructureTurnItem }>,
  reply: TimelineItemSource,
  workspaceRoot: string,
  relativePath: string,
): ReadonlyArray<string> {
  const firstName = relativePath.split(/[\\/]/).find((name) => name !== "" && name !== ".");
  const throughLink = new Set<string>();
  const others = new Set<string>();
  const seen = new Set<string>();
  for (const item of itemsBefore(items, reply)) {
    for (const written of itemPaths(item, workspaceRoot)) {
      if (seen.has(written) || !LEAVES_FOLDER.test(written)) continue;
      seen.add(written);
      const path = resolveFolder(written, workspaceRoot, workspaceRoot);
      if (path === null || isSameOrInsideProjectPath(workspaceRoot, path)) continue;
      for (const name of [...path.matchAll(/[^\\/]+/g)].reverse()) {
        if (name[0] === firstName) throughLink.add(directoryKey(path.slice(0, name.index)));
      }
      others.add(directoryKey(path)).add(parentFolder(path));
    }
  }
  return [...new Set([...throughLink, ...others])].slice(0, FILESYSTEM_METADATA_BATCH_LIMIT);
}

// Separators past a folder name repeat the folder; a root keeps its own.
const directoryKey = (path: string) => {
  if (isWindowsAbsolutePath(path)) {
    const normalized = path.replaceAll("/", "\\");
    return /^[A-Za-z]:\\+$/.test(normalized)
      ? `${normalized.slice(0, 2)}\\`
      : normalized.replace(/\\+$/, "");
  }
  return /^\/+$/.test(path) ? "/" : path.replace(/\/+$/, "");
};

/**
 * The worktrees of the subagents the reply's own thread had delegated by the time it finished, the
 * latest first, leaving out `exclude`. A reply can cite a repository-relative path a delegate wrote
 * in its checkout; an inherited reply's delegates belong to its source.
 */
export function agentDelegateWorktrees(
  items: ReadonlyArray<
    TimelineItemSource & {
      readonly item: { readonly type: string; readonly completedAt: DateTime.Utc | null };
    }
  >,
  reply: TimelineItemSource,
  exclude: ReadonlyArray<string>,
  environmentThreads: ReadonlyArray<
    Pick<OrchestrationV2ThreadShell, "lineage" | "worktreePath" | "createdAt">
  >,
): ReadonlyArray<string> {
  const replyItem = items.find(
    (row) => row.sourceThreadId === reply.sourceThreadId && row.sourceItemId === reply.sourceItemId,
  )?.item;
  // A reply still being written can cite any delegate so far; one not in `items`, none.
  const repliedAt =
    replyItem === undefined
      ? Number.NEGATIVE_INFINITY
      : replyItem.completedAt === null
        ? Number.POSITIVE_INFINITY
        : DateTime.toEpochMillis(replyItem.completedAt);
  const seen = new Set(exclude.map(directoryKey));
  return environmentThreads
    .flatMap((thread) => {
      const at = DateTime.toEpochMillis(thread.createdAt);
      return thread.lineage.relationshipToParent === "subagent" &&
        thread.lineage.parentThreadId === reply.sourceThreadId &&
        thread.worktreePath !== null &&
        at <= repliedAt
        ? [{ path: thread.worktreePath, at }]
        : [];
    })
    .sort((a, b) => b.at - a.at)
    .flatMap(({ path }) => {
      const key = directoryKey(path);
      if (seen.has(key)) return [];
      seen.add(key);
      return [path];
    })
    .slice(0, FILESYSTEM_METADATA_BATCH_LIMIT);
}

/** Folders to look in together, read only once every earlier group missed. */
export interface AgentDirectoryGroup {
  readonly roots: (relativePath: string) => ReadonlyArray<string> | Promise<ReadonlyArray<string>>;
  /** Never searched inside: a tool call can name a folder as wide as `/`. */
  readonly literalOnly?: boolean;
}

/** Where to look for a file `reply` cites that no project has, for `findAgentReplyFile`. */
export function agentDirectoryGroups(
  items: ReadonlyArray<TimelineItemSource & { readonly item: ThreadStructureTurnItem }>,
  reply: TimelineItemSource,
  workspaceRoot: string,
  readEnvironmentThreads: () => Promise<Parameters<typeof agentDelegateWorktrees>[3]>,
): ReadonlyArray<AgentDirectoryGroup> {
  const visited = agentWorkingDirectories(items, reply, workspaceRoot).filter(
    (root) => root !== workspaceRoot,
  );
  const entered = agentWorkingDirectories(items, reply, workspaceRoot, "entered");
  // Folders only passed through, such as by `git -C`, can use up the limits on `visited`, so the
  // groups after it leave out only what it looked through in full.
  const tried = (relativePath: string) => [
    workspaceRoot,
    ...(needsWorkspaceBasenameLookup(relativePath)
      ? visited.slice(0, AGENT_DIRECTORY_SEARCH_LIMIT)
      : visited),
  ];
  return [
    { roots: () => visited },
    {
      roots: (relativePath) => {
        const exclude = new Set(tried(relativePath));
        return entered.filter((root) => !exclude.has(root));
      },
    },
    {
      roots: async (relativePath) =>
        agentDelegateWorktrees(
          items,
          reply,
          [...tried(relativePath), ...entered],
          await readEnvironmentThreads(),
        ),
    },
    {
      roots: (relativePath) => agentNamedDirectories(items, reply, workspaceRoot, relativePath),
      literalOnly: true,
    },
  ];
}

/**
 * The file `relativePath` names in the first group of folders that has it: the path as written in
 * any of the group's folders, then a search inside them for a bare name. A later group is read only
 * when every earlier one missed, so a delegate's file never wins over one where the agent worked.
 */
export async function findAgentReplyFile(
  relativePath: string,
  groups: ReadonlyArray<AgentDirectoryGroup>,
  literalFile: (roots: ReadonlyArray<string>) => Promise<string | null>,
  searchRoot: Parameters<typeof findAgentDirectoryMatch>[2],
): Promise<string | null> {
  for (const group of groups) {
    const roots = await group.roots(relativePath);
    if (roots.length === 0) continue;
    const literal = await literalFile(roots);
    if (literal !== null) return literal;
    if (group.literalOnly || !needsWorkspaceBasenameLookup(relativePath)) continue;
    const match = await findAgentDirectoryMatch(relativePath, roots, searchRoot);
    if (match !== null) return match;
  }
  return null;
}
