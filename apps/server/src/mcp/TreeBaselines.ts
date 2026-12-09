import * as Effect from "effect/Effect";

/** What one tool result may carry of a tree; the model's context pays for every character. */
const MAX_TREE_CHARS = 20_000;
const MAX_BASELINES = 64;

export const NO_CHANGE = "No change since your last read.";
export const CHANGES_HEADER =
  "Changes since your last read (- removed, + added, ~ changed; other refs still hold):";

export interface TreeRead {
  /** Who read: one baseline per reader, such as a thread's view of one Chrome profile or app. */
  readonly reader: string;
  /** What was read, such as a tab or an app; reading another resets the baseline. */
  readonly target: string;
  /** The page or window instance; a new one, as after navigation, resets the baseline. */
  readonly document: string;
  /** The whole tree, one `- role "name" … [ref=…]` line per node, two spaces per level. */
  readonly tree: string;
  /** The source cut the tree short. */
  readonly truncated?: boolean | undefined;
  /** Return the whole tree even when a baseline exists. */
  readonly full?: boolean | undefined;
}

export interface TreeView {
  readonly tree: string;
  readonly truncated?: true;
}

interface TreeNode {
  readonly key: string;
  readonly parent: string;
  readonly body: string;
}

const REF = /\[ref=([^\]\s]+)\]/;

const parse = (tree: string): ReadonlyArray<TreeNode> => {
  const nodes: TreeNode[] = [];
  const path: string[] = [];
  const repeats = new Map<string, number>();
  for (const line of tree.split("\n")) {
    const body = line.trimStart();
    if (body === "") continue;
    const depth = Math.floor((line.length - body.length) / 2);
    path.length = depth;
    const parent = path[depth - 1] ?? "";
    const ref = REF.exec(body)?.[1];
    let key: string;
    if (ref === undefined) {
      // Nodes without a ref are told apart by where they sit and what they say.
      const base = `${parent}>${body}`;
      const count = (repeats.get(base) ?? 0) + 1;
      repeats.set(base, count);
      key = `${base}#${count}`;
    } else {
      key = `#${ref}`;
    }
    path[depth] = key;
    nodes.push({ key, parent, body: body.startsWith("- ") ? body.slice(2) : body });
  }
  return nodes;
};

/** Lines that turn `before` into `after`; empty when nothing changed. */
export const diffTrees = (before: string, after: string): string => {
  const previous = parse(before);
  const next = parse(after);
  const previousByKey = new Map(previous.map((node) => [node.key, node]));
  const nextKeys = new Set(next.map((node) => node.key));
  const lines: string[] = [];

  // A removed subtree shows as its root and how much went with it.
  const removedRoot = new Map<string, string>();
  const inside = new Map<string, number>();
  const roots: TreeNode[] = [];
  for (const node of previous) {
    if (nextKeys.has(node.key)) continue;
    const root = removedRoot.get(node.parent) ?? node.key;
    removedRoot.set(node.key, root);
    if (root === node.key) roots.push(node);
    else inside.set(root, (inside.get(root) ?? 0) + 1);
  }
  for (const node of roots) {
    const count = inside.get(node.key);
    lines.push(`- ${node.body}${count === undefined ? "" : ` (and ${count} inside)`}`);
  }

  // Added subtrees keep their shape, so new refs read in context.
  const addedDepth = new Map<string, number>();
  for (const node of next) {
    const known = previousByKey.get(node.key);
    if (known === undefined) {
      const parentDepth = addedDepth.get(node.parent);
      const depth = parentDepth === undefined ? 0 : parentDepth + 1;
      addedDepth.set(node.key, depth);
      lines.push(`+ ${"  ".repeat(depth)}${node.body}`);
    } else if (known.body !== node.body || known.parent !== node.parent) {
      lines.push(`~ ${node.body}`);
    }
  }
  return lines.join("\n");
};

const capped = (tree: string, truncated: boolean | undefined): TreeView => {
  if (tree.length <= MAX_TREE_CHARS) return truncated === true ? { tree, truncated } : { tree };
  const cut = tree.lastIndexOf("\n", MAX_TREE_CHARS);
  return { tree: tree.slice(0, cut > 0 ? cut : MAX_TREE_CHARS), truncated: true };
};

/** The whole tree, or only what changed since `previous` when that is shorter. */
const viewTree = (previous: string | undefined, read: TreeRead): TreeView => {
  if (previous !== undefined && read.full !== true) {
    const changes = diffTrees(previous, read.tree);
    if (changes === "") return { tree: NO_CHANGE };
    const diff = `${CHANGES_HEADER}\n${changes}`;
    if (diff.length < read.tree.length) return capped(diff, false);
  }
  return capped(read.tree, read.truncated);
};

export interface TreeBaselines {
  /** Shows `read` against the reader's last read of the same target and document, then keeps it. */
  readonly read: (read: TreeRead) => Effect.Effect<TreeView>;
  /** Drops every reader's baseline of a target that is gone, such as a closed tab. */
  readonly forgetTarget: (target: string) => Effect.Effect<void>;
}

/** The trees readers last saw, the least recently read dropped first. */
export const makeTreeBaselines = (capacity = MAX_BASELINES): TreeBaselines => {
  const entries = new Map<
    string,
    { readonly target: string; readonly document: string; readonly tree: string }
  >();
  return {
    read: (read) =>
      Effect.sync(() => {
        const known = entries.get(read.reader);
        const previous =
          known !== undefined && known.target === read.target && known.document === read.document
            ? known.tree
            : undefined;
        entries.delete(read.reader);
        entries.set(read.reader, {
          target: read.target,
          document: read.document,
          tree: read.tree,
        });
        if (entries.size > capacity) {
          const oldest = entries.keys().next();
          if (oldest.done !== true) entries.delete(oldest.value);
        }
        return viewTree(previous, read);
      }),
    forgetTarget: (target) =>
      Effect.sync(() => {
        for (const [reader, entry] of entries) {
          if (entry.target === target) entries.delete(reader);
        }
      }),
  };
};
