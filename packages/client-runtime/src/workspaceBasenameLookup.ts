import { FILESYSTEM_METADATA_BATCH_LIMIT } from "@t3tools/contracts/filesystem";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { expandHomePath } from "@t3tools/shared/fileLinks";
import {
  gitBashPathToWindows,
  isAbsolutePath,
  isNetworkPath,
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
 * thread's workspace, else its absolute path across `projects`. Callers try each set of folders only
 * after the lookup there that keeps case has missed.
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

type CommandOperands = (words: ReadonlyArray<string>) => ReadonlyArray<string>;

// A command without these letters cannot name a folder. Quotes stay in a word, so `c"d"` is not
// read as `cd` either.
const mayChangeDirectory = (script: string) => script.includes("cd");
const mayNameGitDirectory = (script: string) => script.includes("-C") && script.includes("git");

const cdOperands: CommandOperands = ([name, ...rest]) => {
  if (name !== "cd") return [];
  let index = 0;
  while (index < rest.length && CD_OPTION.test(rest[index]!)) index++;
  if (rest[index] === "--") index++;
  const operand = rest[index];
  return operand === "-" ? [] : [operand ?? "~"];
};

const GIT_OPTION_WITH_VALUE = /^(?:-c|--(?:git-dir|work-tree|namespace|config-env|attr-source))$/;

// Git's global `-C <path>`, before the subcommand. A later relative `-C` starts from the one
// before it, so only the last one names the folder, and only when it is written in full.
const gitDirectoryOperands: CommandOperands = (words) => {
  let index = 0;
  while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index] ?? "")) index++;
  if (!/(?:^|\/)git$/.test(words[index] ?? "")) return [];
  let operand: string | undefined;
  for (index++; words[index]?.startsWith("-"); index++) {
    if (words[index] === "-C") operand = words[++index];
    else if (GIT_OPTION_WITH_VALUE.test(words[index]!)) index++;
  }
  return operand === undefined ? [] : [operand];
};

/** What `operandsOf` reads from the commands in `script`, in order, through `sh -c "<script>"`. */
function commandOperands(script: string, operandsOf: CommandOperands): Array<string> {
  const operands: Array<string> = [];
  let words: Array<string> = [];
  let wordOpen = false;
  const endCommand = () => {
    const [name = "", ...rest] = words;
    operands.push(...operandsOf(words));
    if (SHELL_NAME.test(name)) {
      const endOfOptions = rest.indexOf("--");
      const options = endOfOptions < 0 ? rest : rest.slice(0, endOfOptions);
      // `-o`/`-O` take an argument, which would move the script past the next word.
      const flag = options.findIndex((word) => /^-[a-np-zA-NP-Z]*c[a-np-zA-NP-Z]*$/.test(word));
      const inner = flag < 0 ? undefined : rest[rest[flag + 1] === "--" ? flag + 2 : flag + 1];
      if (inner !== undefined && /^(["']).*\1$/s.test(inner)) {
        operands.push(...commandOperands(inner.slice(1, -1), operandsOf));
      }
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
  return operands;
}

function literalDirectory(operand: string, workspaceRoot: string): string | null {
  // The shell keeps a quoted `~/` as written, so only a bare one means the home folder.
  const isHome =
    operand.startsWith("~/") || (isWindowsAbsolutePath(workspaceRoot) && operand.startsWith("~\\"));
  const written = /^["']/.test(operand)
    ? operand.slice(1, -1)
    : operand === "~"
      ? (expandHomePath("~/", workspaceRoot)?.slice(0, -1) ?? operand)
      : isHome
        ? (expandHomePath(operand, workspaceRoot) ?? operand)
        : operand;
  const path = isWindowsAbsolutePath(workspaceRoot) ? gitBashPathToWindows(written) : written;
  // The shell would expand these, and only it knows to what.
  if (!isAbsolutePath(path) || /[$`*?[\]{}"']/.test(path)) return null;
  // Search roots are local directories; the server stats each one.
  if (isNetworkPath(path)) return null;
  // In a path written with `/`, Git Bash's `/c/` included, a backslash is a shell escape.
  return path.includes("\\") && !isWindowsAbsolutePath(written) ? null : path;
}

interface TimelineItemSource {
  readonly sourceThreadId: string;
  readonly sourceItemId: string;
}

type CommandTimelineItems = ReadonlyArray<
  TimelineItemSource & { readonly item: { readonly type: string; readonly input?: unknown } }
>;

function commandDirectories(
  items: CommandTimelineItems,
  reply: TimelineItemSource,
  workspaceRoot: string,
  mayHaveOperands: (script: string) => boolean,
  operandsOf: CommandOperands,
): ReadonlyArray<string> {
  const directories = new Set<string>();
  const replyIndex = items.findIndex(
    (row) => row.sourceThreadId === reply.sourceThreadId && row.sourceItemId === reply.sourceItemId,
  );
  for (let index = replyIndex - 1; index >= 0; index--) {
    const item = items[index]?.item;
    if (item?.type !== "command_execution" || typeof item.input !== "string") continue;
    if (!mayHaveOperands(item.input)) continue;
    for (const operand of commandOperands(item.input, operandsOf).reverse()) {
      const directory = literalDirectory(operand, workspaceRoot);
      if (directory !== null) directories.add(directory);
      if (directories.size === FILESYSTEM_METADATA_BATCH_LIMIT) return [...directories];
    }
  }
  return [...directories];
}

/**
 * The folders the commands above `reply` in a thread's timeline changed into, the latest first.
 * A reply cites paths relative to where the agent worked, which no project has to be rooted at.
 * Rows below the reply, a fork's own commands under an inherited one included, came after it.
 */
export function agentWorkingDirectories(
  items: CommandTimelineItems,
  reply: TimelineItemSource,
  workspaceRoot: string,
): ReadonlyArray<string> {
  return commandDirectories(items, reply, workspaceRoot, mayChangeDirectory, cdOperands);
}

/**
 * The folders the commands above `reply` ran Git in with `git -C`, the latest first, leaving out
 * `exclude`. Git ran there without the shell moving, so callers try these after the workspace's
 * own files and every folder the agent did change into.
 */
export function agentGitDirectories(
  items: CommandTimelineItems,
  reply: TimelineItemSource,
  workspaceRoot: string,
  exclude: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const seen = new Set(exclude.map(directoryKey));
  return commandDirectories(
    items,
    reply,
    workspaceRoot,
    mayNameGitDirectory,
    gitDirectoryOperands,
  ).filter((directory) => !seen.has(directoryKey(directory)));
}

type FileChangeTimelineItems = ReadonlyArray<
  TimelineItemSource & {
    readonly item: {
      readonly type: string;
      readonly fileName?: string;
      readonly changes?: ReadonlyArray<{ readonly path: string }> | undefined;
    };
  }
>;

/**
 * The folders `relativePath` starts from in the files the agent changed above `reply`, the latest
 * first, leaving out `exclude`. A file tool takes an absolute path, so no command names the folder.
 */
export function agentEditedDirectories(
  items: FileChangeTimelineItems,
  reply: TimelineItemSource,
  relativePath: string,
  exclude: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const suffix = `/${relativePath
    .trim()
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/+)+/, "")}`;
  const seen = new Set(exclude.map(directoryKey));
  const directories: Array<string> = [];
  const replyIndex = items.findIndex(
    (row) => row.sourceThreadId === reply.sourceThreadId && row.sourceItemId === reply.sourceItemId,
  );
  for (let index = replyIndex - 1; index >= 0; index--) {
    const item = items[index]?.item;
    if (item?.type !== "file_change") continue;
    const paths = [item.fileName, ...(item.changes ?? []).map((change) => change.path)];
    for (const path of paths) {
      if (path === undefined || !isAbsolutePath(path) || isNetworkPath(path)) continue;
      const matches = isWindowsAbsolutePath(path)
        ? path.replaceAll("\\", "/").toLowerCase().endsWith(suffix.toLowerCase())
        : path.endsWith(suffix);
      if (!matches) continue;
      const directory = directoryKey(path.slice(0, path.length - suffix.length + 1));
      if (seen.has(directory)) continue;
      seen.add(directory);
      directories.push(directory);
      if (directories.length === FILESYSTEM_METADATA_BATCH_LIMIT) return directories;
    }
  }
  return directories;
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

/** Folders to look in together for a path, read only once every earlier group missed. */
export type AgentDirectoryGroup = (
  relativePath: string,
) => ReadonlyArray<string> | Promise<ReadonlyArray<string>>;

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
    const roots = await group(relativePath);
    if (roots.length === 0) continue;
    const literal = await literalFile(roots);
    if (literal !== null) return literal;
    if (!needsWorkspaceBasenameLookup(relativePath)) continue;
    const match = await findAgentDirectoryMatch(relativePath, roots, searchRoot);
    if (match !== null) return match;
  }
  return null;
}

/**
 * `findAgentReplyFile` for a client that has not searched the reply's workspace: the folders in
 * `groups`, then in a Windows workspace the one file the path shortens, with case ignored if need
 * be, then the `gitDirectories`. The workspace's own file wins over a folder Git only ran in: a
 * Windows host finds a file there under any case, so a hit says nothing about the link's spelling.
 */
export async function findReplyFileBeyondWorkspacePath(
  relativePath: string,
  workspaceRoot: string,
  groups: ReadonlyArray<AgentDirectoryGroup>,
  gitDirectories: AgentDirectoryGroup,
  literalFile: Parameters<typeof findAgentReplyFile>[2],
  searchRoot: Parameters<typeof findAgentDirectoryMatch>[2],
): Promise<string | null> {
  const found = await findAgentReplyFile(relativePath, groups, literalFile, searchRoot);
  if (found !== null) return found;
  const own =
    isWindowsAbsolutePath(workspaceRoot) &&
    !needsWorkspaceBasenameLookup(relativePath) &&
    workspaceLinkLookupQuery(relativePath, workspaceRoot) !== null
      ? await searchRoot(workspaceRoot)
      : null;
  const match =
    (own &&
      (pickWorkspaceLinkMatch(relativePath, workspaceRoot, own.entries) ??
        pickCaseInsensitiveLinkMatch(relativePath, own, []))) ??
    (await findAgentReplyFile(relativePath, [gitDirectories], literalFile, searchRoot));
  return match === null ? null : resolveWorkspaceFilePath(match, workspaceRoot);
}
