import { FILESYSTEM_METADATA_BATCH_LIMIT } from "@t3tools/contracts/filesystem";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { expandHomePath } from "@t3tools/shared/fileLinks";
import {
  isAbsolutePath,
  isNetworkPath,
  isSameOrInsideProjectPath,
  isWindowsAbsolutePath,
  resolveWorkspaceFilePath,
} from "@t3tools/shared/path";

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
const CD_OPTION = /^-[LPe@]+$/;

/** The simple commands in `script` as their words, in order, through `sh -c "<script>"`. */
function shellCommands(script: string): Array<Array<string>> {
  const commands: Array<Array<string>> = [];
  let words: Array<string> = [];
  let wordOpen = false;
  const endCommand = () => {
    const [name = "", ...rest] = words;
    if (SHELL_NAME.test(name)) {
      const endOfOptions = rest.indexOf("--");
      const options = endOfOptions < 0 ? rest : rest.slice(0, endOfOptions);
      // `-o`/`-O` take an argument, which would move the script past the next word.
      const flag = options.findIndex((word) => /^-[a-np-zA-NP-Z]*c[a-np-zA-NP-Z]*$/.test(word));
      const inner = flag < 0 ? undefined : rest[rest[flag + 1] === "--" ? flag + 2 : flag + 1];
      if (inner !== undefined && /^(["']).*\1$/s.test(inner)) {
        commands.push(...shellCommands(inner.slice(1, -1)));
      }
    } else if (words.length > 0) {
      commands.push(words);
    }
    words = [];
    wordOpen = false;
  };
  for (const [token] of script.matchAll(SHELL_TOKEN)) {
    // A here-document's body is data, and where it ends is the shell's to say.
    if (!/^["'#]/.test(token) && /(?<!<)<<(?!<)/.test(token)) break;
    if (/^[;&|()\n]/.test(token)) endCommand();
    else if (/^[ \t]/.test(token) || (!wordOpen && token.startsWith("#"))) wordOpen = false;
    else if (wordOpen) words[words.length - 1] += token;
    else {
      words.push(token);
      wordOpen = true;
    }
  }
  endCommand();
  return commands;
}

/** The folder a `cd` with these arguments names, or null for `cd -`. */
function cdOperand(rest: ReadonlyArray<string>): string | null {
  let index = 0;
  while (index < rest.length && CD_OPTION.test(rest[index]!)) index++;
  if (rest[index] === "--") index++;
  const operand = rest[index];
  return operand === "-" ? null : (operand ?? "~");
}

function literalDirectory(operand: string, workspaceRoot: string): string | null {
  // The shell keeps a quoted `~/` as written, so only a bare one means the home folder.
  const isHome =
    operand.startsWith("~/") || (isWindowsAbsolutePath(workspaceRoot) && operand.startsWith("~\\"));
  const path = /^["']/.test(operand)
    ? operand.slice(1, -1)
    : operand === "~"
      ? (expandHomePath("~/", workspaceRoot)?.slice(0, -1) ?? operand)
      : isHome
        ? (expandHomePath(operand, workspaceRoot) ?? operand)
        : operand;
  // The shell would expand these, and only it knows to what.
  if (!isAbsolutePath(path) || /[$`*?[\]{}"']/.test(path)) return null;
  // Search roots are local directories; the server stats each one.
  if (isNetworkPath(path)) return null;
  return path.includes("\\") && !isWindowsAbsolutePath(path) ? null : path;
}

/** `relative` read from the folder `base` with `.` and `..` applied, or null at a drive's root. */
function joinDirectory(base: string, relative: string): string | null {
  if (isNetworkPath(base)) return null;
  const isWindows = isWindowsAbsolutePath(base);
  const separators = isWindows ? /[\\/]+/ : /\/+/;
  const [root = "", ...rest] = base.split(separators);
  const folders = rest.filter(Boolean);
  for (const segment of relative.split(separators)) {
    if (segment === "..") folders.pop();
    else if (segment !== "" && segment !== ".") folders.push(segment);
  }
  return folders.length === 0 ? null : [root, ...folders].join(isWindows ? "\\" : "/");
}

/** The folder a shell word names from `base`: a full path, or a relative one the shell leaves as is. */
function operandDirectory(
  operand: string,
  base: string | null,
  workspaceRoot: string,
): string | null {
  const literal = literalDirectory(operand, workspaceRoot);
  if (literal !== null) return joinDirectory(literal, "");
  const path = /^["']/.test(operand) ? operand.slice(1, -1) : operand;
  // A leading `~` is a home folder the shell resolves, or in quotes a folder nobody names.
  if (base === null || isAbsolutePath(path) || /^~|^$|[$`*?[\]{}"']/.test(path)) return null;
  return path.includes("\\") && !isWindowsAbsolutePath(base) ? null : joinDirectory(base, path);
}

// Git options before the subcommand that take the next word as their value.
const GIT_VALUE_OPTION = /^(?:-c|--(?:git-dir|work-tree|namespace|config-env|super-prefix))$/;
const MAX_NAMED_PATH_LENGTH = 1024;

interface CommandDirectories {
  /** Operands of `cd`, as written. */
  readonly changed: Array<string>;
  /** Folders a command ran in other than by a full-path `cd`. */
  readonly ran: Array<string>;
  /** Full paths among the commands' arguments. */
  readonly named: Array<string>;
}

/** The folders `script` points at, each list in the script's order, starting in `cwd`. */
function commandDirectories(
  script: string,
  cwd: string | null,
  workspaceRoot: string,
): CommandDirectories {
  const found: CommandDirectories = { changed: [], ran: [], named: [] };
  let current = cwd;
  for (const [name = "", ...rest] of shellCommands(script)) {
    let firstArgument = 0;
    if (name === "cd") {
      const operand = cdOperand(rest);
      if (operand === null) {
        current = null;
        continue;
      }
      found.changed.push(operand);
      const isFullPath = literalDirectory(operand, workspaceRoot) !== null;
      current = operandDirectory(operand, current, workspaceRoot);
      if (!isFullPath && current !== null) found.ran.push(current);
      continue;
    }
    if (/(?:^|\/)git$/.test(name)) {
      let directory = current;
      let moved = false;
      for (; firstArgument < rest.length; firstArgument++) {
        const word = rest[firstArgument]!;
        if (word === "-C" && firstArgument + 1 < rest.length) {
          directory = operandDirectory(rest[++firstArgument]!, directory, workspaceRoot);
          moved = true;
        } else if (GIT_VALUE_OPTION.test(word)) firstArgument++;
        else if (!word.startsWith("-")) break;
      }
      if (moved && directory !== null) found.ran.push(directory);
    }
    for (const word of rest.slice(firstArgument)) {
      if (word.length > MAX_NAMED_PATH_LENGTH) continue;
      const path = literalDirectory(word, workspaceRoot);
      if (path !== null) found.named.push(path);
    }
  }
  return found;
}

interface TimelineItemSource {
  readonly sourceThreadId: string;
  readonly sourceItemId: string;
}

type TimelineToolRow = TimelineItemSource & {
  readonly item: {
    readonly type: string;
    readonly input?: unknown;
    readonly cwd?: unknown;
    readonly pattern?: unknown;
    readonly results?: unknown;
  };
};

/** Where the rows above a reply say its agent worked, the latest first in each list. */
export interface AgentDirectories {
  /** Folders a command changed into with `cd <full path>`. */
  readonly changed: ReadonlyArray<string>;
  /** Other folders a command ran in: its own working folder, a relative `cd`, `git -C`. */
  readonly ran: ReadonlyArray<string>;
  /** Folders at or above a full path a command, a read or a search named. Never searched inside. */
  readonly named: ReadonlyArray<string>;
}

/**
 * The folders outside the thread's own the rows above `reply` in a timeline point at.
 * A reply cites paths relative to where the agent worked, which no project has to be rooted at.
 * Rows below the reply, a fork's own commands under an inherited one included, came after it.
 */
export function agentReplyDirectories(
  items: ReadonlyArray<TimelineToolRow>,
  reply: TimelineItemSource,
  workspaceRoot: string,
): AgentDirectories {
  const changed = new Set<string>();
  const ran = new Set<string>();
  const named = new Set<string>();
  const isFull = () => ran.size + named.size >= FILESYSTEM_METADATA_BATCH_LIMIT;
  // The workspace lookup already covers the thread's own folder.
  const isOutside = (path: string) => !isSameOrInsideProjectPath(workspaceRoot, path);
  const addRan = (path: string) => {
    if (!isFull() && isOutside(path)) ran.add(path);
  };
  // A reply's path can start at any folder above the one named: `docs/a.md` after `ls /repo/docs`.
  const addNamed = (path: unknown) => {
    if (
      typeof path !== "string" ||
      path.length > MAX_NAMED_PATH_LENGTH ||
      !isAbsolutePath(path) ||
      path.includes("\n") ||
      (path.includes("\\") && !isWindowsAbsolutePath(path)) ||
      /^\/(?:dev|proc)\//.test(path) ||
      !isOutside(path)
    ) {
      return;
    }
    for (
      let folder = joinDirectory(path, "");
      folder !== null && !isFull();
      folder = joinDirectory(folder, "..")
    ) {
      named.add(folder);
    }
  };
  const result = (): AgentDirectories => {
    const other = [...ran].filter((path) => !changed.has(path));
    return {
      changed: [...changed],
      ran: other,
      named: [...named].filter((path) => !changed.has(path) && !ran.has(path)),
    };
  };
  const replyIndex = items.findIndex(
    (row) => row.sourceThreadId === reply.sourceThreadId && row.sourceItemId === reply.sourceItemId,
  );
  for (let index = replyIndex - 1; index >= 0; index--) {
    const item = items[index]?.item;
    if (item?.type === "command_execution" && typeof item.input === "string") {
      const cwd =
        typeof item.cwd === "string" && isAbsolutePath(item.cwd)
          ? joinDirectory(item.cwd, "")
          : null;
      const found = commandDirectories(item.input, cwd ?? workspaceRoot, workspaceRoot);
      for (const operand of found.changed.reverse()) {
        const directory = literalDirectory(operand, workspaceRoot);
        if (directory !== null) changed.add(directory);
        if (changed.size === FILESYSTEM_METADATA_BATCH_LIMIT) return result();
      }
      for (const directory of found.ran.reverse()) addRan(directory);
      if (cwd !== null) addRan(cwd);
      for (const path of found.named.reverse()) addNamed(path);
    } else if (item?.type === "dynamic_tool" && typeof item.input === "object" && item.input) {
      for (const value of Object.values(item.input)) addNamed(value);
    } else if (item?.type === "file_search") {
      addNamed(item.pattern);
      for (const found of Array.isArray(item.results) ? item.results : []) {
        if (isFull()) break;
        addNamed((found as { readonly fileName?: unknown } | null)?.fileName);
      }
    }
  }
  return result();
}

/** Every folder {@link agentReplyDirectories} lists: changed into, then ran in, then named. */
export function agentWorkingDirectories(
  items: ReadonlyArray<TimelineToolRow>,
  reply: TimelineItemSource,
  workspaceRoot: string,
): ReadonlyArray<string> {
  const { changed, ran, named } = agentReplyDirectories(items, reply, workspaceRoot);
  return [...changed, ...ran, ...named];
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

type AgentDirectoryRoots = () => ReadonlyArray<string> | Promise<ReadonlyArray<string>>;

/**
 * Folders to look in together, read only once every earlier group missed. `{ paths }` folders are
 * tried with the path as written only: a folder above a file the agent named is no place to search.
 */
export type AgentDirectoryGroup = AgentDirectoryRoots | { readonly paths: AgentDirectoryRoots };

/**
 * The lookup order for a reply: where the agent changed into, where else it ran commands, its
 * delegates' worktrees, then the folders it only named. A named folder is a guess from an argument,
 * so a file there never wins over a delegate's.
 */
export function agentDirectoryGroups(
  directories: AgentDirectories,
  delegates: AgentDirectoryRoots,
): ReadonlyArray<AgentDirectoryGroup> {
  return [
    () => directories.changed,
    () => directories.ran,
    delegates,
    { paths: () => directories.named },
  ];
}

/**
 * The agent's folders a lookup has been through by the time it reaches the delegates, for
 * {@link agentDelegateWorktrees} to leave out. A `ran` folder past the search limit was never
 * searched, so a delegate working there is still looked in.
 */
export function agentSearchedDirectories(directories: AgentDirectories): ReadonlyArray<string> {
  return [...directories.changed, ...directories.ran.slice(0, AGENT_DIRECTORY_SEARCH_LIMIT)];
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
    const pathsOnly = typeof group !== "function";
    const roots = await (pathsOnly ? group.paths : group)();
    if (roots.length === 0) continue;
    const literal = await literalFile(roots);
    if (literal !== null) return literal;
    if (pathsOnly || !needsWorkspaceBasenameLookup(relativePath)) continue;
    const match = await findAgentDirectoryMatch(relativePath, roots, searchRoot);
    if (match !== null) return match;
  }
  return null;
}
