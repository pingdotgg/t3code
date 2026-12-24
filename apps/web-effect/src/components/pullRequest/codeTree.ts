import type * as Html from "effect/ui/html/Html";

import type { PullRequestFile } from "./pullRequestRef.ts";

const RING =
  "M1.788 4.296c.196-.88.478-1.381.802-1.706s.826-.606 1.706-.802C5.194 1.588 6.387 1.5 8 1.5s2.806.088 3.704.288c.88.196 1.381.478 1.706.802s.607.826.802 1.706c.2.898.288 2.091.288 3.704s-.088 2.806-.288 3.704c-.195.88-.478 1.381-.802 1.706s-.826.607-1.706.802c-.898.2-2.091.288-3.704.288s-2.806-.088-3.704-.288c-.88-.195-1.381-.478-1.706-.802s-.606-.826-.802-1.706C1.588 10.806 1.5 9.613 1.5 8s.088-2.806.288-3.704M8 0C1.412 0 0 1.412 0 8s1.412 8 8 8 8-1.412 8-8-1.412-8-8-8";

// Pierre's file-header change icons, as apps/web's diff viewer draws them.
const CHANGE_ICONS: Record<
  PullRequestFile["changeType"],
  readonly [ReadonlyArray<string>, string]
> = {
  added: [
    [
      "M8 4a.75.75 0 0 1 .75.75v2.5h2.5a.75.75 0 0 1 0 1.5h-2.5v2.5a.75.75 0 0 1-1.5 0v-2.5h-2.5a.75.75 0 0 1 0-1.5h2.5v-2.5A.75.75 0 0 1 8 4",
      RING,
    ],
    "text-success-foreground",
  ],
  deleted: [
    ["M4 8a.75.75 0 0 1 .75-.75h6.5a.75.75 0 0 1 0 1.5h-6.5A.75.75 0 0 1 4 8", RING],
    "text-destructive",
  ],
  modified: [
    [
      "M1.5 8c0 1.613.088 2.806.288 3.704.196.88.478 1.381.802 1.706s.826.607 1.706.802c.898.2 2.091.288 3.704.288s2.806-.088 3.704-.288c.88-.195 1.381-.478 1.706-.802s.607-.826.802-1.706c.2-.898.288-2.091.288-3.704s-.088-2.806-.288-3.704c-.195-.88-.478-1.381-.802-1.706s-.826-.606-1.706-.802C10.806 1.588 9.613 1.5 8 1.5s-2.806.088-3.704.288c-.88.196-1.381.478-1.706.802s-.606.826-.802 1.706C1.588 5.194 1.5 6.387 1.5 8M0 8c0-6.588 1.412-8 8-8s8 1.412 8 8-1.412 8-8 8-8-1.412-8-8m8 3a3 3 0 1 0 0-6 3 3 0 0 0 0 6",
    ],
    "text-info-foreground",
  ],
  renamed: [
    [
      RING,
      "M8.495 4.695a.75.75 0 0 0-.05 1.06L10.486 8l-2.041 2.246a.75.75 0 0 0 1.11 1.008l2.5-2.75a.75.75 0 0 0 0-1.008l-2.5-2.75a.75.75 0 0 0-1.06-.051m-4 0a.75.75 0 0 0-.05 1.06l2.044 2.248-1.796 1.995a.75.75 0 0 0 1.114 1.004l2.25-2.5a.75.75 0 0 0-.002-1.007l-2.5-2.75a.75.75 0 0 0-1.06-.05",
    ],
    "text-info-foreground",
  ],
};

export const ChangeTypeIcon = <M>(h: Html.H<M>, changeType: PullRequestFile["changeType"]) => {
  const [paths, color] = CHANGE_ICONS[changeType];
  return h
    .el("svg")
    .attrs({ width: "16", height: "16", viewBox: "0 0 16 16", fill: "currentColor" })
    .attr("aria-hidden", "true")
    .attr("class", `shrink-0 ${color}`)
    .children(paths.map((d, index) => h.el("path").key(String(index)).attrs({ d })));
};

/** The tree's status letter and colour per change, as apps/web's Pierre file tree. */
export const CHANGE_STATUS: Record<PullRequestFile["changeType"], readonly [string, string]> = {
  added: ["A", "text-success-foreground"],
  deleted: ["D", "text-destructive-foreground"],
  renamed: ["R", "text-info-foreground"],
  modified: ["M", "text-info-foreground"],
};

export type TreeRow =
  | {
      readonly kind: "folder";
      readonly path: string;
      readonly label: string;
      readonly depth: number;
    }
  | {
      readonly kind: "file";
      readonly path: string;
      readonly label: string;
      readonly depth: number;
      readonly file: PullRequestFile;
    };

export const treeRowKey = (row: TreeRow) => `${row.kind === "folder" ? "d" : "f"}:${row.path}`;

/** Folder and file rows, single-child folders compressed into one row as apps/web's tree. */
export function buildTreeRows(
  files: ReadonlyArray<PullRequestFile>,
  foldedFolders: ReadonlySet<string>,
): ReadonlyArray<TreeRow> {
  interface Node {
    readonly folders: Map<string, Node>;
    readonly files: Array<PullRequestFile>;
  }
  const root: Node = { folders: new Map(), files: [] };
  for (const file of files) {
    let node = root;
    for (const part of file.path.split("/").slice(0, -1)) {
      let next = node.folders.get(part);
      if (next === undefined) {
        next = { folders: new Map(), files: [] };
        node.folders.set(part, next);
      }
      node = next;
    }
    node.files.push(file);
  }
  const rows: Array<TreeRow> = [];
  const walk = (node: Node, prefix: string, depth: number) => {
    for (const [name, child] of node.folders) {
      let label = name;
      let current = child;
      let path = prefix ? `${prefix}/${name}` : name;
      while (current.files.length === 0 && current.folders.size === 1) {
        const [nextName, nextNode] = [...current.folders][0]!;
        label = `${label}/${nextName}`;
        path = `${path}/${nextName}`;
        current = nextNode;
      }
      rows.push({ kind: "folder", path, label, depth });
      if (!foldedFolders.has(path)) walk(current, path, depth + 1);
    }
    for (const file of node.files) {
      rows.push({
        kind: "file",
        path: file.path,
        label: file.path.split("/").at(-1) ?? file.path,
        depth,
        file,
      });
    }
  };
  walk(root, "", 0);
  return rows;
}
