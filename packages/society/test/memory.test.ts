import { describe, expect, it } from "vite-plus/test";

import type { BridgeCompleteFastInput } from "../src/bridge.ts";
import { FakeT3Bridge } from "../src/bridge.ts";
import { SocietyError } from "../src/core/errors.ts";
import type { SocietyBusEvent } from "../src/core/events.ts";
import { SocietyEventBus } from "../src/core/events.ts";
import type { CompactorModelResolver } from "../src/core/memory.ts";
import { MemoryEngine } from "../src/core/memory.ts";
import type { SocietyStore } from "../src/core/store.ts";
import { openMemoryStore } from "../src/core/store.ts";
import type {
  MemoryLeaf,
  MemoryNode,
  MemoryScope,
  MemoryZoomResult,
} from "../src/protocol/memory.ts";
import type { RoleModelSelection } from "../src/protocol/models.ts";

const TEST_MODEL: RoleModelSelection = { providerInstanceId: "test", model: "fast" };

const encoder = new TextEncoder();
const bytesOf = (text: string): number => encoder.encode(text).length;

const at = <T>(items: readonly T[], index: number): T => {
  const item = items[index];
  if (item === undefined) throw new Error(`Missing item at index ${index}`);
  return item;
};

const byId = (nodes: readonly MemoryNode[], id: number): MemoryNode => {
  const node = nodes.find((candidate) => candidate.id === id);
  if (node === undefined) throw new Error(`Missing memory node ${id}`);
  return node;
};

const nullableNumber = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value);

function readNodes(store: SocietyStore, scope: MemoryScope): MemoryNode[] {
  return store.db
    .prepare("SELECT * FROM memory_nodes WHERE scope = ? ORDER BY id ASC")
    .all(scope)
    .map((row) => ({
      id: Number(row.id),
      scope: String(row.scope) as MemoryScope,
      level: Number(row.level),
      left_id: nullableNumber(row.left_id),
      right_id: nullableNumber(row.right_id),
      leaf_id: nullableNumber(row.leaf_id),
      parent_id: nullableNumber(row.parent_id),
      summary: String(row.summary),
      span_start: String(row.span_start),
      span_end: String(row.span_end),
      created_at: String(row.created_at),
    }));
}

function collectZoomLeaves(result: MemoryZoomResult): MemoryLeaf[] {
  const collected: MemoryLeaf[] = [];
  const visit = (node: MemoryZoomResult): void => {
    if (node.leaf !== null) collected.push(node.leaf);
    for (const child of node.children) visit(child);
  };
  visit(result);
  return collected;
}

interface HarnessOptions {
  completeFast?: (input: BridgeCompleteFastInput) => string | Promise<string>;
  models?: CompactorModelResolver;
}

interface Harness {
  store: SocietyStore;
  bridge: FakeT3Bridge;
  events: SocietyEventBus;
  engine: MemoryEngine;
  emitted: SocietyBusEvent[];
  calls: BridgeCompleteFastInput[];
}

async function withEngine<T>(
  fn: (harness: Harness) => Promise<T> | T,
  options: HarnessOptions = {},
): Promise<T> {
  const store = openMemoryStore();
  const bridge = new FakeT3Bridge();
  const events = new SocietyEventBus();
  const emitted: SocietyBusEvent[] = [];
  events.subscribe((event) => emitted.push(event));
  const calls: BridgeCompleteFastInput[] = [];
  const handler = options.completeFast ?? (() => "");
  bridge.setCompleteFastHandler((input) => {
    calls.push(input);
    return handler(input);
  });
  const models: CompactorModelResolver = options.models ?? {
    resolve: () => Promise.resolve(TEST_MODEL),
  };
  const engine = new MemoryEngine(store, bridge, events, models);
  try {
    return await fn({ store, bridge, events, engine, emitted, calls });
  } finally {
    store.close();
  }
}

interface AppendLeavesOptions {
  scope?: MemoryScope;
  author?: string;
  startDay?: number;
  content?: (index: number) => string;
}

function appendLeaves(
  engine: MemoryEngine,
  count: number,
  options: AppendLeavesOptions = {},
): MemoryLeaf[] {
  const scope = options.scope ?? "global";
  const author = options.author ?? "master";
  const startDay = options.startDay ?? 1;
  const content = options.content ?? ((index: number) => `leaf ${index + 1} content`);
  const leaves: MemoryLeaf[] = [];
  for (let index = 0; index < count; index += 1) {
    const day = String(startDay + index).padStart(2, "0");
    leaves.push(
      engine.appendLeaf({
        scope,
        sourceType: "note",
        author,
        content: content(index),
        createdAt: `2026-01-${day}T00:00:00.000Z`,
      }),
    );
  }
  return leaves;
}

async function buildPerfectTree(
  count: number,
): Promise<{ nodes: MemoryNode[]; leaves: MemoryLeaf[] }> {
  return withEngine(async ({ engine, store }) => {
    const leaves = appendLeaves(engine, count);
    await engine.awaitIdle();
    return { nodes: readNodes(store, "global"), leaves };
  });
}

const isCompactionEvent = (event: SocietyBusEvent): boolean => {
  if (event.type !== "memory.updated") return false;
  const payload = event.payload;
  return typeof payload === "object" && payload !== null && "leavesCompacted" in payload;
};

describe("MemoryEngine", () => {
  it("compacts 1, 2, 4 and 8 leaves into exact binary trees", async () => {
    const one = await buildPerfectTree(1);
    expect(one.nodes.map((node) => node.level)).toEqual([0]);
    expect(at(one.nodes, 0)).toMatchObject({
      id: 1,
      left_id: null,
      right_id: null,
      leaf_id: 1,
      parent_id: null,
    });
    expect(at(one.nodes, 0).span_start).toBe(at(one.leaves, 0).created_at);
    expect(at(one.nodes, 0).span_end).toBe(at(one.leaves, 0).created_at);
    expect(at(one.nodes, 0).summary).toBe("[master] leaf 1 content");

    const two = await buildPerfectTree(2);
    expect(two.nodes.map((node) => node.level)).toEqual([0, 0, 1]);
    expect(byId(two.nodes, 1)).toMatchObject({
      level: 0,
      leaf_id: 1,
      left_id: null,
      right_id: null,
      parent_id: 3,
    });
    expect(byId(two.nodes, 2)).toMatchObject({
      level: 0,
      leaf_id: 2,
      left_id: null,
      right_id: null,
      parent_id: 3,
    });
    expect(byId(two.nodes, 3)).toMatchObject({
      level: 1,
      leaf_id: null,
      left_id: 1,
      right_id: 2,
      parent_id: null,
    });
    expect(byId(two.nodes, 3).span_start).toBe(at(two.leaves, 0).created_at);
    expect(byId(two.nodes, 3).span_end).toBe(at(two.leaves, 1).created_at);
    expect(byId(two.nodes, 3).summary).toBe("[master] leaf 1 content | [master] leaf 2 content");

    const four = await buildPerfectTree(4);
    expect(four.nodes.map((node) => node.level)).toEqual([0, 0, 0, 0, 1, 1, 2]);
    for (let index = 0; index < 4; index += 1) {
      const node = byId(four.nodes, index + 1);
      expect(node).toMatchObject({
        level: 0,
        leaf_id: at(four.leaves, index).id,
        left_id: null,
        right_id: null,
      });
      expect(node.span_start).toBe(at(four.leaves, index).created_at);
      expect(node.span_end).toBe(at(four.leaves, index).created_at);
    }
    expect(byId(four.nodes, 1).parent_id).toBe(5);
    expect(byId(four.nodes, 2).parent_id).toBe(5);
    expect(byId(four.nodes, 3).parent_id).toBe(6);
    expect(byId(four.nodes, 4).parent_id).toBe(6);
    expect(byId(four.nodes, 5)).toMatchObject({
      level: 1,
      leaf_id: null,
      left_id: 1,
      right_id: 2,
      parent_id: 7,
    });
    expect(byId(four.nodes, 6)).toMatchObject({
      level: 1,
      leaf_id: null,
      left_id: 3,
      right_id: 4,
      parent_id: 7,
    });
    expect(byId(four.nodes, 7)).toMatchObject({
      level: 2,
      leaf_id: null,
      left_id: 5,
      right_id: 6,
      parent_id: null,
    });
    expect(byId(four.nodes, 5).span_start).toBe(at(four.leaves, 0).created_at);
    expect(byId(four.nodes, 5).span_end).toBe(at(four.leaves, 1).created_at);
    expect(byId(four.nodes, 6).span_start).toBe(at(four.leaves, 2).created_at);
    expect(byId(four.nodes, 6).span_end).toBe(at(four.leaves, 3).created_at);
    expect(byId(four.nodes, 7).span_start).toBe(at(four.leaves, 0).created_at);
    expect(byId(four.nodes, 7).span_end).toBe(at(four.leaves, 3).created_at);

    const eight = await buildPerfectTree(8);
    expect(eight.nodes.map((node) => node.level)).toEqual([
      0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 3,
    ]);
    for (let index = 0; index < 8; index += 1) {
      const node = byId(eight.nodes, index + 1);
      expect(node.level).toBe(0);
      expect(node.leaf_id).toBe(at(eight.leaves, index).id);
      expect(node.span_start).toBe(at(eight.leaves, index).created_at);
      expect(node.span_end).toBe(at(eight.leaves, index).created_at);
    }
    expect(byId(eight.nodes, 9)).toMatchObject({
      level: 1,
      left_id: 1,
      right_id: 2,
      parent_id: 13,
    });
    expect(byId(eight.nodes, 10)).toMatchObject({
      level: 1,
      left_id: 3,
      right_id: 4,
      parent_id: 13,
    });
    expect(byId(eight.nodes, 11)).toMatchObject({
      level: 1,
      left_id: 5,
      right_id: 6,
      parent_id: 14,
    });
    expect(byId(eight.nodes, 12)).toMatchObject({
      level: 1,
      left_id: 7,
      right_id: 8,
      parent_id: 14,
    });
    expect(byId(eight.nodes, 13)).toMatchObject({
      level: 2,
      left_id: 9,
      right_id: 10,
      parent_id: 15,
    });
    expect(byId(eight.nodes, 14)).toMatchObject({
      level: 2,
      left_id: 11,
      right_id: 12,
      parent_id: 15,
    });
    expect(byId(eight.nodes, 15)).toMatchObject({
      level: 3,
      left_id: 13,
      right_id: 14,
      parent_id: null,
    });
    expect(byId(eight.nodes, 13).span_start).toBe(at(eight.leaves, 0).created_at);
    expect(byId(eight.nodes, 13).span_end).toBe(at(eight.leaves, 3).created_at);
    expect(byId(eight.nodes, 14).span_start).toBe(at(eight.leaves, 4).created_at);
    expect(byId(eight.nodes, 14).span_end).toBe(at(eight.leaves, 7).created_at);
    expect(byId(eight.nodes, 15).span_start).toBe(at(eight.leaves, 0).created_at);
    expect(byId(eight.nodes, 15).span_end).toBe(at(eight.leaves, 7).created_at);
  });

  it("leaves an odd trailing leaf unparented at level 0", async () => {
    await withEngine(async ({ engine, store }) => {
      const leaves = appendLeaves(engine, 5);
      await engine.awaitIdle();
      const nodes = readNodes(store, "global");
      expect(nodes.map((node) => node.level)).toEqual([0, 0, 0, 0, 0, 1, 1, 2]);
      expect(byId(nodes, 5)).toMatchObject({
        level: 0,
        leaf_id: 5,
        left_id: null,
        right_id: null,
        parent_id: null,
      });
      expect(byId(nodes, 5).span_start).toBe(at(leaves, 4).created_at);
      expect(byId(nodes, 6)).toMatchObject({ level: 1, left_id: 1, right_id: 2, parent_id: 8 });
      expect(byId(nodes, 7)).toMatchObject({ level: 1, left_id: 3, right_id: 4, parent_id: 8 });
      expect(byId(nodes, 8)).toMatchObject({
        level: 2,
        left_id: 6,
        right_id: 7,
        parent_id: null,
      });
      expect(byId(nodes, 8).span_start).toBe(at(leaves, 0).created_at);
      expect(byId(nodes, 8).span_end).toBe(at(leaves, 3).created_at);

      appendLeaves(engine, 1, { startDay: 6 });
      await engine.awaitIdle();
      const after = readNodes(store, "global");
      expect(byId(after, 9)).toMatchObject({
        level: 0,
        leaf_id: 6,
        left_id: null,
        right_id: null,
        parent_id: 10,
      });
      expect(byId(after, 10)).toMatchObject({
        level: 1,
        left_id: 5,
        right_id: 9,
        parent_id: null,
      });
      expect(byId(after, 10).span_start).toBe(at(leaves, 4).created_at);
      expect(byId(after, 10).span_end).toBe("2026-01-06T00:00:00.000Z");
      expect(byId(after, 8).parent_id).toBeNull();
    });
  });

  it("renders within maxBytes and expands recent right nodes first", async () => {
    await withEngine(async ({ engine }) => {
      const content = (index: number) => `leaf ${index + 1} ${"x".repeat(70)}`;
      appendLeaves(engine, 8, { content });
      await engine.awaitIdle();

      const roomy = engine.renderMemoryView("global", 3000);
      const roomyLines = roomy.split("\n");
      expect(roomyLines).toHaveLength(8);
      expect(roomyLines.map((line) => line.slice(0, 4))).toEqual([
        "[m:1",
        "[m:2",
        "[m:3",
        "[m:4",
        "[m:5",
        "[m:6",
        "[m:7",
        "[m:8",
      ]);

      const balanced = engine.renderMemoryView("global", 700);
      expect(bytesOf(balanced)).toBeLessThanOrEqual(700);
      const balancedLines = balanced.split("\n");
      expect(balancedLines).toHaveLength(5);
      expect(at(balancedLines, 0)).toContain("[m:13 | Jan 1\u20134]");
      expect(balancedLines.slice(1).map((line) => line.slice(0, 5))).toEqual([
        "[m:5 ",
        "[m:6 ",
        "[m:7 ",
        "[m:8 ",
      ]);

      const tight = engine.renderMemoryView("global", 400);
      expect(bytesOf(tight)).toBeLessThanOrEqual(400);
      expect(tight.split("\n")).toHaveLength(1);
      expect(tight).toContain("[m:15 | Jan 1\u20138]");

      const clamped = engine.renderMemoryView("global", 100);
      expect(bytesOf(clamped)).toBeLessThanOrEqual(100);
      expect(clamped.length).toBeGreaterThan(0);
    });
  });

  it("keeps older left root lines byte-identical while recent right nodes expand", async () => {
    await withEngine(async ({ engine }) => {
      const content = (index: number) => `leaf ${index + 1} ${"x".repeat(70)}`;
      appendLeaves(engine, 8, { content });
      await engine.awaitIdle();
      appendLeaves(engine, 4, {
        startDay: 9,
        content: (index) => `leaf ${index + 9} ${"x".repeat(70)}`,
      });
      await engine.awaitIdle();

      const view12 = engine.renderMemoryView("global", 700);
      expect(bytesOf(view12)).toBeLessThanOrEqual(700);
      const lines12 = view12.split("\n");
      const oldRootLine = at(lines12, 0);
      expect(oldRootLine).toContain("[m:15 | Jan 1\u20138]");
      expect(lines12).toHaveLength(5);
      expect(lines12.slice(1).map((line) => line.slice(0, 6))).toEqual([
        "[m:16 ",
        "[m:17 ",
        "[m:18 ",
        "[m:19 ",
      ]);

      appendLeaves(engine, 1, {
        startDay: 13,
        content: (index) => `leaf ${index + 13} ${"x".repeat(70)}`,
      });
      await engine.awaitIdle();
      const view13 = engine.renderMemoryView("global", 700);
      expect(bytesOf(view13)).toBeLessThanOrEqual(700);
      expect(view13.startsWith(`${oldRootLine}\n`)).toBe(true);
      expect(view13.split("\n")).toHaveLength(3);

      appendLeaves(engine, 1, {
        startDay: 14,
        content: (index) => `leaf ${index + 14} ${"x".repeat(70)}`,
      });
      await engine.awaitIdle();
      const view14 = engine.renderMemoryView("global", 700);
      expect(bytesOf(view14)).toBeLessThanOrEqual(700);
      expect(view14.startsWith(`${oldRootLine}\n`)).toBe(true);
      const lines14 = view14.split("\n");
      expect(lines14).toHaveLength(4);
      expect(at(lines14, 0)).toBe(oldRootLine);
      expect(at(lines14, 2)).toContain("[m:23 | Jan 13]");
      expect(at(lines14, 3)).toContain("[m:24 | Jan 14]");
    });
  });

  it("renders master and project views with root pointers", async () => {
    await withEngine(async ({ engine, store }) => {
      appendLeaves(engine, 4, {
        content: (index) => `global note ${index + 1} ${"g".repeat(40)}`,
      });
      appendLeaves(engine, 2, {
        scope: "project:p1",
        content: (index) => `p1 note ${index + 1} ${"z".repeat(40)}`,
      });
      appendLeaves(engine, 1, {
        scope: "project:p2",
        content: () => "p2 single note",
      });
      await engine.awaitIdle();

      const rootOf = (scope: MemoryScope): MemoryNode => {
        const root = readNodes(store, scope).find((node) => node.parent_id === null);
        if (root === undefined) throw new Error(`Missing root in ${scope}`);
        return root;
      };
      const globalRoot = rootOf("global");
      const p1Root = rootOf("project:p1");
      const p2Root = rootOf("project:p2");

      const master = engine.renderForMaster([
        { t3_project_id: "p1", slug: "base-layer-t3", name: "Base Layer T3" },
        { t3_project_id: "p2", slug: "other", name: "other" },
        { t3_project_id: "p3", slug: "empty-project", name: "Empty Project" },
      ]);
      expect(master).toContain("GLOBAL MEMORY");
      expect(master).toContain("PROJECTS MEMORY ROOTS");
      expect(master).toContain("GLOBAL MEMORY\n");
      expect(master).toContain("[master] global note 1");
      expect(master).toContain("- base-layer-t3 (Base Layer T3): [m:");
      expect(master).toContain(`[m:${p1Root.id} | `);
      expect(master).toContain("- other: [m:");
      expect(master).toContain(`[m:${p2Root.id} | `);
      expect(master).not.toContain("empty-project");
      expect(master).not.toContain("Empty Project");

      const emptyMaster = engine.renderForMaster([]);
      expect(emptyMaster).toContain("PROJECTS MEMORY ROOTS");
      expect(emptyMaster).toContain("(none)");

      const smallMaster = engine.renderForMaster(
        [{ t3_project_id: "p1", slug: "base-layer-t3", name: "Base Layer T3" }],
        300,
      );
      expect(bytesOf(smallMaster)).toBeLessThanOrEqual(300);

      const projectView = engine.renderForProject("p1");
      expect(projectView).toContain("PROJECT MEMORY (p1)");
      expect(projectView).toContain("GLOBAL MEMORY ROOT");
      expect(projectView).toContain(`[m:${globalRoot.id} | Jan 1\u20134]`);
      expect(projectView).toContain("p1 note 1");

      const emptyProject = engine.renderForProject("p3");
      expect(emptyProject).toContain("(no memory yet)");
      expect(emptyProject).toContain("GLOBAL MEMORY ROOT");
      expect(emptyProject).toContain(`[m:${globalRoot.id} | Jan 1\u20134]`);

      const smallProject = engine.renderForProject("p1", 300);
      expect(bytesOf(smallProject)).toBeLessThanOrEqual(300);
    });
  });

  it("zooms into a two-leaf root at depth 1 and recovers verbatim leaves", async () => {
    await withEngine(async ({ engine }) => {
      const leaves = appendLeaves(engine, 2, {
        content: (index) => `verbatim ${index + 1}: exact "quoted" text`,
      });
      await engine.awaitIdle();
      const zoomed = engine.zoom(3, 1);
      expect(zoomed.node.id).toBe(3);
      expect(zoomed.leaf).toBeNull();
      expect(zoomed.children).toHaveLength(2);
      expect(zoomed.children.map((child) => child.leaf?.content)).toEqual([
        at(leaves, 0).content,
        at(leaves, 1).content,
      ]);
    });
  });

  it("zooms an eight-leaf root to lossless verbatim leaves", async () => {
    await withEngine(async ({ engine, store }) => {
      const leaves = appendLeaves(engine, 8, {
        content: (index) => `verbatim note ${index + 1}: exact "text" with details`,
      });
      await engine.awaitIdle();
      expect(readNodes(store, "global")).toHaveLength(15);

      const shallow = engine.zoom(15, 1);
      expect(shallow.node.id).toBe(15);
      expect(shallow.leaf).toBeNull();
      expect(shallow.children).toHaveLength(2);
      expect(shallow.children.map((child) => child.node.level)).toEqual([2, 2]);
      expect(shallow.children.every((child) => child.children.length === 0)).toBe(true);
      expect(collectZoomLeaves(shallow)).toEqual([]);

      const deep = engine.zoom(15, 3);
      expect(collectZoomLeaves(deep).map((leaf) => leaf.content)).toEqual(
        leaves.map((leaf) => leaf.content),
      );

      const clamped = engine.zoom(15, 99);
      expect(collectZoomLeaves(clamped).map((leaf) => leaf.content)).toEqual(
        leaves.map((leaf) => leaf.content),
      );

      const leafNodeZoom = engine.zoom(1, 1);
      expect(leafNodeZoom.leaf?.content).toBe(at(leaves, 0).content);
      expect(leafNodeZoom.children).toEqual([]);

      const zeroDepth = engine.zoom(15, 0);
      expect(zeroDepth.children).toEqual([]);
      expect(zeroDepth.leaf).toBeNull();

      expect(() => engine.zoom(9999)).toThrow(SocietyError);
      try {
        engine.zoom(9999);
      } catch (error) {
        expect(error).toBeInstanceOf(SocietyError);
        expect((error as SocietyError).code).toBe("not_found");
      }
    });
  });

  it("searches leaves through FTS5 without syntax errors", async () => {
    await withEngine(async ({ engine }) => {
      const shaLeaf = engine.appendLeaf({
        scope: "global",
        sourceType: "note",
        author: "master",
        content: "Fixed regression in base-layer-t3 at commit 53072ba5caa (foo/bar:42)",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      const quoteLeaf = engine.appendLeaf({
        scope: "global",
        sourceType: "note",
        author: "master",
        content: 'Parser rejects "unterminated quote" in strings',
        createdAt: "2026-01-02T00:00:00.000Z",
      });
      const projectLeaf = engine.appendLeaf({
        scope: "project:p1",
        sourceType: "note",
        author: "project",
        content: "Project note references base-layer-t3 and 53072ba5caa",
        createdAt: "2026-01-03T00:00:00.000Z",
      });
      engine.appendLeaf({
        scope: "global",
        sourceType: "note",
        author: "master",
        content: "Another note about base layer",
        createdAt: "2026-01-04T00:00:00.000Z",
      });
      await engine.awaitIdle();

      const sortedIds = (hits: readonly { leaf: MemoryLeaf }[]): number[] =>
        hits.map((hit) => hit.leaf.id).sort((left, right) => left - right);
      const both = [shaLeaf.id, projectLeaf.id].sort((left, right) => left - right);

      const shaHits = engine.search("53072ba5caa");
      expect(sortedIds(shaHits)).toEqual(both);
      expect(shaHits.every((hit) => hit.node_id !== null)).toBe(true);
      expect(shaHits.every((hit) => Number.isFinite(hit.score))).toBe(true);
      expect(shaHits.some((hit) => hit.snippet.includes("[53072ba5caa]"))).toBe(true);

      expect(sortedIds(engine.search("base-layer-t3"))).toEqual(both);
      expect(engine.search("foo/bar:42").map((hit) => hit.leaf.id)).toEqual([shaLeaf.id]);
      expect(engine.search('"unterminated quote"').map((hit) => hit.leaf.id)).toEqual([
        quoteLeaf.id,
      ]);

      expect(engine.search("base-layer-t3", "project:p1").map((hit) => hit.leaf.id)).toEqual([
        projectLeaf.id,
      ]);
      expect(engine.search("base-layer-t3", "global").map((hit) => hit.leaf.id)).toEqual([
        shaLeaf.id,
      ]);

      expect(engine.search("   ")).toEqual([]);
      expect(engine.search('*** "')).toEqual([]);
      expect(engine.search("no-such-token-anywhere")).toEqual([]);
      expect(() => engine.search('NOT OR * (foo) : "')).not.toThrow();
      expect(engine.search("base-layer-t3", undefined, 1)).toHaveLength(1);
      expect(engine.search("53072ba5caa", "global", 100)).toHaveLength(1);
    });
  });

  it("keeps leaves and creates fallback summaries when completeFast rejects", async () => {
    await withEngine(
      async ({ engine, store }) => {
        const leaves = appendLeaves(engine, 4, {
          content: (index) => `  note   ${index + 1}  `,
        });
        await engine.awaitIdle();
        const nodes = readNodes(store, "global");
        expect(nodes).toHaveLength(7);
        expect(byId(nodes, 1).summary).toBe("[master] note 1");
        expect(byId(nodes, 2).summary).toBe("[master] note 2");
        expect(byId(nodes, 5).summary).toBe("[master] note 1 | [master] note 2");
        expect(byId(nodes, 6).summary).toBe("[master] note 3 | [master] note 4");
        expect(byId(nodes, 7).summary).toBe(
          "[master] note 1 | [master] note 2 | [master] note 3 | [master] note 4",
        );
        expect(collectZoomLeaves(engine.zoom(7, 4)).map((leaf) => leaf.content)).toEqual(
          leaves.map((leaf) => leaf.content),
        );
        expect(engine.renderMemoryView("global")).toContain("note 1");
      },
      {
        completeFast: async () => {
          throw new Error("model unavailable");
        },
      },
    );

    await withEngine(
      async ({ engine, store }) => {
        appendLeaves(engine, 2, { content: (index) => `blank ${index + 1}` });
        await engine.awaitIdle();
        const nodes = readNodes(store, "global");
        expect(nodes).toHaveLength(3);
        expect(byId(nodes, 1).summary).toBe("[master] blank 1");
        expect(byId(nodes, 3).summary).toBe("[master] blank 1 | [master] blank 2");
      },
      { completeFast: () => "   \n\t  " },
    );
  });

  it("compacts with a null model when the resolver rejects", async () => {
    const seenModels: Array<RoleModelSelection | null | undefined> = [];
    await withEngine(
      async ({ engine, store }) => {
        appendLeaves(engine, 2);
        await engine.awaitIdle();
        expect(readNodes(store, "global")).toHaveLength(3);
        expect(seenModels).toHaveLength(3);
        expect(seenModels.every((model) => model === null)).toBe(true);
      },
      {
        completeFast: (input) => {
          seenModels.push(input.model);
          return "summary";
        },
        models: {
          resolve: async () => {
            throw new Error("no compactor model");
          },
        },
      },
    );
  });

  it("coalesces background compaction and serializes concurrent passes", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await withEngine(
      async ({ engine, store, calls }) => {
        const leaves = appendLeaves(engine, 4);
        const idle = engine.awaitIdle();
        const direct = Promise.all([engine.compactScope("global"), engine.compactScope("global")]);
        release();
        await idle;
        const results = await direct;
        expect(results).toEqual([
          { leavesCompacted: 0, parentsCreated: 0 },
          { leavesCompacted: 0, parentsCreated: 0 },
        ]);
        const nodes = readNodes(store, "global");
        expect(nodes).toHaveLength(7);
        const childRefs = new Map<number, number>();
        for (const node of nodes) {
          for (const childId of [node.left_id, node.right_id]) {
            if (childId === null) continue;
            childRefs.set(childId, (childRefs.get(childId) ?? 0) + 1);
          }
        }
        expect(childRefs.size).toBe(6);
        expect([...childRefs.values()].every((count) => count === 1)).toBe(true);
        expect(calls).toHaveLength(7);
        expect(collectZoomLeaves(engine.zoom(7, 4)).map((leaf) => leaf.content)).toEqual(
          leaves.map((leaf) => leaf.content),
        );
      },
      {
        completeFast: async () => {
          await gate;
          return "summarized";
        },
      },
    );
  });

  it("emits memory.updated on append and compaction and indexes notes immediately", async () => {
    await withEngine(async ({ engine, emitted, store }) => {
      const leaf = engine.appendLeaf({
        scope: "global",
        sourceType: "message",
        sourceRef: "msg_1",
        author: "master",
        content: "remember this decision",
        createdAt: "2026-01-05T00:00:00.000Z",
      });
      const appendEvent = at(emitted, 0);
      expect(appendEvent.type).toBe("memory.updated");
      expect(appendEvent.payload).toEqual({ scope: "global", leafId: leaf.id });

      await engine.awaitIdle();
      const compactionEvent = emitted.find(isCompactionEvent);
      expect(compactionEvent?.payload).toEqual({
        scope: "global",
        leavesCompacted: 1,
        parentsCreated: 0,
      });
      expect(readNodes(store, "global")).toHaveLength(1);

      const noted = await engine.note("a note via memory_note", "specialist", "project:p9");
      expect(noted.source_type).toBe("note");
      expect(noted.author).toBe("specialist");
      expect(noted.scope).toBe("project:p9");
      expect(readNodes(store, "project:p9")).toHaveLength(1);

      expect(engine.listScopes()).toEqual(["global", "project:p9"]);
    });
  });

  it("reports uncompacted leaves and renders them before compaction finishes", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await withEngine(
      async ({ engine }) => {
        const leaf = engine.appendLeaf({
          scope: "global",
          sourceType: "note",
          author: "master",
          content: "fresh uncompacted note",
          createdAt: "2026-02-03T00:00:00.000Z",
        });
        const pendingTree = engine.getTree("global");
        expect(pendingTree.totalLeaves).toBe(1);
        expect(pendingTree.totalNodes).toBe(0);
        expect(pendingTree.uncompactedLeaves).toBe(1);
        expect(pendingTree.roots).toEqual([]);
        expect(pendingTree.rendered).toBe(
          `[leaf:${leaf.id} | Feb 3] (master) fresh uncompacted note`,
        );

        const hits = engine.search("uncompacted");
        expect(hits).toHaveLength(1);
        expect(at(hits, 0).node_id).toBeNull();

        release();
        await engine.awaitIdle();
        const settledTree = engine.getTree("global");
        expect(settledTree.totalNodes).toBe(1);
        expect(settledTree.uncompactedLeaves).toBe(0);
        expect(settledTree.roots).toHaveLength(1);
        expect(settledTree.roots[0]?.leaf?.content).toBe("fresh uncompacted note");
      },
      {
        completeFast: async () => {
          await gate;
          return "summarized";
        },
      },
    );
  });

  it("views a scope with clamped token budgets and counts", async () => {
    await withEngine(async ({ engine }) => {
      appendLeaves(engine, 4);
      await engine.awaitIdle();

      const small = engine.view("global", 10);
      expect(small.scope).toBe("global");
      expect(small.totalLeaves).toBe(4);
      expect(small.totalNodes).toBe(7);
      expect(bytesOf(small.view)).toBeLessThanOrEqual(256);
      expect(small.view.length).toBeGreaterThan(0);

      const large = engine.view("global", 100000);
      expect(bytesOf(large.view)).toBeLessThanOrEqual(32_000);
      expect(large.view.split("\n")).toHaveLength(4);

      const defaults = engine.view();
      expect(defaults.scope).toBe("global");
      expect(defaults.totalLeaves).toBe(4);
      expect(defaults.totalNodes).toBe(7);
    });
  });

  it("builds a tree inspector view with roots, leaves and counts", async () => {
    await withEngine(async ({ engine }) => {
      const leaves = appendLeaves(engine, 5, { scope: "project:p1" });
      await engine.awaitIdle();
      const tree = engine.getTree("project:p1");
      expect(tree.scope).toBe("project:p1");
      expect(tree.totalLeaves).toBe(5);
      expect(tree.totalNodes).toBe(8);
      expect(tree.uncompactedLeaves).toBe(0);
      expect(tree.roots).toHaveLength(2);
      const bigRoot = at(tree.roots, 0);
      const tailRoot = at(tree.roots, 1);
      expect(bigRoot.id).toBe(8);
      expect(bigRoot.level).toBe(2);
      expect(bigRoot.children).toHaveLength(2);
      const leftBranch = at(bigRoot.children ?? [], 0);
      const rightBranch = at(bigRoot.children ?? [], 1);
      expect(leftBranch.id).toBe(6);
      expect(rightBranch.id).toBe(7);
      const firstLeafNode = at(leftBranch.children ?? [], 0);
      expect(firstLeafNode.level).toBe(0);
      expect(firstLeafNode.leaf?.content).toBe(at(leaves, 0).content);
      expect(firstLeafNode.children).toBeUndefined();
      expect(tailRoot.id).toBe(5);
      expect(tailRoot.level).toBe(0);
      expect(tailRoot.leaf?.content).toBe(at(leaves, 4).content);
      expect(tailRoot.children).toBeUndefined();
      expect(tree.rendered).toBe(engine.renderMemoryView("project:p1"));

      expect(engine.getTree("project:missing")).toEqual({
        scope: "project:missing",
        totalLeaves: 0,
        totalNodes: 0,
        uncompactedLeaves: 0,
        roots: [],
        rendered: "",
      });
    });
  });

  it("formats spans concisely across months and years", async () => {
    await withEngine(async ({ engine }) => {
      engine.appendLeaf({
        scope: "global",
        sourceType: "note",
        author: "master",
        content: "a".repeat(150),
        createdAt: "2025-12-30T00:00:00.000Z",
      });
      engine.appendLeaf({
        scope: "global",
        sourceType: "note",
        author: "master",
        content: "b".repeat(150),
        createdAt: "2026-01-02T00:00:00.000Z",
      });
      await engine.awaitIdle();
      const view = engine.renderMemoryView("global", 300);
      expect(view).toContain("[m:3 | Dec 30, 2025\u2013Jan 2, 2026]");
    });
  });

  it("rejects invalid scopes and blank content", async () => {
    await withEngine(async ({ engine }) => {
      expect(() =>
        engine.appendLeaf({
          scope: "bad" as MemoryScope,
          sourceType: "note",
          author: "master",
          content: "x",
        }),
      ).toThrow(SocietyError);
      expect(() =>
        engine.appendLeaf({
          scope: "global",
          sourceType: "note",
          author: "master",
          content: "   \n ",
        }),
      ).toThrow(SocietyError);
      try {
        engine.appendLeaf({ scope: "global", sourceType: "note", author: "master", content: "" });
        throw new Error("expected appendLeaf to throw");
      } catch (error) {
        expect(error).toBeInstanceOf(SocietyError);
        expect((error as SocietyError).code).toBe("invalid_request");
      }
      expect(() => engine.view("nope" as MemoryScope)).toThrow(SocietyError);
      expect(() => engine.getTree("nope" as MemoryScope)).toThrow(SocietyError);
      expect(() => engine.search("x", "nope" as MemoryScope)).toThrow(SocietyError);
      expect(() => engine.renderMemoryView("nope" as MemoryScope)).toThrow(SocietyError);
      expect(() => engine.renderForProject("   ")).toThrow(SocietyError);
      expect(engine.renderMemoryView("global")).toBe("");
      expect(engine.listScopes()).toEqual(["global"]);
    });
  });
});
