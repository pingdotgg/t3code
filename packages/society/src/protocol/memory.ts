/**
 * Shared memory: a binary tree of leaves (notes) and nodes (summaries of their children).
 * A leaf records one durable fact, decision or outcome; an inner node summarises the span of
 * leaves beneath it. The tree is read with `memory_view`, `memory_zoom` and `memory_search`,
 * and written with `memory_note`.
 */

export type MemoryScope = "global" | `project:${string}`;

export type MemorySourceType =
  | "message"
  | "turn"
  | "inter_agent"
  | "pr_merge"
  | "todo_done"
  | "note"
  | "system";

export interface MemoryLeaf {
  id: number;
  scope: MemoryScope;
  source_type: MemorySourceType;
  /** The message, turn, to-do or pull request the note came from, or null. */
  source_ref: string | null;
  /** The address of the agent that wrote it, or `human`. */
  author: string;
  content: string;
  created_at: string;
}

export interface MemoryNode {
  id: number;
  scope: MemoryScope;
  /** 0 for a leaf's node; each parent is one level above its children. */
  level: number;
  left_id: number | null;
  right_id: number | null;
  /** Set when this node wraps a leaf rather than two children. */
  leaf_id: number | null;
  parent_id: number | null;
  /** The summary of the span beneath this node; the leaf's text for a leaf node. */
  summary: string;
  /** The earliest and latest leaf times under this node. */
  span_start: string;
  span_end: string;
  created_at: string;
}

/** A node as a tree view carries it: a leaf node includes its leaf, an inner node its children. */
export interface MemoryTreeNode extends MemoryNode {
  leaf?: MemoryLeaf;
  children?: MemoryTreeNode[];
}

export interface MemoryTreeView {
  scope: MemoryScope;
  totalLeaves: number;
  totalNodes: number;
  /** Leaves not yet summarised into a parent. */
  uncompactedLeaves: number;
  roots: MemoryTreeNode[];
  /** The tree as text, ready for a prompt or a reply. */
  rendered: string;
}

/** One node zoomed into: the node, its leaf when it is a leaf, and its children. */
export interface MemoryZoomResult {
  node: MemoryNode;
  leaf: MemoryLeaf | null;
  children: MemoryZoomResult[];
}

export interface MemorySearchHit {
  leaf: MemoryLeaf;
  /** The node that holds the leaf, or null when it has not been compacted yet. */
  node_id: number | null;
  snippet: string;
  score: number;
}

export function isMemoryScope(value: unknown): value is MemoryScope {
  if (typeof value !== "string") return false;
  if (value === "global") return true;
  return value.startsWith("project:") && value.length > "project:".length;
}
