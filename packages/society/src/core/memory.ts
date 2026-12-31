import type * as NodeSqlite from "node:sqlite";

import type { T3Bridge } from "../bridge.ts";
import type { SocietyProject } from "../protocol/entities.ts";
import { isMemoryScope } from "../protocol/memory.ts";
import type {
  MemoryLeaf,
  MemoryNode,
  MemoryScope,
  MemorySearchHit,
  MemorySourceType,
  MemoryTreeNode,
  MemoryTreeView,
  MemoryZoomResult,
} from "../protocol/memory.ts";
import type { RoleModelSelection, SocietyRole } from "../protocol/models.ts";
import { SocietyError } from "./errors.ts";
import type { SocietyEventBus } from "./events.ts";
import type { SocietyStore } from "./store.ts";

/**
 * The UniiChat-style hierarchical memory engine: verbatim leaves on disk, a binary tree of
 * summaries over them built in the background, and logarithmic prompt-cache-friendly rendering.
 */

export interface CompactorModelResolver {
  resolve(role: SocietyRole): Promise<RoleModelSelection | null>;
}

export interface AppendLeafInput {
  readonly scope: MemoryScope;
  readonly sourceType: MemorySourceType;
  readonly sourceRef?: string | null | undefined;
  readonly author: string;
  readonly content: string;
  readonly createdAt?: string | undefined;
}

const LEAF_SUMMARY_PROMPT =
  "Summarize the memory note in one crisp line of at most 160 characters. Keep names, ids, numbers, paths, commit SHAs and decisions exact. Reply with the line only.";

const MERGE_SUMMARY_PROMPT =
  "Merge the two adjacent memory summaries into one crisp summary of at most 220 characters. Keep names, ids, numbers, paths, commit SHAs and decisions exact. Reply with the summary only.";

const MAX_LEAF_SUMMARY_CHARS = 160;
const MAX_MERGE_SUMMARY_CHARS = 220;
const MAX_RENDERED_LEAF_CHARS = 300;
const MAX_ZOOM_DEPTH = 8;
const DEFAULT_VIEW_MAX_TOKENS = 1500;
const MIN_VIEW_BYTES = 256;
const MAX_VIEW_BYTES = 32_000;
const BYTES_PER_TOKEN = 4;
const DEFAULT_SEARCH_LIMIT = 20;
const MAX_SEARCH_LIMIT = 100;
const DEFAULT_RENDER_MAX_BYTES = 6000;

const MONTH_NAMES = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const encoder = new TextEncoder();

type SqlRow = Record<string, NodeSqlite.SQLOutputValue>;

interface RenderEntry {
  readonly text: string;
  readonly left?: RenderEntry;
  readonly right?: RenderEntry;
}

interface DateParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

function byteLength(text: string): number {
  return encoder.encode(text).length;
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

function truncate(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars === 1) return "\u2026";
  return `${text.slice(0, maxChars - 1).trimEnd()}\u2026`;
}

function clampToBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (byteLength(text) <= maxBytes) return text;
  const ellipsis = "\u2026";
  const ellipsisBytes = byteLength(ellipsis);
  if (maxBytes <= ellipsisBytes) return text.slice(0, maxBytes);
  const budget = maxBytes - ellipsisBytes;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (byteLength(text.slice(0, mid)) <= budget) low = mid;
    else high = mid - 1;
  }
  return low >= text.length ? text : `${text.slice(0, low)}${ellipsis}`;
}

function parseDateParts(iso: string): DateParts | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})/u.exec(iso.trim());
  if (match !== null) {
    const year = Number(match[1] ?? Number.NaN);
    const month = Number(match[2] ?? Number.NaN);
    const day = Number(match[3] ?? Number.NaN);
    if (Number.isFinite(year) && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return { year, month, day };
    }
  }
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  return {
    year: parsed.getUTCFullYear(),
    month: parsed.getUTCMonth() + 1,
    day: parsed.getUTCDate(),
  };
}

function monthName(month: number): string {
  return MONTH_NAMES[month - 1] ?? "?";
}

function formatDay(parts: DateParts): string {
  return `${monthName(parts.month)} ${parts.day}`;
}

function formatSpan(startIso: string, endIso: string): string {
  const start = parseDateParts(startIso);
  const end = parseDateParts(endIso);
  if (start === null) return end === null ? "?" : formatDay(end);
  if (end === null) return formatDay(start);
  if (start.year === end.year && start.month === end.month && start.day === end.day) {
    return formatDay(start);
  }
  if (start.year === end.year) {
    if (start.month === end.month) {
      return `${monthName(start.month)} ${start.day}\u2013${end.day}`;
    }
    return `${formatDay(start)}\u2013${formatDay(end)}`;
  }
  return `${formatDay(start)}, ${start.year}\u2013${formatDay(end)}, ${end.year}`;
}

function rowText(row: SqlRow, key: string): string {
  const value = row[key];
  if (value === null || value === undefined) return "";
  return typeof value === "string" ? value : String(value);
}

function rowNullableText(row: SqlRow, key: string): string | null {
  const value = row[key];
  if (value === null || value === undefined) return null;
  return typeof value === "string" ? value : String(value);
}

function rowNumber(row: SqlRow, key: string): number {
  const value = row[key];
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string") return Number(value);
  return 0;
}

function rowNullableNumber(row: SqlRow, key: string): number | null {
  const value = row[key];
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function toLeaf(row: SqlRow): MemoryLeaf {
  return {
    id: rowNumber(row, "id"),
    scope: rowText(row, "scope") as MemoryScope,
    source_type: rowText(row, "source_type") as MemorySourceType,
    source_ref: rowNullableText(row, "source_ref"),
    author: rowText(row, "author"),
    content: rowText(row, "content"),
    created_at: rowText(row, "created_at"),
  };
}

function toNode(row: SqlRow): MemoryNode {
  return {
    id: rowNumber(row, "id"),
    scope: rowText(row, "scope") as MemoryScope,
    level: rowNumber(row, "level"),
    left_id: rowNullableNumber(row, "left_id"),
    right_id: rowNullableNumber(row, "right_id"),
    leaf_id: rowNullableNumber(row, "leaf_id"),
    parent_id: rowNullableNumber(row, "parent_id"),
    summary: rowText(row, "summary"),
    span_start: rowText(row, "span_start"),
    span_end: rowText(row, "span_end"),
    created_at: rowText(row, "created_at"),
  };
}

function toFtsQuery(raw: string): string | null {
  const chunks = raw
    .trim()
    .split(/\s+/u)
    .filter((chunk) => chunk.length > 0);
  const quoted: string[] = [];
  for (const chunk of chunks) {
    if (!/[\p{L}\p{N}]/u.test(chunk)) continue;
    quoted.push(`"${chunk.replaceAll('"', '""')}"`);
  }
  return quoted.length > 0 ? quoted.join(" ") : null;
}

function fallbackLeafSummary(leaf: MemoryLeaf): string {
  const author = collapseWhitespace(leaf.author);
  const content = collapseWhitespace(leaf.content);
  const body = author.length > 0 ? `[${author}] ${content}` : content;
  return truncate(body, MAX_LEAF_SUMMARY_CHARS);
}

function fallbackMergeSummary(left: MemoryNode, right: MemoryNode): string {
  return truncate(`${left.summary} | ${right.summary}`, MAX_MERGE_SUMMARY_CHARS);
}

function oneLineSummary(raw: unknown, maxChars: number): string {
  if (typeof raw !== "string") return "";
  return truncate(collapseWhitespace(raw), maxChars);
}

function nodeLine(node: MemoryNode): string {
  return `[m:${node.id} | ${formatSpan(node.span_start, node.span_end)}] ${collapseWhitespace(node.summary)}`;
}

function leafLine(leaf: MemoryLeaf): string {
  const content = truncate(collapseWhitespace(leaf.content), MAX_RENDERED_LEAF_CHARS);
  return `[leaf:${leaf.id} | ${formatSpan(leaf.created_at, leaf.created_at)}] (${leaf.author}) ${content}`;
}

function assertScope(scope: unknown): asserts scope is MemoryScope {
  if (!isMemoryScope(scope)) {
    throw new SocietyError("invalid_request", `Invalid memory scope: ${String(scope)}`);
  }
}

export class MemoryEngine {
  readonly #store: SocietyStore;
  readonly #bridge: T3Bridge;
  readonly #events: SocietyEventBus;
  readonly #models: CompactorModelResolver;
  readonly #active = new Set<Promise<void>>();
  readonly #scheduled = new Set<MemoryScope>();
  readonly #rerun = new Set<MemoryScope>();
  readonly #scopeChains = new Map<MemoryScope, Promise<void>>();

  constructor(
    store: SocietyStore,
    bridge: T3Bridge,
    events: SocietyEventBus,
    models: CompactorModelResolver,
  ) {
    this.#store = store;
    this.#bridge = bridge;
    this.#events = events;
    this.#models = models;
  }

  appendLeaf(input: AppendLeafInput): MemoryLeaf {
    assertScope(input.scope);
    if (typeof input.content !== "string" || input.content.trim().length === 0) {
      throw new SocietyError("invalid_request", "Memory note content must not be empty");
    }
    const createdAt = input.createdAt ?? new Date().toISOString();
    const sourceRef = input.sourceRef ?? null;
    if (sourceRef !== null) {
      const existing = this.#store.db
        .prepare(
          `SELECT id, scope, source_type, source_ref, author, content, created_at
           FROM memory_leaves
           WHERE scope = ? AND source_type = ? AND source_ref = ?
           LIMIT 1`,
        )
        .get(input.scope, input.sourceType, sourceRef) as unknown as MemoryLeaf | undefined;
      if (existing !== undefined) return existing;
    }
    const result = this.#store.db
      .prepare(
        `INSERT INTO memory_leaves (scope, source_type, source_ref, author, content, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(input.scope, input.sourceType, sourceRef, input.author, input.content, createdAt);
    const leaf: MemoryLeaf = {
      id: Number(result.lastInsertRowid),
      scope: input.scope,
      source_type: input.sourceType,
      source_ref: sourceRef,
      author: input.author,
      content: input.content,
      created_at: createdAt,
    };
    this.#events.emit("memory.updated", { scope: input.scope, leafId: leaf.id });
    this.scheduleCompact(input.scope);
    return leaf;
  }

  scheduleCompact(scope: MemoryScope): void {
    assertScope(scope);
    if (this.#scheduled.has(scope)) {
      this.#rerun.add(scope);
      return;
    }
    this.#scheduled.add(scope);
    let settle: () => void = () => {};
    const done = new Promise<void>((resolve) => {
      settle = resolve;
    });
    this.#active.add(done);
    void (async () => {
      try {
        for (;;) {
          this.#rerun.delete(scope);
          await this.compactScope(scope);
          if (!this.#rerun.has(scope)) break;
        }
      } catch {
        // Background compaction is best effort: leaves stay readable as uncompacted notes.
      } finally {
        this.#scheduled.delete(scope);
        this.#active.delete(done);
        settle();
      }
    })();
  }

  async awaitIdle(): Promise<void> {
    while (this.#active.size > 0) {
      await Promise.all(this.#active);
    }
  }

  async compactScope(
    scope: MemoryScope,
  ): Promise<{ leavesCompacted: number; parentsCreated: number }> {
    assertScope(scope);
    const previous = this.#scopeChains.get(scope) ?? Promise.resolve();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => gate);
    this.#scopeChains.set(scope, chained);
    await previous;
    try {
      return await this.#compactScopeInner(scope);
    } finally {
      release();
      if (this.#scopeChains.get(scope) === chained) this.#scopeChains.delete(scope);
    }
  }

  renderMemoryView(scope: MemoryScope, maxBytes: number = DEFAULT_RENDER_MAX_BYTES): string {
    assertScope(scope);
    const budget = Number.isFinite(maxBytes)
      ? Math.max(0, Math.trunc(maxBytes))
      : DEFAULT_RENDER_MAX_BYTES;
    if (budget === 0) return "";
    const nodes = this.#nodesInScope(scope);
    const entries: RenderEntry[] = [];
    if (nodes.length > 0) {
      const byId = new Map<number, MemoryNode>();
      for (const node of nodes) byId.set(node.id, node);
      const roots = nodes.filter((node) => node.parent_id === null);
      for (const root of roots) {
        entries.push(this.#renderEntryFor(root, byId, new Set<number>()));
      }
    }
    for (const leaf of this.#uncompactedLeaves(scope)) {
      entries.push({ text: leafLine(leaf) });
    }
    if (entries.length === 0) return "";
    return this.#renderEntries(entries, budget);
  }

  renderForMaster(
    projects: readonly Pick<SocietyProject, "t3_project_id" | "slug" | "name">[],
    maxBytes: number = DEFAULT_RENDER_MAX_BYTES,
  ): string {
    const budget = Number.isFinite(maxBytes)
      ? Math.max(0, Math.trunc(maxBytes))
      : DEFAULT_RENDER_MAX_BYTES;
    if (budget === 0) return "";
    const globalView = this.renderMemoryView("global", Math.floor(budget * 0.75));
    const lines: string[] = [
      "GLOBAL MEMORY",
      globalView.length > 0 ? globalView : "(no memory yet)",
      "",
      "PROJECTS MEMORY ROOTS",
    ];
    let used = byteLength(lines.join("\n")) + 1;
    let added = 0;
    for (const project of projects) {
      const rootLine = this.#topRootLine(`project:${project.t3_project_id}`);
      if (rootLine === null) continue;
      const label =
        project.name.length > 0 && project.name !== project.slug
          ? `${project.slug} (${project.name})`
          : project.slug;
      const line = `- ${label}: ${rootLine}`;
      const remaining = budget - used;
      if (remaining <= 0) break;
      const lineBytes = byteLength(line);
      if (lineBytes <= remaining) {
        lines.push(line);
        used += lineBytes + 1;
        added += 1;
        continue;
      }
      const fitted = clampToBytes(line, remaining);
      if (fitted.length > 0) {
        lines.push(fitted);
        added += 1;
      }
      break;
    }
    if (added === 0) lines.push("(none)");
    const output = lines.join("\n");
    return byteLength(output) <= budget ? output : clampToBytes(output, budget);
  }

  renderForProject(t3ProjectId: string, maxBytes: number = DEFAULT_RENDER_MAX_BYTES): string {
    if (typeof t3ProjectId !== "string" || t3ProjectId.trim().length === 0) {
      throw new SocietyError("invalid_request", "Project id must not be empty");
    }
    const budget = Number.isFinite(maxBytes)
      ? Math.max(0, Math.trunc(maxBytes))
      : DEFAULT_RENDER_MAX_BYTES;
    if (budget === 0) return "";
    const projectView = this.renderMemoryView(`project:${t3ProjectId}`, Math.floor(budget * 0.8));
    const globalLines = this.#topRootLines("global", 2);
    const header = [
      `PROJECT MEMORY (${t3ProjectId})`,
      projectView.length > 0 ? projectView : "(no memory yet)",
      "",
      "GLOBAL MEMORY ROOT",
    ].join("\n");
    const parts: string[] = [header];
    let used = byteLength(header) + 1;
    for (const globalLine of globalLines.length > 0 ? globalLines : ["(empty)"]) {
      const remaining = budget - used;
      if (remaining <= 0) break;
      const lineBytes = byteLength(globalLine);
      if (lineBytes <= remaining) {
        parts.push(globalLine);
        used += lineBytes + 1;
      } else {
        const fitted = clampToBytes(globalLine, remaining);
        if (fitted.length > 0) parts.push(fitted);
        break;
      }
    }
    const output = parts.join("\n");
    return byteLength(output) <= budget ? output : clampToBytes(output, budget);
  }

  zoom(nodeId: number, depth = 1): MemoryZoomResult {
    const row = this.#store.db.prepare(`SELECT * FROM memory_nodes WHERE id = ?`).get(nodeId);
    if (row === undefined) {
      throw new SocietyError("not_found", `Memory node ${nodeId} not found`);
    }
    const maxDepth = Number.isFinite(depth)
      ? Math.max(0, Math.min(MAX_ZOOM_DEPTH, Math.trunc(depth)))
      : 0;
    return this.#buildZoom(toNode(row), maxDepth, new Set<number>());
  }

  view(
    scope: MemoryScope = "global",
    maxTokens: number = DEFAULT_VIEW_MAX_TOKENS,
  ): { scope: MemoryScope; view: string; totalLeaves: number; totalNodes: number } {
    assertScope(scope);
    const tokens = Number.isFinite(maxTokens) ? maxTokens : DEFAULT_VIEW_MAX_TOKENS;
    const maxBytes = Math.max(
      MIN_VIEW_BYTES,
      Math.min(MAX_VIEW_BYTES, Math.floor(tokens * BYTES_PER_TOKEN)),
    );
    return {
      scope,
      view: this.renderMemoryView(scope, maxBytes),
      totalLeaves: this.#countLeaves(scope),
      totalNodes: this.#countNodes(scope),
    };
  }

  search(
    query: string,
    scope?: MemoryScope,
    limit: number = DEFAULT_SEARCH_LIMIT,
  ): MemorySearchHit[] {
    if (typeof query !== "string") return [];
    const ftsQuery = toFtsQuery(query);
    if (ftsQuery === null) return [];
    if (scope !== undefined) assertScope(scope);
    const max = Number.isFinite(limit)
      ? Math.max(1, Math.min(MAX_SEARCH_LIMIT, Math.trunc(limit)))
      : DEFAULT_SEARCH_LIMIT;
    const params: Array<string | number> = [ftsQuery];
    let scopeClause = "";
    if (scope !== undefined) {
      scopeClause = " AND ml.scope = ?";
      params.push(scope);
    }
    params.push(max);
    const rows = this.#store.db
      .prepare(
        `SELECT ml.id, ml.scope, ml.source_type, ml.source_ref, ml.author, ml.content, ml.created_at,
                mn.id AS node_id,
                snippet(memory_leaves_fts, 0, '[', ']', '...', 12) AS snippet,
                bm25(memory_leaves_fts) AS score_rank
         FROM memory_leaves_fts
         JOIN memory_leaves ml ON ml.id = memory_leaves_fts.rowid
         LEFT JOIN memory_nodes mn ON mn.leaf_id = ml.id
         WHERE memory_leaves_fts MATCH ?${scopeClause}
         ORDER BY score_rank ASC, ml.id DESC
         LIMIT ?`,
      )
      .all(...params);
    return rows.map((row) => ({
      leaf: toLeaf(row),
      node_id: rowNullableNumber(row, "node_id"),
      snippet: rowText(row, "snippet"),
      score: -rowNumber(row, "score_rank"),
    }));
  }

  async note(text: string, author: string, scope: MemoryScope = "global"): Promise<MemoryLeaf> {
    const leaf = this.appendLeaf({
      scope,
      sourceType: "note",
      sourceRef: null,
      author,
      content: text,
    });
    await this.awaitIdle();
    return leaf;
  }

  getTree(scope: MemoryScope): MemoryTreeView {
    assertScope(scope);
    const nodes = this.#nodesInScope(scope);
    const byId = new Map<number, MemoryNode>();
    for (const node of nodes) byId.set(node.id, node);
    const leafCache = new Map<number, MemoryLeaf | null>();
    const roots = nodes
      .filter((node) => node.parent_id === null)
      .map((node) => this.#toTreeNode(node, byId, leafCache, new Set<number>()));
    return {
      scope,
      totalLeaves: this.#countLeaves(scope),
      totalNodes: this.#countNodes(scope),
      uncompactedLeaves: this.#countUncompactedLeaves(scope),
      roots,
      rendered: this.renderMemoryView(scope),
    };
  }

  listScopes(): MemoryScope[] {
    const rows = this.#store.db
      .prepare(`SELECT scope FROM memory_leaves UNION SELECT scope FROM memory_nodes`)
      .all();
    const scopes = new Set<MemoryScope>(["global"]);
    for (const row of rows) {
      const scope = rowText(row, "scope");
      if (isMemoryScope(scope)) scopes.add(scope);
    }
    return [...scopes].sort((left, right) => {
      if (left === right) return 0;
      if (left === "global") return -1;
      if (right === "global") return 1;
      return left.localeCompare(right);
    });
  }

  async #compactScopeInner(
    scope: MemoryScope,
  ): Promise<{ leavesCompacted: number; parentsCreated: number }> {
    const model = await this.#resolveModel();
    const leavesCompacted = await this.#compactLeaves(scope, model);
    const parentsCreated = await this.#mergeLevels(scope, model);
    if (leavesCompacted > 0 || parentsCreated > 0) {
      this.#events.emit("memory.updated", { scope, leavesCompacted, parentsCreated });
    }
    return { leavesCompacted, parentsCreated };
  }

  async #resolveModel(): Promise<RoleModelSelection | null> {
    try {
      return await this.#models.resolve("compactor");
    } catch {
      return null;
    }
  }

  async #compactLeaves(scope: MemoryScope, model: RoleModelSelection | null): Promise<number> {
    const rows = this.#store.db
      .prepare(
        `SELECT ml.* FROM memory_leaves ml
         LEFT JOIN memory_nodes mn ON mn.leaf_id = ml.id
         WHERE ml.scope = ? AND mn.id IS NULL
         ORDER BY ml.id ASC`,
      )
      .all(scope);
    let compacted = 0;
    for (const row of rows) {
      const leaf = toLeaf(row);
      const summary = await this.#summarizeLeaf(leaf, model);
      this.#store.db
        .prepare(
          `INSERT INTO memory_nodes
             (scope, level, left_id, right_id, leaf_id, parent_id, summary, span_start, span_end, created_at)
           VALUES (?, 0, NULL, NULL, ?, NULL, ?, ?, ?, ?)`,
        )
        .run(scope, leaf.id, summary, leaf.created_at, leaf.created_at, new Date().toISOString());
      compacted += 1;
    }
    return compacted;
  }

  async #summarizeLeaf(leaf: MemoryLeaf, model: RoleModelSelection | null): Promise<string> {
    const fallback = fallbackLeafSummary(leaf);
    try {
      const raw = await this.#bridge.completeFast({
        system: LEAF_SUMMARY_PROMPT,
        prompt: `[${leaf.author}] ${leaf.content}`,
        model,
        maxTokens: 80,
      });
      const cleaned = oneLineSummary(raw, MAX_LEAF_SUMMARY_CHARS);
      return cleaned.length > 0 ? cleaned : fallback;
    } catch {
      return fallback;
    }
  }

  async #mergeLevels(scope: MemoryScope, model: RoleModelSelection | null): Promise<number> {
    let created = 0;
    for (;;) {
      const level = this.#lowestPairableLevel(scope);
      if (level === null) break;
      const rows = this.#store.db
        .prepare(
          `SELECT * FROM memory_nodes
           WHERE scope = ? AND level = ? AND parent_id IS NULL
           ORDER BY id ASC`,
        )
        .all(scope, level)
        .map(toNode);
      if (rows.length < 2) break;
      for (let index = 0; index + 1 < rows.length; index += 2) {
        const left = rows[index];
        const right = rows[index + 1];
        if (left === undefined || right === undefined) continue;
        const summary = await this.#mergeNodes(left, right, model);
        const createdAt = new Date().toISOString();
        this.#store.transaction(() => {
          const inserted = this.#store.db
            .prepare(
              `INSERT INTO memory_nodes
                 (scope, level, left_id, right_id, leaf_id, parent_id, summary, span_start, span_end, created_at)
               VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?)`,
            )
            .run(
              scope,
              level + 1,
              left.id,
              right.id,
              summary,
              left.span_start,
              right.span_end,
              createdAt,
            );
          const parentId = Number(inserted.lastInsertRowid);
          this.#store.db
            .prepare(`UPDATE memory_nodes SET parent_id = ? WHERE id IN (?, ?)`)
            .run(parentId, left.id, right.id);
        });
        created += 1;
      }
    }
    return created;
  }

  async #mergeNodes(
    left: MemoryNode,
    right: MemoryNode,
    model: RoleModelSelection | null,
  ): Promise<string> {
    const fallback = fallbackMergeSummary(left, right);
    try {
      const raw = await this.#bridge.completeFast({
        system: MERGE_SUMMARY_PROMPT,
        prompt: `LEFT: ${collapseWhitespace(left.summary)}\nRIGHT: ${collapseWhitespace(right.summary)}`,
        model,
        maxTokens: 120,
      });
      const cleaned = oneLineSummary(raw, MAX_MERGE_SUMMARY_CHARS);
      return cleaned.length > 0 ? cleaned : fallback;
    } catch {
      return fallback;
    }
  }

  #lowestPairableLevel(scope: MemoryScope): number | null {
    const row = this.#store.db
      .prepare(
        `SELECT level FROM memory_nodes
         WHERE scope = ? AND parent_id IS NULL
         GROUP BY level
         HAVING COUNT(*) >= 2
         ORDER BY level ASC
         LIMIT 1`,
      )
      .get(scope);
    return row === undefined ? null : rowNullableNumber(row, "level");
  }

  #nodesInScope(scope: MemoryScope): MemoryNode[] {
    return this.#store.db
      .prepare(
        `SELECT * FROM memory_nodes
         WHERE scope = ?
         ORDER BY span_start ASC, span_end ASC, id ASC`,
      )
      .all(scope)
      .map(toNode);
  }

  #uncompactedLeaves(scope: MemoryScope): MemoryLeaf[] {
    return this.#store.db
      .prepare(
        `SELECT ml.* FROM memory_leaves ml
         LEFT JOIN memory_nodes mn ON mn.leaf_id = ml.id
         WHERE ml.scope = ? AND mn.id IS NULL
         ORDER BY ml.id ASC`,
      )
      .all(scope)
      .map(toLeaf);
  }

  #renderEntryFor(
    node: MemoryNode,
    byId: ReadonlyMap<number, MemoryNode>,
    seen: Set<number>,
  ): RenderEntry {
    const text = nodeLine(node);
    if (node.leaf_id !== null || node.left_id === null || node.right_id === null) return { text };
    if (seen.has(node.id)) return { text };
    seen.add(node.id);
    const left = byId.get(node.left_id);
    const right = byId.get(node.right_id);
    if (left === undefined || right === undefined) return { text };
    return {
      text,
      left: this.#renderEntryFor(left, byId, seen),
      right: this.#renderEntryFor(right, byId, seen),
    };
  }

  #renderEntries(initial: readonly RenderEntry[], budget: number): string {
    const entries = [...initial];
    let totalBytes = 0;
    for (const entry of entries) totalBytes += byteLength(entry.text);
    totalBytes += Math.max(0, entries.length - 1);
    if (totalBytes > budget) {
      return clampToBytes(entries.map((entry) => entry.text).join("\n"), budget);
    }
    for (;;) {
      let index = -1;
      for (let cursor = entries.length - 1; cursor >= 0; cursor -= 1) {
        const candidate = entries[cursor];
        if (
          candidate !== undefined &&
          candidate.left !== undefined &&
          candidate.right !== undefined
        ) {
          index = cursor;
          break;
        }
      }
      if (index === -1) break;
      const entry = entries[index];
      if (entry === undefined || entry.left === undefined || entry.right === undefined) break;
      const delta =
        byteLength(entry.left.text) + byteLength(entry.right.text) + 1 - byteLength(entry.text);
      if (totalBytes + delta > budget) break;
      entries.splice(index, 1, entry.left, entry.right);
      totalBytes += delta;
    }
    return entries.map((entry) => entry.text).join("\n");
  }

  #topRootLine(scope: MemoryScope): string | null {
    const root = this.#store.db
      .prepare(
        `SELECT * FROM memory_nodes
         WHERE scope = ? AND parent_id IS NULL
         ORDER BY level DESC, id DESC
         LIMIT 1`,
      )
      .get(scope);
    if (root !== undefined) return nodeLine(toNode(root));
    const leaf = this.#store.db
      .prepare(`SELECT * FROM memory_leaves WHERE scope = ? ORDER BY id DESC LIMIT 1`)
      .get(scope);
    return leaf === undefined ? null : leafLine(toLeaf(leaf));
  }

  #topRootLines(scope: MemoryScope, limit: number): string[] {
    const rows = this.#store.db
      .prepare(
        `SELECT * FROM memory_nodes
         WHERE scope = ? AND parent_id IS NULL
         ORDER BY level DESC, id DESC
         LIMIT ?`,
      )
      .all(scope, limit)
      .map(toNode);
    if (rows.length > 0) return rows.map(nodeLine);
    const leaf = this.#store.db
      .prepare(`SELECT * FROM memory_leaves WHERE scope = ? ORDER BY id DESC LIMIT 1`)
      .get(scope);
    return leaf === undefined ? [] : [leafLine(toLeaf(leaf))];
  }

  #buildZoom(node: MemoryNode, depth: number, seen: Set<number>): MemoryZoomResult {
    const leaf = node.leaf_id !== null ? this.#leafById(node.leaf_id) : null;
    const children: MemoryZoomResult[] = [];
    if (node.leaf_id === null && depth > 0 && !seen.has(node.id)) {
      seen.add(node.id);
      for (const childId of [node.left_id, node.right_id]) {
        if (childId === null || seen.has(childId)) continue;
        const row = this.#store.db.prepare(`SELECT * FROM memory_nodes WHERE id = ?`).get(childId);
        if (row === undefined) continue;
        children.push(this.#buildZoom(toNode(row), depth - 1, seen));
      }
    }
    return { node, leaf, children };
  }

  #leafById(id: number): MemoryLeaf | null {
    const row = this.#store.db.prepare(`SELECT * FROM memory_leaves WHERE id = ?`).get(id);
    return row === undefined ? null : toLeaf(row);
  }

  #toTreeNode(
    node: MemoryNode,
    byId: ReadonlyMap<number, MemoryNode>,
    leafCache: Map<number, MemoryLeaf | null>,
    seen: Set<number>,
  ): MemoryTreeNode {
    const treeNode: MemoryTreeNode = { ...node };
    if (node.leaf_id !== null) {
      const cached = leafCache.get(node.leaf_id);
      const leaf = cached !== undefined ? cached : this.#leafById(node.leaf_id);
      leafCache.set(node.leaf_id, leaf);
      if (leaf !== null) treeNode.leaf = leaf;
      return treeNode;
    }
    const children: MemoryTreeNode[] = [];
    treeNode.children = children;
    if (seen.has(node.id)) return treeNode;
    seen.add(node.id);
    if (node.left_id !== null) {
      const left = byId.get(node.left_id);
      if (left !== undefined) children.push(this.#toTreeNode(left, byId, leafCache, seen));
    }
    if (node.right_id !== null) {
      const right = byId.get(node.right_id);
      if (right !== undefined) children.push(this.#toTreeNode(right, byId, leafCache, seen));
    }
    return treeNode;
  }

  #countLeaves(scope: MemoryScope): number {
    return this.#count(`SELECT COUNT(*) AS n FROM memory_leaves WHERE scope = ?`, scope);
  }

  #countNodes(scope: MemoryScope): number {
    return this.#count(`SELECT COUNT(*) AS n FROM memory_nodes WHERE scope = ?`, scope);
  }

  #countUncompactedLeaves(scope: MemoryScope): number {
    return this.#count(
      `SELECT COUNT(*) AS n FROM memory_leaves ml
       LEFT JOIN memory_nodes mn ON mn.leaf_id = ml.id
       WHERE ml.scope = ? AND mn.id IS NULL`,
      scope,
    );
  }

  #count(sql: string, scope: MemoryScope): number {
    const row = this.#store.db.prepare(sql).get(scope);
    return row === undefined ? 0 : rowNumber(row, "n");
  }
}
