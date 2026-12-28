import type {
  ReadingVersion,
  ReviewNode,
  Slice,
  TreeSpec,
} from "@t3tools/contracts/pipelineReadingPath";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { parse, type ParseError } from "jsonc-parser";

import { digest, type FileChange, sourceLines } from "./diffBuilder.ts";
import {
  indexSymbols,
  localImports,
  normalizeAliases,
  type SymbolIndex,
  type SymbolSpan,
} from "./symbols.ts";
import type { ReadingPathSourceError } from "./gitSource.ts";
import type { ReadingPathConflict } from "@t3tools/contracts/pipelineReadingPath";

interface Sources {
  readonly paths: ReadonlySet<string>;
  readonly read: (
    path: string,
  ) => Effect.Effect<string | null, ReadingPathSourceError | ReadingPathConflict>;
}

const testPath =
  /(?:^|\/)(?:__tests__|tests?)\/|(?:^|\/)(?:test_[^/]+)|(?:[._-](?:test|spec))\.[^.]+$/i;
const testStem = (path: string) =>
  path
    .replace(/(?:^|\/)(?:__tests__|tests?)\/(?=.)/g, "/")
    .replace(/(^|\/)test_/, "$1")
    .replace(/(?:[._-](?:test|spec))?(\.[^.]+)$/, "");
const isTest = (path: string) => testPath.test(path);

const isConfig = Schema.is(
  Schema.Struct({
    compilerOptions: Schema.Struct({
      baseUrl: Schema.optionalKey(Schema.String),
      paths: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(Schema.String))),
    }),
  }),
);

function pathAliases(text: string | null, available: ReadonlySet<string>) {
  if (text) {
    const errors: ParseError[] = [];
    const parsed: unknown = parse(text, errors, { allowTrailingComma: true });
    if (!errors.length && isConfig(parsed)) {
      const { baseUrl, paths } = parsed.compilerOptions;
      return normalizeAliases(baseUrl, paths ?? {}, available);
    }
  }
  return normalizeAliases(undefined, {}, available);
}

const withImports = Effect.fn("ReadingPath.withImports")(function* (
  inputs: Map<string, string>,
  source: Sources,
) {
  const readConfig = (name: string) =>
    source.paths.has(name) ? source.read(name) : Effect.succeed(null);
  const config = (yield* readConfig("tsconfig.json")) ?? (yield* readConfig("jsconfig.json"));
  const aliases = pathAliases(config, source.paths);
  const imports = new Map<string, string[]>();
  const seen = new Set(inputs.keys());
  let frontier = [...inputs.keys()];
  // Only auxiliary sources count towards the budget. Every changed file stays in the program.
  let filesLeft = 96;
  let bytesLeft = 4 * 1024 * 1024;
  for (let hop = 0; hop < 2 && frontier.length && filesLeft && bytesLeft > 0; hop++) {
    const missing: string[] = [];
    for (const path of frontier) {
      const dependencies = localImports(source.paths, path, inputs.get(path)!, aliases);
      imports.set(path, dependencies);
      for (const file of dependencies) {
        if (!filesLeft || seen.has(file)) continue;
        seen.add(file);
        missing.push(file);
        filesLeft--;
      }
    }
    frontier = [];
    for (let i = 0; i < missing.length && bytesLeft > 0; i += 4) {
      const batch = missing.slice(i, i + 4);
      const loaded = yield* Effect.forEach(batch, source.read, { concurrency: 4 });
      for (const [index, text] of loaded.entries()) {
        if (text === null) continue;
        bytesLeft -= Buffer.byteLength(text);
        if (bytesLeft < 0) break;
        const path = batch[index]!;
        inputs.set(path, text);
        frontier.push(path);
      }
    }
  }
  return { imports, aliases };
});

function symbolFor(index: SymbolIndex, path: string, lines: readonly number[]) {
  const width = (span: SymbolSpan) => span.width ?? span.end - span.line;
  let best: { id: string; span: SymbolSpan; hits: number } | undefined;
  for (const [id, span] of index.symbols) {
    if (span.path !== path) continue;
    const hits = lines.filter((line) => line >= span.line && line <= span.end).length;
    if (
      hits > 0 &&
      (!best || hits > best.hits || (hits === best.hits && width(span) < width(best.span)))
    ) {
      best = { id, span, hits };
    }
  }
  return best;
}

function labelOf(span: SymbolSpan) {
  const segments = span.path.split("/");
  const file = segments.pop()!;
  if (/^(index|page|route|layout)\./i.test(file)) {
    const feature = segments.findLast((part) => !/^\(.+\)$/.test(part)) ?? segments.at(-1);
    if (feature) return `[${feature}]/${span.name}`;
  }
  return `${file}#${span.name}`;
}

function entryPriority(span: SymbolSpan) {
  const name = span.name.split(".").at(-1)!;
  if (name.startsWith("_")) return -1;
  if (/(^|\/)(page|route|layout)\./i.test(span.path)) return 3;
  if (/router/i.test(span.name) || /(^|\/)routers?\//i.test(span.path)) return 2;
  if (/\.[jt]sx$/i.test(span.path) && (/^[A-Z]/.test(name) || name === "default")) return 1;
  return 0;
}

function sliceLetter(index: number): string {
  const letter = String.fromCharCode(65 + (index % 26));
  return index < 26 ? letter : sliceLetter(Math.floor(index / 26) - 1) + letter;
}

type Edge = "calls" | "called-before";

export const buildSlices = Effect.fn("ReadingPath.buildSlices")(function* (
  version: ReadingVersion,
  changes: readonly FileChange[],
  base: Sources,
  head: Sources,
) {
  const oldText = new Map<string, string>();
  const newText = new Map<string, string>();
  for (const file of changes) {
    if (file.base && "text" in file.base) oldText.set(file.oldPath ?? file.path, file.base.text);
    if (file.head && "text" in file.head) newText.set(file.path, file.head.text);
  }
  const [oldSource, newSource] = yield* Effect.all(
    [withImports(oldText, base), withImports(newText, head)],
    { concurrency: 2 },
  );
  const before = indexSymbols(oldText, oldSource.aliases);
  const after = indexSymbols(newText, newSource.aliases);
  const symbols = new Map([...before.symbols, ...after.symbols]);
  const members = new Map<string, string[]>();
  const matched = new Set<string>();
  const nodes = { ...version.nodes };
  const linkedTestPaths = new Map<string, string>();
  const changedTests = new Map<string, readonly string[]>();
  for (const file of version.files) {
    if (isTest(file.path)) {
      changedTests.set(file.path, file.nodeIds);
      if (file.oldPath !== undefined) linkedTestPaths.set(file.oldPath, file.path);
    }
    for (const id of file.nodeIds) {
      const node = nodes[id];
      if (!node) continue;
      const added = node.rows.flatMap((row) =>
        row.t === "add" && row.n !== undefined ? [row.n] : [],
      );
      const deleted = node.rows.flatMap((row) =>
        row.t === "del" && row.old !== undefined ? [row.old] : [],
      );
      const match =
        symbolFor(after, file.path, added) ?? symbolFor(before, file.oldPath ?? file.path, deleted);
      if (!match) continue;
      matched.add(id);
      nodes[id] = { ...node, label: labelOf(match.span) };
      if (isTest(file.path)) continue;
      const group = members.get(match.id);
      if (group) group.push(id);
      else members.set(match.id, [id]);
    }
  }

  const edges = new Map<string, Map<string, Edge>>();
  const neighbors = new Map<string, Set<string>>();
  const link = (from: string, to: string, relation: Edge) => {
    const outgoing = edges.get(from) ?? new Map<string, Edge>();
    if (!outgoing.has(to)) outgoing.set(to, relation);
    edges.set(from, outgoing);
    const fromNeighbors = neighbors.get(from) ?? new Set<string>();
    const toNeighbors = neighbors.get(to) ?? new Set<string>();
    fromNeighbors.add(to);
    toNeighbors.add(from);
    neighbors.set(from, fromNeighbors);
    neighbors.set(to, toNeighbors);
  };
  for (const [index, relation] of [
    [after, "calls"],
    [before, "called-before"],
  ] as const) {
    for (const caller of members.keys()) {
      for (const callee of index.calls.get(caller) ?? []) {
        if (members.has(callee)) {
          link(caller, callee, relation);
          continue;
        }
        const bridge = index.symbols.get(callee);
        if (!bridge || isTest(bridge.path)) continue;
        for (const target of index.calls.get(callee) ?? []) {
          if (target === caller || !members.has(target)) continue;
          link(caller, callee, relation);
          link(callee, target, relation);
        }
      }
    }
  }

  const testsByStem = new Map<string, Set<string>>();
  for (const path of new Set([...head.paths, ...changedTests.keys()])) {
    if (!isTest(path)) continue;
    const stem = testStem(path).replace(/^\//, "");
    const list = testsByStem.get(stem) ?? new Set<string>();
    list.add(path);
    testsByStem.set(stem, list);
  }
  const testsBySymbol = new Map<string, Set<string>>();
  for (const [index, imports] of [
    [after, newSource.imports],
    [before, oldSource.imports],
  ] as const) {
    for (const [id, span] of index.symbols) {
      if (!isTest(span.path)) continue;
      const test = linkedTestPaths.get(span.path) ?? span.path;
      for (const target of index.calls.get(id) ?? []) {
        if (!members.has(target)) continue;
        const list = testsBySymbol.get(target) ?? new Set<string>();
        list.add(test);
        testsBySymbol.set(target, list);
      }
    }
    const idsByPath = new Map<string, string[]>();
    for (const id of members.keys()) {
      const span = index.symbols.get(id);
      if (!span) continue;
      const ids = idsByPath.get(span.path) ?? [];
      ids.push(id);
      idsByPath.set(span.path, ids);
    }
    for (const [path, files] of imports) {
      if (!isTest(path)) continue;
      for (const file of files) {
        for (const id of idsByPath.get(file) ?? []) {
          const list = testsBySymbol.get(id) ?? new Set<string>();
          list.add(linkedTestPaths.get(path) ?? path);
          testsBySymbol.set(id, list);
        }
      }
    }
  }

  const visited = new Set<string>();
  const slices: { slice: Slice; count: number; priority: number }[] = [];
  const inSlice = new Set<string>();
  for (const seed of members.keys()) {
    if (visited.has(seed)) continue;
    const group = new Set([seed]);
    for (const id of group) {
      visited.add(id);
      for (const neighbor of neighbors.get(id) ?? []) group.add(neighbor);
    }
    const changed = [...group].flatMap((id) => members.get(id) ?? []);
    const tests = new Set<string>();
    for (const id of group) {
      for (const test of testsBySymbol.get(id) ?? []) tests.add(test);
      const span = symbols.get(id);
      if (span) for (const test of testsByStem.get(testStem(span.path)) ?? []) tests.add(test);
    }
    if (group.size < 2 && tests.size === 0) continue;

    const roots: TreeSpec[] = [];
    const expanded = new Set<string>();
    const hasParent = new Set<string>();
    for (const id of group) {
      for (const child of edges.get(id)?.keys() ?? []) hasParent.add(child);
    }
    const makeTree = (id: string, relation?: Edge, depth = 0): TreeSpec => {
      const span = symbols.get(id)!;
      const [changedId, ...otherHunks] = members.get(id) ?? [];
      const n = changedId ?? digest("context:" + id);
      if (expanded.has(id)) return { n, ...(relation ? { relation } : {}), ref: true, c: [] };
      expanded.add(id);
      if (changedId === undefined) {
        const isHead = after.symbols.has(id);
        const lines = sourceLines((isHead ? newText : oldText).get(span.path) ?? "");
        const rows = lines
          .slice(span.line - 1, Math.min(span.end, span.line + 79))
          .map((code, offset) => ({
            t: "ctx" as const,
            code,
            ...(isHead ? { n: span.line + offset } : { old: span.line + offset }),
          }));
        nodes[n] = {
          label: labelOf(span),
          path: span.path,
          side: isHead ? "head" : "base",
          line: span.line,
          end: span.end,
          change: "context",
          rows,
          rev: digest(JSON.stringify(rows)),
        } satisfies ReviewNode;
      }
      const extra: TreeSpec[] = otherHunks.map((n) => ({ n, relation: "same-symbol", c: [] }));
      // Long or cyclic graphs stay finite; a remaining branch starts at the next root.
      if (depth < 32) {
        for (const [child, edge] of edges.get(id) ?? [])
          extra.push(makeTree(child, edge, depth + 1));
      }
      return { n, ...(relation ? { relation } : {}), c: extra };
    };
    const candidates = [...group].filter((id) => !hasParent.has(id));
    const ranked = (candidates.length ? candidates : [...group]).map((id) => {
      const reachable = new Set([id]);
      for (const node of reachable) {
        for (const child of edges.get(node)?.keys() ?? []) reachable.add(child);
      }
      return { id, priority: entryPriority(symbols.get(id)!), size: reachable.size };
    });
    ranked.sort((a, b) => b.priority - a.priority || b.size - a.size || a.id.localeCompare(b.id));
    for (const { id } of ranked) {
      if (!expanded.has(id)) roots.push(makeTree(id));
    }
    for (const id of group) {
      if (!expanded.has(id)) roots.push(makeTree(id));
    }
    for (const id of changed) inSlice.add(id);
    for (const test of tests) {
      for (const id of changedTests.get(test) ?? []) {
        if (!inSlice.has(id)) roots.push({ n: id, relation: "tested-by", c: [] });
        inSlice.add(id);
      }
    }
    const primary = ranked[0]!;
    slices.push({
      count: [...group].filter((id) => members.has(id)).length,
      priority: primary.priority,
      slice: {
        id: digest("slice:" + primary.id),
        name: nodes[roots[0]!.n]!.label,
        tests: [...tests].sort(),
        roots,
      },
    });
  }

  return {
    ...version,
    nodes,
    slices: slices
      .sort(
        (a, b) =>
          b.count - a.count || b.priority - a.priority || a.slice.name.localeCompare(b.slice.name),
      )
      .map(({ slice }, index) => ({ ...slice, name: `${sliceLetter(index)} · ${slice.name}` })),
    outside: version.outside
      .filter(({ id }) => !inSlice.has(id))
      .map((item) =>
        item.why === "no-symbol" && matched.has(item.id)
          ? { ...item, why: "standalone" as const }
          : item,
      ),
  } satisfies ReadingVersion;
});
