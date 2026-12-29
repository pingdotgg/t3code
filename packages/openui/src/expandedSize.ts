import { autoClose, parseExpression, split, tokenize, type ASTNode } from "@openuidev/lang-core";

export const OPENUI_MAX_EXPANDED_SIZE = 2_000;
export const OPENUI_MAX_NESTING = 24;
export const OPENUI_MAX_TABLE_ROWS = 200;
export const OPENUI_MAX_TABLE_COLUMNS = 30;
export const OPENUI_MAX_LIST_ITEMS = 200;
export const OPENUI_MAX_TABS = 20;
const CHART_MAX_POINTS = 200;
const CHART_MAX_SERIES = 8;

const OPENERS = new Set([1, 3, 5]);
const CLOSERS = new Set([2, 4, 6]);
const RESERVED_DATA_CALLS = new Set(["Query", "Mutation"]);

// lang-core strips `//` and `#` comments outside strings before it parses, and a string stays open
// across lines. Anything that reads a program differently from the parser can be bypassed.
function stripComments(input: string): string {
  let quote = "";
  return input
    .split("\n")
    .map((line) => {
      for (let index = 0; index < line.length; index++) {
        const char = line[index];
        if (quote) {
          if (char === "\\" && index + 1 < line.length) index++;
          else if (char === quote) quote = "";
        } else if (char === '"' || char === "'") {
          quote = char;
        } else if ((char === "/" && line[index + 1] === "/") || char === "#") {
          return line.slice(0, index).trimEnd();
        }
      }
      return line;
    })
    .join("\n");
}

const programText = (code: string): string => autoClose(stripComments(code.trim()).trim()).text;

/** Deepest bracket nesting, read from lang-core's own tokens so comments and strings match. */
export function openUiMaxNesting(code: string): number {
  let depth = 0;
  let deepest = 0;
  for (const token of tokenize(programText(code))) {
    if (OPENERS.has(token.t)) {
      depth++;
      if (depth > deepest) deepest = depth;
    } else if (CLOSERS.has(token.t)) {
      depth = Math.max(0, depth - 1);
    }
  }
  return deepest;
}

// The renderer also reads fences and `]]>openui:` sections out of its input, which a plain
// tokenizer does not see. A program that carries either is never measured as drawable.
const UNMEASURABLE = /^[ \t]*```|\]\]>/m;

/**
 * Values and elements the renderer would visit, counting each use of a shared reference every time
 * (lang-core expands references as a tree). Returns `cap + 1` for anything over `cap`, a reference
 * cycle, or text it cannot measure. Run it before lang-core parses model text.
 */
export function openUiExpandedSize(code: string, cap = OPENUI_MAX_EXPANDED_SIZE): number {
  if (UNMEASURABLE.test(code)) return cap + 1;
  try {
    if (openUiMaxNesting(code) > OPENUI_MAX_NESTING) return cap + 1;
    return measure(programText(code), cap);
  } catch {
    return cap + 1;
  }
}

function measure(text: string, cap: number): number {
  const over = cap + 1;
  const saturate = (value: number) => (value > cap ? over : value);
  const definitions = new Map<string, ASTNode[]>();
  for (const statement of split(tokenize(text))) {
    const ast = parseExpression(statement.tokens);
    const known = definitions.get(statement.id);
    if (known) known.push(ast);
    else definitions.set(statement.id, [ast]);
  }

  const sizes = new Map<string, number>();
  const visiting = new Set<string>();
  const dataCall = (node: ASTNode) => node.k === "Comp" && RESERVED_DATA_CALLS.has(node.name);

  function statementSize(id: string): number {
    const known = sizes.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id)) return over;
    visiting.add(id);
    let size = 0;
    for (const ast of definitions.get(id) ?? []) size = Math.max(size, nodeSize(ast));
    visiting.delete(id);
    sizes.set(id, size);
    return size;
  }

  const sum = (nodes: ReadonlyArray<ASTNode>) =>
    saturate(nodes.reduce((total, node) => total + nodeSize(node), 0));

  // The length of a list, read through references when it is written out, else bounded by its size.
  function lengthOf(node: ASTNode | undefined, size: number, hops = 0): number {
    if (node === undefined) return 0;
    if (node.k === "Arr") return node.els.length;
    if (node.k === "Ref" && hops < 16) {
      const target = definitions.get(node.n);
      const only = target?.length === 1 ? target[0] : undefined;
      if (only !== undefined) return lengthOf(only, size, hops + 1);
    }
    return size;
  }

  function nodeSize(node: ASTNode): number {
    switch (node.k) {
      case "Ref": {
        const target = definitions.get(node.n);
        if (target === undefined || target.some(dataCall)) return 1;
        return saturate(1 + statementSize(node.n));
      }
      case "Arr":
        return saturate(1 + sum(node.els));
      case "Obj":
        return saturate(1 + sum(node.entries.map(([, value]) => value)));
      case "BinOp":
        return saturate(1 + sum([node.left, node.right]));
      case "UnaryOp":
        return saturate(1 + nodeSize(node.operand));
      case "Ternary":
        return saturate(1 + sum([node.cond, node.then, node.else]));
      case "Member":
        return saturate(1 + nodeSize(node.obj));
      case "Index":
        return saturate(1 + sum([node.obj, node.index]));
      case "Assign":
        return saturate(1 + nodeSize(node.value));
      case "Comp":
        return callSize(node);
      default:
        return 1;
    }
  }

  function callSize(node: Extract<ASTNode, { k: "Comp" }>): number {
    const { args } = node;
    if (node.name === "Each" && args.length >= 3) {
      const list = nodeSize(args[0]!);
      const body = nodeSize(args[2]!);
      return saturate(1 + list + list * body);
    }
    const argSizes = args.map(nodeSize);
    let total = 1 + argSizes.reduce((all, size) => all + size, 0);
    if (node.name === "Table") {
      const columns = Math.min(lengthOf(args[0], argSizes[0] ?? 0), OPENUI_MAX_TABLE_COLUMNS);
      const rows = Math.min(lengthOf(args[1], argSizes[1] ?? 0), OPENUI_MAX_TABLE_ROWS);
      total += columns + rows * columns;
    } else if (node.name === "Chart") {
      const points = Math.min(lengthOf(args[1], argSizes[1] ?? 0), CHART_MAX_POINTS);
      const series = Math.min(lengthOf(args[2], argSizes[2] ?? 0), CHART_MAX_SERIES);
      total += points * series;
    }
    return saturate(total);
  }

  let largest = 0;
  for (const id of definitions.keys()) largest = Math.max(largest, statementSize(id));
  return saturate(largest);
}
