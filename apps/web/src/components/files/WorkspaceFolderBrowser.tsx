import type { EnvironmentId, ProjectEntry } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, FolderIcon, FolderOpenIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { cn } from "~/lib/utils";

import { useDirectoryEntries } from "./useDirectoryEntries";

interface DirectoryTreeNode {
  readonly path: string;
  readonly name: string;
  readonly depth: number;
}

function ancestorDirectoriesOf(directory: string | null): ReadonlyArray<string> {
  if (!directory) return [];
  const segments = directory.split("/").filter(Boolean);
  const ancestors: Array<string> = [];
  let current = "";
  for (const segment of segments.slice(0, -1)) {
    current = current ? `${current}/${segment}` : segment;
    ancestors.push(current);
  }
  return ancestors;
}

function buildVisibleDirectoryNodes(
  entries: readonly ProjectEntry[],
  expandedPaths: ReadonlySet<string>,
): ReadonlyArray<DirectoryTreeNode> {
  const byParent = new Map<string, Array<ProjectEntry>>();
  for (const entry of entries) {
    if (entry.kind !== "directory") continue;
    const slash = entry.path.lastIndexOf("/");
    const parent = slash === -1 ? "" : entry.path.slice(0, slash);
    const list = byParent.get(parent) ?? [];
    list.push(entry);
    byParent.set(parent, list);
  }
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  const nodes: Array<DirectoryTreeNode> = [];
  const visit = (parent: string, depth: number) => {
    const children = (byParent.get(parent) ?? []).toSorted((a, b) =>
      collator.compare(a.path, b.path),
    );
    for (const child of children) {
      const slash = child.path.lastIndexOf("/");
      nodes.push({
        path: child.path,
        name: slash === -1 ? child.path : child.path.slice(slash + 1),
        depth,
      });
      if (expandedPaths.has(child.path)) visit(child.path, depth + 1);
    }
  };
  visit("", 1);
  return nodes;
}

function DirectoryTreeRow(props: {
  readonly node: DirectoryTreeNode;
  readonly expanded: boolean;
  readonly selected: boolean;
  readonly loading: boolean;
  readonly onToggleExpand: (path: string) => void;
  readonly onSelect: (path: string) => void;
}) {
  const gt = useGT();
  const { node, expanded, selected, loading } = props;
  return (
    <div
      role="treeitem"
      aria-expanded={expanded}
      aria-selected={selected}
      data-upload-folder-row={node.path}
      className={cn(
        "flex items-center gap-1 rounded-md pr-2 text-xs",
        selected
          ? "bg-primary/12 font-medium text-foreground"
          : "text-foreground/90 hover:bg-accent",
      )}
      style={{ paddingLeft: `${node.depth * 14 + 4}px` }}
    >
      <button
        type="button"
        aria-label={
          expanded
            ? gt("Collapse {folder}", { folder: node.name })
            : gt("Expand {folder}", { folder: node.name })
        }
        className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground hover:text-foreground"
        onClick={() => props.onToggleExpand(node.path)}
      >
        {loading ? (
          <Spinner className="size-3" />
        ) : expanded ? (
          <ChevronDownIcon className="size-3.5" />
        ) : (
          <ChevronRightIcon className="size-3.5" />
        )}
      </button>
      <button
        type="button"
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 py-1 text-left"
        onClick={() => props.onSelect(node.path)}
      >
        {expanded ? (
          <FolderOpenIcon className="size-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" />
        )}
        <span dir="ltr" className="truncate">
          {node.name}
        </span>
      </button>
    </div>
  );
}

export function WorkspaceFolderBrowser(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly projectName: string;
  readonly initialDirectory: string;
  readonly selectedDirectory: string | null;
  readonly onSelectDirectory: (directory: string) => void;
}) {
  const gt = useGT();
  const { entries, load, refresh, ready, error, loadingDirectories } = useDirectoryEntries(
    props.environmentId,
    props.cwd,
  );
  const [expandedPaths, setExpandedPaths] = useState<ReadonlySet<string>>(
    () => new Set(ancestorDirectoriesOf(props.initialDirectory)),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads initially expanded ancestor folders so the pre-filled target directory is visible on open
  useEffect(() => {
    for (const ancestor of ancestorDirectoriesOf(props.initialDirectory)) {
      void load(ancestor);
    }
  }, [load, props.initialDirectory]);

  const toggleExpand = (path: string) => {
    setExpandedPaths((previous) => {
      const next = new Set(previous);
      if (next.has(path)) {
        next.delete(path);
      } else {
        next.add(path);
        void load(path);
      }
      return next;
    });
  };

  const nodes = buildVisibleDirectoryNodes(entries, expandedPaths);
  const isRootSelected = props.selectedDirectory === "";

  return (
    <div
      role="tree"
      aria-label={gt("Workspace folders")}
      className="max-h-48 overflow-y-auto rounded-lg border border-border/70 bg-muted/20 p-1.5"
    >
      <div
        role="treeitem"
        aria-selected={isRootSelected}
        data-upload-folder-row=""
        className={cn(
          "flex items-center rounded-md px-2 text-xs",
          isRootSelected
            ? "bg-primary/12 font-medium text-foreground"
            : "text-foreground/90 hover:bg-accent",
        )}
      >
        <button
          type="button"
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 py-1 text-left"
          onClick={() => props.onSelectDirectory("")}
        >
          <FolderOpenIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate">
            {gt("{projectName} (workspace root)", { projectName: props.projectName })}
          </span>
        </button>
      </div>
      {error ? (
        <div className="flex items-center justify-between gap-2 px-2 py-2 text-xs text-destructive">
          <span className="truncate">{error}</span>
          <Button type="button" size="xs" variant="outline" onClick={refresh}>
            <T>Retry</T>
          </Button>
        </div>
      ) : !ready ? (
        <div className="flex items-center gap-2 px-2 py-2 text-xs text-muted-foreground">
          <Spinner className="size-3" />
          <T>Loading folders…</T>
        </div>
      ) : nodes.length === 0 ? (
        <p className="px-2 py-1.5 text-xs text-muted-foreground">
          <T>No subfolders yet.</T>
        </p>
      ) : (
        nodes.map((node) => (
          <DirectoryTreeRow
            key={node.path}
            node={node}
            expanded={expandedPaths.has(node.path)}
            selected={props.selectedDirectory === node.path}
            loading={loadingDirectories.has(node.path)}
            onToggleExpand={toggleExpand}
            onSelect={props.onSelectDirectory}
          />
        ))
      )}
    </div>
  );
}
