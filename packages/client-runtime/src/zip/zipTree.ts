import { foldSearchText } from "@t3tools/shared/path";

export interface ZipEntry {
  readonly path: string;
  readonly name: string;
  readonly isDirectory: boolean;
  readonly sizeBytes: number;
  readonly mimeType: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
}

export interface ZipTreeNode {
  readonly path: string;
  readonly label: string;
  readonly entry: ZipEntry | null;
  readonly children: ReadonlyArray<ZipTreeNode>;
  readonly fileCount: number;
}

export interface ZipTreeRow {
  readonly node: ZipTreeNode;
  readonly depth: number;
  readonly collapsed: boolean;
  readonly fileCount: number;
}

interface MutableNode {
  path: string;
  name: string;
  entry: ZipEntry | null;
  children: Map<string, MutableNode>;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
// An opened archive never changes its entries, so array and entry identity are enough as keys.
const treeCache = new WeakMap<ReadonlyArray<ZipEntry>, ReadonlyArray<ZipTreeNode>>();
const foldedPathCache = new WeakMap<ZipEntry, string>();

function freeze(node: MutableNode): ZipTreeNode {
  let current = node;
  let label = node.name;
  while (current.path !== "" && current.entry === null && current.children.size === 1) {
    const [only] = current.children.values();
    if (!only || only.entry !== null) break;
    current = only;
    label = `${label}/${only.name}`;
  }
  const children = [...current.children.values()]
    .sort((left, right) =>
      (left.entry === null) !== (right.entry === null)
        ? left.entry === null
          ? -1
          : 1
        : collator.compare(left.name, right.name),
    )
    .map(freeze);
  return {
    path: current.path,
    label,
    entry: current.entry,
    children,
    fileCount:
      current.entry === null ? children.reduce((sum, child) => sum + child.fileCount, 0) : 1,
  };
}

export function buildZipTree(entries: ReadonlyArray<ZipEntry>): ReadonlyArray<ZipTreeNode> {
  const cached = treeCache.get(entries);
  if (cached) return cached;
  const root: MutableNode = { path: "", name: "", entry: null, children: new Map() };
  for (const entry of entries) {
    const parts = entry.path.split("/").filter(Boolean);
    let current = root;
    parts.forEach((part, index) => {
      const leaf = index === parts.length - 1 && !entry.isDirectory;
      const key = leaf ? part : `${part}/`;
      let child = current.children.get(key);
      if (!child) {
        child = {
          path: current.path ? `${current.path}/${part}` : part,
          name: part,
          entry: leaf ? entry : null,
          children: new Map(),
        };
        current.children.set(key, child);
      }
      current = child;
    });
  }
  const tree = freeze(root).children;
  treeCache.set(entries, tree);
  return tree;
}

function foldedPath(entry: ZipEntry): string {
  let folded = foldedPathCache.get(entry);
  if (folded === undefined) {
    folded = foldSearchText(entry.path);
    foldedPathCache.set(entry, folded);
  }
  return folded;
}

const EMPTY_COLLAPSED: ReadonlySet<string> = new Set();

function countMatches(node: ZipTreeNode, query: string): number {
  if (node.entry) return foldedPath(node.entry).includes(query) ? 1 : 0;
  return node.children.reduce((sum, child) => sum + countMatches(child, query), 0);
}

function flatten(
  output: ZipTreeRow[],
  node: ZipTreeNode,
  depth: number,
  collapsed: ReadonlySet<string>,
  query: string,
): number {
  if (node.entry) {
    if (query && !foldedPath(node.entry).includes(query)) return 0;
    output.push({ node, depth, collapsed: false, fileCount: 1 });
    return 1;
  }
  if (collapsed.has(node.path)) {
    const fileCount = query ? countMatches(node, query) : node.fileCount;
    if (query && fileCount === 0) return 0;
    output.push({ node, depth, collapsed: true, fileCount });
    return fileCount;
  }
  const start = output.length;
  output.push({ node, depth, collapsed: false, fileCount: node.fileCount });
  let fileCount = 0;
  for (const child of node.children)
    fileCount += flatten(output, child, depth + 1, collapsed, query);
  if (query && fileCount === 0) {
    output.length = start;
    return 0;
  }
  if (query) output[start] = { node, depth, collapsed: false, fileCount };
  return fileCount;
}

export function flattenZipTree(
  nodes: ReadonlyArray<ZipTreeNode>,
  collapsed: ReadonlySet<string>,
  query: string,
  filterCollapsed: ReadonlySet<string> = EMPTY_COLLAPSED,
): ReadonlyArray<ZipTreeRow> {
  const output: ZipTreeRow[] = [];
  const normalized = foldSearchText(query.trim());
  const active = normalized ? filterCollapsed : collapsed;
  for (const node of nodes) flatten(output, node, 0, active, normalized);
  return output;
}

export function zipFolderLabel(label: string) {
  const parts = label.split("/");
  const name = parts.at(-1) ?? label;
  if (parts.length > 3) return { prefix: `${parts[0]}/…/${parts.at(-2)}/`, name };
  return { prefix: parts.length > 1 ? `${parts.slice(0, -1).join("/")}/` : "", name };
}
