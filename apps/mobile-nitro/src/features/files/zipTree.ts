import { foldSearchText } from "@t3tools/shared/path";
import { msg, part as gtPart, plural } from "gt-i18n";

import { m, type MessageResolver } from "../../i18n/messages.ts";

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
}

interface MutableNode {
  path: string;
  name: string;
  entry: ZipEntry | null;
  children: Map<string, MutableNode>;
}

interface CachedZipTree {
  readonly entries: readonly ZipEntry[];
  readonly paths: readonly string[];
  readonly dirs: readonly boolean[];
  readonly tree: readonly ZipTreeNode[];
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const zipTreeCache = new WeakMap<readonly ZipEntry[], CachedZipTree>();
const foldedPathCache = new WeakMap<ZipEntry, { readonly raw: string; readonly folded: string }>();

function compareMutableNodes(left: MutableNode, right: MutableNode): number {
  return (left.entry === null) !== (right.entry === null)
    ? left.entry === null
      ? -1
      : 1
    : collator.compare(left.name, right.name);
}

function freeze(node: MutableNode): ZipTreeNode {
  let current = node;
  let label = node.name;
  while (current.path !== "" && current.entry === null && current.children.size === 1) {
    const [only] = current.children.values();
    if (!only || only.entry !== null) break;
    current = only;
    label = `${label}/${only.name}`;
  }
  const rawChildren = [...current.children.values()];
  if (rawChildren.length > 1) {
    rawChildren.sort(compareMutableNodes);
  }
  const children: ZipTreeNode[] = new Array(rawChildren.length);
  let fileCount = 0;
  for (let i = 0; i < rawChildren.length; i += 1) {
    const child = freeze(rawChildren[i]!);
    children[i] = child;
    fileCount += child.fileCount;
  }
  return Object.freeze({
    path: current.path,
    label,
    entry: current.entry,
    children: Object.freeze(children),
    fileCount: current.entry === null ? fileCount : 1,
  });
}

function isCachedTreeValid(cached: CachedZipTree, entries: readonly ZipEntry[]): boolean {
  if (cached.entries.length !== entries.length) return false;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (
      entry === undefined ||
      cached.entries[i] !== entry ||
      cached.paths[i] !== entry.path ||
      cached.dirs[i] !== entry.isDirectory
    ) {
      return false;
    }
  }
  return true;
}

function insertEntry(root: MutableNode, entry: ZipEntry): void {
  const entryPath = entry.path;
  const length = entryPath.length;
  let start = 0;
  while (start < length && entryPath.charCodeAt(start) === 47) start += 1;
  if (start >= length) return;

  let current = root;
  while (start < length) {
    const slash = entryPath.indexOf("/", start);
    const partEnd = slash === -1 ? length : slash;
    const part = start === 0 && slash === -1 ? entryPath : entryPath.slice(start, partEnd);

    let nextStart = slash === -1 ? length : slash + 1;
    while (nextStart < length && entryPath.charCodeAt(nextStart) === 47) nextStart += 1;

    const leaf = nextStart >= length && !entry.isDirectory;
    const key = leaf ? part : `${part}/`;
    let child = current.children.get(key);
    if (!child) {
      child = {
        path: current.path === "" ? part : `${current.path}/${part}`,
        name: part,
        entry: leaf ? entry : null,
        children: new Map(),
      };
      current.children.set(key, child);
    }
    current = child;
    start = nextStart;
  }
}

export function buildZipTree(entries: ReadonlyArray<ZipEntry>): ReadonlyArray<ZipTreeNode> {
  const cached = zipTreeCache.get(entries);
  if (cached && isCachedTreeValid(cached, entries)) {
    return cached.tree;
  }

  const length = entries.length;
  const snapshotEntries: ZipEntry[] = new Array(length);
  const snapshotPaths: string[] = new Array(length);
  const snapshotDirs: boolean[] = new Array(length);
  const root: MutableNode = { path: "", name: "", entry: null, children: new Map() };
  for (let i = 0; i < length; i += 1) {
    const entry = entries[i]!;
    snapshotEntries[i] = entry;
    snapshotPaths[i] = entry.path;
    snapshotDirs[i] = entry.isDirectory;
    insertEntry(root, entry);
  }
  const tree = freeze(root).children;
  zipTreeCache.set(entries, {
    entries: snapshotEntries,
    paths: snapshotPaths,
    dirs: snapshotDirs,
    tree,
  });
  return tree;
}

function getFoldedPath(entry: ZipEntry): string {
  const raw = entry.path;
  const cached = foldedPathCache.get(entry);
  if (cached && cached.raw === raw) return cached.folded;
  const folded = foldSearchText(raw);
  foldedPathCache.set(entry, { raw, folded });
  return folded;
}

function flatten(
  output: ZipTreeRow[],
  node: ZipTreeNode,
  depth: number,
  collapsed: ReadonlySet<string>,
  query: string,
): boolean {
  if (node.entry) {
    if (query && !getFoldedPath(node.entry).includes(query)) return false;
    output.push({ node, depth });
    return true;
  }
  const start = output.length;
  output.push({ node, depth });
  let visible = !query;
  if (query || !collapsed.has(node.path)) {
    for (const child of node.children) {
      if (flatten(output, child, depth + 1, collapsed, query)) visible = true;
    }
  }
  if (!visible) {
    output.length = start;
    return false;
  }
  return true;
}

export function flattenZipTree(
  nodes: ReadonlyArray<ZipTreeNode>,
  collapsed: ReadonlySet<string>,
  query: string,
): ReadonlyArray<ZipTreeRow> {
  const output: ZipTreeRow[] = [];
  const normalized = foldSearchText(query.trim());
  for (const node of nodes) flatten(output, node, 0, collapsed, normalized);
  return output;
}

export function zipFolderLabel(label: string) {
  const parts = label.split("/");
  const name = parts.at(-1) ?? label;
  if (parts.length > 3) return { prefix: `${parts[0]}/…/${parts.at(-2)}/`, name };
  return { prefix: parts.length > 1 ? `${parts.slice(0, -1).join("/")}/` : "", name };
}

export function zipDownloadTimeLeft(
  input: {
    readonly receivedBytes: number;
    readonly totalBytes: number;
    readonly elapsedMs: number;
  },
  resolve: MessageResolver = m,
) {
  if (
    input.receivedBytes <= 0 ||
    input.totalBytes <= input.receivedBytes ||
    input.elapsedMs < 1000
  ) {
    return null;
  }
  const seconds = Math.ceil(
    ((input.totalBytes - input.receivedBytes) * input.elapsedMs) / input.receivedBytes / 1000,
  );
  return seconds < 60
    ? resolve(
        msg`${plural(
          { seconds },
          {
            one: gtPart`About ${{ seconds }} second left`,
            other: gtPart`About ${{ seconds }} seconds left`,
          },
        )}`,
      )
    : resolve(
        msg`${plural(
          { minutes: Math.ceil(seconds / 60) },
          {
            one: gtPart`About ${{ minutes: Math.ceil(seconds / 60) }} minute left`,
            other: gtPart`About ${{ minutes: Math.ceil(seconds / 60) }} minutes left`,
          },
        )}`,
      );
}

export function isZipFile(file: { readonly name: string; readonly mimeType?: string }) {
  const mime = file.mimeType?.split(";", 1)[0]?.trim().toLowerCase();
  return (
    mime === "application/zip" ||
    mime === "application/x-zip-compressed" ||
    file.name.toLowerCase().endsWith(".zip")
  );
}
