import type { GitHistoryFile, GitHistoryRef, GitHistoryRepository } from "@t3tools/contracts";

export interface FileTreeFolderNode<T extends GitHistoryFile = GitHistoryFile> {
  readonly kind: "folder";
  readonly id: string;
  readonly label: string;
  readonly children: readonly FileTreeNode<T>[];
  readonly filePaths: readonly string[];
}

export interface FileTreeLeafNode<T extends GitHistoryFile = GitHistoryFile> {
  readonly kind: "file";
  readonly id: string;
  readonly name: string;
  readonly dirPath: string;
  readonly file: T;
}

export type FileTreeNode<T extends GitHistoryFile = GitHistoryFile> =
  | FileTreeFolderNode<T>
  | FileTreeLeafNode<T>;

interface MutableFolder<T extends GitHistoryFile> {
  id: string;
  label: string;
  folders: Map<string, MutableFolder<T>>;
  files: FileTreeLeafNode<T>[];
}

function finalizeFolder<T extends GitHistoryFile>(folder: MutableFolder<T>): FileTreeFolderNode<T> {
  let current = folder;
  let combinedLabel = folder.label;
  while (current.files.length === 0 && current.folders.size === 1) {
    const onlyChild = [...current.folders.values()][0]!;
    combinedLabel = `${combinedLabel}/${onlyChild.label}`;
    current = onlyChild;
  }
  const childFolders = [...current.folders.values()]
    .toSorted((a, b) => a.label.localeCompare(b.label))
    .map(finalizeFolder);
  const childFiles = current.files.toSorted((a, b) => a.name.localeCompare(b.name));
  const children: FileTreeNode<T>[] = [...childFolders, ...childFiles];
  const filePaths = [
    ...childFolders.flatMap((item) => item.filePaths),
    ...childFiles.map((item) => item.file.path),
  ];
  return {
    kind: "folder",
    id: current.id,
    label: combinedLabel,
    children,
    filePaths,
  };
}

export function buildChangedFileTree<T extends GitHistoryFile>(
  files: readonly T[],
): readonly FileTreeNode<T>[] {
  const root: MutableFolder<T> = { id: "", label: "", folders: new Map(), files: [] };
  for (const file of files) {
    const segments = file.path.split("/").filter(Boolean);
    const fileName = segments.at(-1) ?? file.path;
    const dirs = segments.slice(0, -1);
    let cursor = root;
    let prefix = "";
    for (const segment of dirs) {
      prefix = prefix ? `${prefix}/${segment}` : segment;
      let child = cursor.folders.get(segment);
      if (!child) {
        child = { id: prefix, label: segment, folders: new Map(), files: [] };
        cursor.folders.set(segment, child);
      }
      cursor = child;
    }
    cursor.files.push({
      kind: "file",
      id: file.path,
      name: fileName,
      dirPath: dirs.join("/"),
      file,
    });
  }
  const topFolders = [...root.folders.values()]
    .toSorted((a, b) => a.label.localeCompare(b.label))
    .map(finalizeFolder);
  const topFiles = root.files.toSorted((a, b) => a.name.localeCompare(b.name));
  return [...topFolders, ...topFiles];
}

export function collectAllFolderIds<T extends GitHistoryFile>(
  nodes: readonly FileTreeNode<T>[],
): string[] {
  const ids: string[] = [];
  const visit = (items: readonly FileTreeNode<T>[]) => {
    for (const item of items) {
      if (item.kind === "folder") {
        ids.push(item.id);
        visit(item.children);
      }
    }
  };
  visit(nodes);
  return ids;
}

export type TriCheckState = "checked" | "unchecked" | "indeterminate";

export function resolveFolderCheckState(
  filePaths: readonly string[],
  selectedPaths: ReadonlySet<string>,
): TriCheckState {
  if (filePaths.length === 0) return "unchecked";
  let checkedCount = 0;
  for (const filePath of filePaths) {
    if (selectedPaths.has(filePath)) checkedCount += 1;
  }
  if (checkedCount === 0) return "unchecked";
  if (checkedCount === filePaths.length) return "checked";
  return "indeterminate";
}

export function toggleSelectedPaths(
  selectedPaths: ReadonlySet<string>,
  paths: readonly string[],
  checked: boolean,
): Set<string> {
  const next = new Set(selectedPaths);
  for (const item of paths) {
    if (checked) next.add(item);
    else next.delete(item);
  }
  return next;
}

export function gitFileStatusMeta(status: string): {
  readonly code: string;
  readonly className: string;
} {
  const code = (status[0] ?? "M").toUpperCase();
  switch (code) {
    case "A":
      return { code: "A", className: "text-success" };
    case "D":
      return { code: "D", className: "text-destructive" };
    case "R":
      return { code: "R", className: "text-guest" };
    case "C":
      return { code: "C", className: "text-warning" };
    case "U":
      return { code: "U", className: "font-bold text-destructive" };
    case "?":
      return { code: "?", className: "text-muted-foreground" };
    default:
      return { code, className: "text-info" };
  }
}

export interface RefTreeFolderNode {
  readonly kind: "folder";
  readonly id: string;
  readonly label: string;
  readonly children: readonly RefTreeNode[];
}

export interface RefTreeLeafNode {
  readonly kind: "ref";
  readonly id: string;
  readonly label: string;
  readonly shortName: string;
  readonly ref: GitHistoryRef;
  readonly isCurrent: boolean;
}

export type RefTreeNode = RefTreeFolderNode | RefTreeLeafNode;

interface MutableRefFolder {
  id: string;
  label: string;
  folders: Map<string, MutableRefFolder>;
  refs: RefTreeLeafNode[];
}

function finalizeRefFolder(folder: MutableRefFolder): RefTreeFolderNode {
  const childFolders = [...folder.folders.values()]
    .toSorted((a, b) => a.label.localeCompare(b.label))
    .map(finalizeRefFolder);
  const childRefs = folder.refs.toSorted((a, b) => a.label.localeCompare(b.label));
  return {
    kind: "folder",
    id: folder.id,
    label: folder.label,
    children: [...childFolders, ...childRefs],
  };
}

export function stripRefPrefix(refName: string): string {
  return refName.replace(/^refs\/(heads|remotes|tags)\//, "");
}

export function buildHierarchicalRefTree(
  refs: readonly GitHistoryRef[],
  kind: GitHistoryRef["kind"],
  currentBranch: string | null,
  filterText: string,
): readonly RefTreeNode[] {
  const query = filterText.trim().toLowerCase();
  const root: MutableRefFolder = { id: kind, label: kind, folders: new Map(), refs: [] };
  for (const ref of refs) {
    if (ref.kind !== kind) continue;
    const shortName = stripRefPrefix(ref.name);
    if (query && !shortName.toLowerCase().includes(query)) continue;
    const segments = shortName.split("/").filter(Boolean);
    const leafLabel = segments.at(-1) ?? shortName;
    const dirs = segments.slice(0, -1);
    let cursor = root;
    let prefix: string = kind;
    for (const dir of dirs) {
      prefix = `${prefix}/${dir}`;
      let next = cursor.folders.get(dir);
      if (!next) {
        next = { id: prefix, label: dir, folders: new Map(), refs: [] };
        cursor.folders.set(dir, next);
      }
      cursor = next;
    }
    cursor.refs.push({
      kind: "ref",
      id: ref.name,
      label: leafLabel,
      shortName,
      ref,
      isCurrent: kind === "local" && currentBranch !== null && shortName === currentBranch,
    });
  }
  return finalizeRefFolder(root).children;
}

export function resolveHeadRef(repository: GitHistoryRepository): GitHistoryRef | null {
  if (repository.branch) {
    const localRef = repository.refs.find((ref) => ref.name === `refs/heads/${repository.branch}`);
    if (localRef) return localRef;
  }
  return null;
}
