import type { ProjectEntry, ProjectListEntriesResult } from "@t3tools/contracts/project";

export interface FileTreeNode {
  readonly path: string;
  readonly name: string;
  readonly kind: ProjectEntry["kind"];
  readonly ignored?: boolean;
  readonly children: ReadonlyArray<FileTreeNode>;
}

export interface VisibleFileTreeNode {
  readonly node: FileTreeNode;
  readonly depth: number;
}

interface MutableFileTreeNode {
  path: string;
  name: string;
  kind: ProjectEntry["kind"];
  ignored?: boolean;
  children: Map<string, MutableFileTreeNode>;
}

const fileNameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function compareNodes(
  left: Pick<FileTreeNode, "kind" | "name">,
  right: Pick<FileTreeNode, "kind" | "name">,
): number {
  if (left.kind !== right.kind) {
    return left.kind === "directory" ? -1 : 1;
  }
  return fileNameCollator.compare(left.name, right.name);
}

function freezeNode(node: MutableFileTreeNode): FileTreeNode {
  return {
    path: node.path,
    name: node.name,
    kind: node.kind,
    ...(node.ignored ? { ignored: true } : {}),
    children: [...node.children.values()].sort(compareNodes).map(freezeNode),
  };
}

/** Builds a sorted hierarchical tree from flat workspace entries (matching apps/mobile's fileTree). */
export function buildFileTree(entries: ReadonlyArray<ProjectEntry>): ReadonlyArray<FileTreeNode> {
  const root: MutableFileTreeNode = { path: "", name: "", kind: "directory", children: new Map() };

  for (const entry of entries) {
    const parts = entry.path.split("/").filter(Boolean);
    if (parts.length === 0) continue;

    let current = root;
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index];
      if (!part) continue;

      const path = parts.slice(0, index + 1).join("/");
      const isLeaf = index === parts.length - 1;
      const kind = isLeaf ? entry.kind : "directory";
      let child = current.children.get(part);
      if (!child) {
        child = { path, name: part, kind, children: new Map() };
        current.children.set(part, child);
      } else if (isLeaf) {
        child.kind = entry.kind;
      }
      if (isLeaf && entry.ignored) child.ignored = true;
      current = child;
    }
  }

  return [...root.children.values()].sort(compareNodes).map(freezeNode);
}

function flattenNode(
  output: VisibleFileTreeNode[],
  node: FileTreeNode,
  depth: number,
  expanded: ReadonlySet<string>,
  searchResultPaths: ReadonlySet<string> | null,
): boolean {
  const isSearching = searchResultPaths !== null;
  const matches = searchResultPaths?.has(node.path) ?? false;
  let descendantMatches = false;
  const start = output.length;
  output.push({ node, depth });

  if (node.kind === "directory" && (expanded.has(node.path) || isSearching)) {
    for (const child of node.children) {
      if (flattenNode(output, child, depth + 1, expanded, searchResultPaths)) {
        descendantMatches = true;
      }
    }
  }

  const visible = !isSearching || matches || descendantMatches;
  if (!visible) {
    output.length = start;
    return false;
  }

  return matches || descendantMatches;
}

/** Flattens expanded (or search-matched) nodes in depth-first display order. */
export function flattenFileTree(input: {
  readonly nodes: ReadonlyArray<FileTreeNode>;
  readonly expanded: ReadonlySet<string>;
  readonly searchResultPaths?: ReadonlySet<string> | null;
}): ReadonlyArray<VisibleFileTreeNode> {
  const output: VisibleFileTreeNode[] = [];
  for (const node of input.nodes) {
    flattenNode(output, node, 0, input.expanded, input.searchResultPaths ?? null);
  }
  return output;
}

/** Returns every ancestor directory path leading to `relativePath` (excluding the leaf itself). */
export function ancestorDirectories(
  relativePath: string | null | undefined,
): ReadonlyArray<string> {
  if (!relativePath) return [];
  const parts = relativePath.split("/").filter(Boolean);
  const ancestors: string[] = [];
  for (let index = 1; index < parts.length; index += 1) {
    ancestors.push(parts.slice(0, index).join("/"));
  }
  return ancestors;
}

/**
 * Paths under `directory` whose branch a fresh listing of `directory` no longer shows as a folder.
 * buildFileTree infers parents from child paths, so a removed folder must lose its whole branch.
 */
export function removedDirectoryBranches(
  paths: Iterable<string>,
  directory: string,
  listing: ProjectListEntriesResult,
): ReadonlySet<string> {
  const prefix = directory === "" ? "" : `${directory}/`;
  const children = new Map(listing.entries.map((entry) => [entry.path, entry.kind]));
  const removed = new Set<string>();
  for (const path of paths) {
    if (!path.startsWith(prefix)) continue;
    const end = path.indexOf("/", prefix.length);
    const kind = children.get(end === -1 ? path : path.slice(0, end));
    if (kind === "file" || (kind === undefined && !listing.truncated)) removed.add(path);
  }
  return removed;
}
