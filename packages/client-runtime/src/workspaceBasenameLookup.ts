import { FILESYSTEM_METADATA_BATCH_LIMIT } from "@t3tools/contracts";
import {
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
  const suffix = relativePath.replaceAll("\\", "/");
  return entries.flatMap((entry) => {
    if (entry.kind !== "file") return [];
    const path = entry.path.replaceAll("\\", "/");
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
  searches: ReadonlyArray<{
    readonly root: string;
    readonly entries: ReadonlyArray<WorkspaceEntryCandidate>;
  }>,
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
 * Resolve a literal link without creating an index. A local path (even a directory)
 * wins; only a missing or unreadable literal permits an alternative exact path.
 */
export async function findLiteralWorkspaceLink(input: {
  readonly relativePath: string;
  readonly cwd: string;
  readonly otherRoots: ReadonlyArray<string>;
  readonly agentRoots: ReadonlyArray<string>;
  readonly metadata: (
    paths: ReadonlyArray<string>,
  ) => Promise<ReadonlyArray<{ readonly kind: string } | null> | undefined>;
  readonly isCurrent: () => boolean;
}): Promise<string | null> {
  const { relativePath, cwd, metadata, isCurrent } = input;
  if (!isCurrent() || workspaceLinkLookupQuery(relativePath, cwd) === null) return null;
  const original = resolveWorkspaceFilePath(relativePath, cwd);
  const first = await metadata([original]);
  if (!isCurrent() || first?.[0] !== null) return null;
  const stripped = stripRepeatedWorkspacePrefix(relativePath, cwd);
  if (stripped !== null) {
    const local = await metadata([resolveWorkspaceFilePath(stripped, cwd)]);
    if (!isCurrent() || local === undefined) return null;
    if (local[0]?.kind === "file") return stripped;
  }
  const paths = [
    ...new Set(
      [...input.otherRoots, ...input.agentRoots]
        .filter((root) => root !== cwd)
        .flatMap((root) => {
          const stripped = stripRepeatedWorkspacePrefix(relativePath, root);
          return [relativePath, ...(stripped === null ? [] : [stripped])].map((candidate) =>
            resolveWorkspaceFilePath(candidate, root),
          );
        }),
    ),
  ].filter((path) => path !== original);
  // Narrow means bounded metadata checks, not a recursive search.
  if (paths.length > FILESYSTEM_METADATA_BATCH_LIMIT || paths.length === 0) return null;
  const found = await metadata(paths);
  if (!isCurrent() || found === undefined) return null;
  const matches = paths.filter((_, index) => found[index]?.kind === "file");
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

export function broaderWorkspaceLinkQuery(path: string, cwd: string): string | null {
  const trimmed = path.trim();
  if (!trimmed || /[\\/]$/.test(trimmed) || trimmed === "." || trimmed === "..") return null;
  // An explicit search may recover an absolute path from a different checkout.
  return workspaceLinkLookupQuery(trimmed, cwd) === null
    ? basenameOfPath(trimmed) || null
    : trimmed;
}

/** Explicit recovery uses the existing path index and matching rules, not a new index API. */
export async function findBroaderWorkspaceLink(input: {
  readonly relativePath: string;
  readonly cwd: string;
  readonly roots: ReadonlyArray<string>;
  readonly environmentId: string;
  readonly isCurrent: () => boolean;
  readonly search: (root: string, query: string) => Promise<ReadonlyArray<WorkspaceEntryCandidate>>;
}): Promise<string | null> {
  const { relativePath, cwd, environmentId, isCurrent } = input;
  const searchRoot = (root: string) => {
    const query = workspaceLinkLookupQuery(relativePath, root);
    if (query === null) return Promise.resolve({ root, entries: [] });
    return searchWorkspaceLinkRoot(
      environmentId,
      root,
      async () => ({
        root,
        entries: await input.search(root, query),
      }),
      isCurrent,
    );
  };
  const own = await searchRoot(cwd);
  if (!isCurrent()) return null;
  const match = pickWorkspaceLinkMatch(relativePath, cwd, own.entries);
  if (match !== null) return match;
  const others = await Promise.all(
    [...new Set(input.roots)].filter((root) => root !== cwd).map(searchRoot),
  );
  return isCurrent() ? pickProjectLinkMatch(relativePath, [own, ...others]) : null;
}

// A missing link can search every project. Bound all link lookups per environment,
// including overlapping clicks, and skip queued searches whose link was superseded.
const WORKSPACE_LINK_SEARCH_CONCURRENCY = 2;
const workspaceLinkSearchQueues = new Map<string, { active: number; waiting: Array<() => void> }>();

export async function searchWorkspaceLinkRoot(
  environmentId: string,
  root: string,
  search: () => Promise<{
    readonly root: string;
    readonly entries: ReadonlyArray<WorkspaceEntryCandidate>;
  }>,
  isCurrent: () => boolean,
): Promise<{ readonly root: string; readonly entries: ReadonlyArray<WorkspaceEntryCandidate> }> {
  if (!isCurrent()) return { root, entries: [] };
  let queue = workspaceLinkSearchQueues.get(environmentId);
  if (!queue) {
    queue = { active: 0, waiting: [] };
    workspaceLinkSearchQueues.set(environmentId, queue);
  }
  const state = queue;
  if (state.active < WORKSPACE_LINK_SEARCH_CONCURRENCY) {
    state.active++;
  } else {
    await new Promise<void>((resolve) => state.waiting.push(resolve));
  }
  try {
    return isCurrent() ? await search() : { root, entries: [] };
  } finally {
    const next = state.waiting.shift();
    if (next) next();
    else if (--state.active === 0) workspaceLinkSearchQueues.delete(environmentId);
  }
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
const CD_OPTION = /^-[LPe@]*$|^--$/;

/** The operands of the `cd` commands in `script`, in order, through `sh -c "<script>"`. */
function cdOperands(script: string): Array<string> {
  const operands: Array<string> = [];
  let words: Array<string> = [];
  let wordOpen = false;
  const endCommand = () => {
    const [name = "", ...rest] = words;
    if (name === "cd") {
      const operand = rest.find((word) => !CD_OPTION.test(word));
      if (operand !== undefined) operands.push(operand);
    } else if (SHELL_NAME.test(name)) {
      const flag = rest.findIndex((word) => /^-[a-zA-Z]*c$/.test(word));
      const inner = flag < 0 ? undefined : rest[rest[flag + 1] === "--" ? flag + 2 : flag + 1];
      if (inner !== undefined && /^(["']).*\1$/s.test(inner)) {
        operands.push(...cdOperands(inner.slice(1, -1)));
      }
    }
    words = [];
    wordOpen = false;
  };
  for (const [token] of script.matchAll(SHELL_TOKEN)) {
    // A here-document's body is data, and where it ends is the shell's to say.
    if (!/^["'#]/.test(token) && token.includes("<<")) break;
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

function literalDirectory(operand: string): string | null {
  const path = /^["']/.test(operand) ? operand.slice(1, -1) : operand;
  // The shell would expand these, and only it knows to what.
  if (!isAbsolutePath(path) || /[$`*?[\]{}"']/.test(path)) return null;
  // Search roots are local directories; the server stats each one.
  if (isNetworkPath(path)) return null;
  return path.includes("\\") && !isWindowsAbsolutePath(path) ? null : path;
}

interface TimelineItemSource {
  readonly sourceThreadId: string;
  readonly sourceItemId: string;
}

/**
 * The folders the commands above `reply` in a thread's timeline changed into, the latest first.
 * A reply cites paths relative to where the agent worked, which no project has to be rooted at.
 * Rows below the reply, a fork's own commands under an inherited one included, came after it.
 */
export function agentWorkingDirectories(
  items: ReadonlyArray<
    TimelineItemSource & { readonly item: { readonly type: string; readonly input?: unknown } }
  >,
  reply: TimelineItemSource,
): ReadonlyArray<string> {
  const directories = new Set<string>();
  const replyIndex = items.findIndex(
    (row) => row.sourceThreadId === reply.sourceThreadId && row.sourceItemId === reply.sourceItemId,
  );
  for (let index = replyIndex - 1; index >= 0; index--) {
    const item = items[index]?.item;
    if (item?.type !== "command_execution" || typeof item.input !== "string") continue;
    for (const operand of cdOperands(item.input).reverse()) {
      const directory = literalDirectory(operand);
      if (directory !== null) directories.add(directory);
      if (directories.size === FILESYSTEM_METADATA_BATCH_LIMIT) return [...directories];
    }
  }
  return [...directories];
}
