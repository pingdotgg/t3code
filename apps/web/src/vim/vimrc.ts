import { Vim } from "./vimEngine";

export type VimrcProblemKind =
  | "unknown-option"
  | "invalid-option-value"
  | "expression-mapping"
  | "incomplete-mapping"
  | "no-such-mapping"
  | "unsupported";

export interface VimrcProblem {
  /** 1-based, as editors number lines. */
  readonly line: number;
  readonly kind: VimrcProblemKind;
  /** The option, keys, or command the problem is about. */
  readonly subject: string;
}

type MapMode = "normal" | "visual" | "insert";
type EngineContext = MapMode | "operatorPending";

export interface AppliedVimrc {
  readonly problems: ReadonlyArray<VimrcProblem>;
  /** First keys of user mappings, by mode, in the engine's notation such as `<C-j>`. */
  readonly mappedKeys: Readonly<Record<MapMode, ReadonlySet<string>>>;
}

const MAP_COMMAND = /^([nvxoi]?)(nore)?map(!?)(?:\s+(.*))?$/;
const UNMAP_COMMAND = /^([nvxoi]?)unmap(!?)\s+(\S+)\s*$/;
const MAPCLEAR_COMMAND = /^([nvxoi]?)mapclear(!?)\s*$/;
const LET_LEADER = /^let\s+(?:g:)?(mapleader|maplocalleader)\s*=\s*(["'])(.*)\2\s*$/;
const SET_COMMAND = /^se(?:t)?\s+(.+)$/;
const MAP_ARGUMENTS = /^(?:<(?:silent|buffer|nowait|unique|special)>\s*)+/i;
const LEADING_MAP_FLAGS = /^(?:<(?:silent|buffer|nowait|unique|special|expr)>\s*)+/i;
const KEY_NAMES: Record<string, string> = {
  cr: "CR",
  enter: "CR",
  return: "CR",
  esc: "Esc",
  space: "Space",
  tab: "Tab",
  bs: "BS",
  backspace: "BS",
  del: "Del",
  delete: "Del",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  home: "Home",
  end: "End",
  lt: "lt",
  bar: "Bar",
};

function contextsFor(prefix: string, bang: boolean): EngineContext[] {
  if (bang || prefix === "i") return ["insert"];
  if (prefix === "n") return ["normal"];
  if (prefix === "v" || prefix === "x") return ["visual"];
  if (prefix === "o") return ["operatorPending"];
  return ["normal", "visual", "operatorPending"];
}

/** The engine's name for a key written in a mapping, such as `<c-J>` for `<C-J>`. */
function canonicalKey(written: string): string {
  if (!written.startsWith("<") || !written.endsWith(">") || written.length < 3) return written;
  const parts = written.slice(1, -1).split("-");
  const name = parts.pop() ?? "";
  const modifiers = parts.map((part) => part.toUpperCase().charAt(0));
  const key = name.length === 1 ? name : (KEY_NAMES[name.toLowerCase()] ?? name);
  return modifiers.length === 0 && key.length === 1 ? key : `<${[...modifiers, key].join("-")}>`;
}

function firstKey(lhs: string): string {
  const named = /^<[^<>\s]+>/.exec(lhs)?.[0];
  return canonicalKey(named ?? Array.from(lhs)[0] ?? "");
}

function unquoteLeader(quote: string, value: string): string {
  const text = quote === '"' ? value.replace(/\\<(\w+)>/g, "<$1>").replace(/\\\\/g, "\\") : value;
  return text === " " ? "<Space>" : text;
}

function withLeader(text: string, leader: string): string {
  return text.replace(/<leader>/gi, leader);
}

function setOptions(
  argument: string,
  changed: Map<string, unknown>,
): { kind: VimrcProblemKind; subject: string } | null {
  for (const setting of argument.trim().split(/\s+/)) {
    const assignment = /^(\w+)\s*[=:]\s*(.*)$/.exec(setting);
    // `set noignorecase` turns a boolean option off, unless an option is named that way.
    const negated = assignment ? null : /^no(\w+)$/.exec(setting);
    const turnsOff = negated !== null && Vim.getOption(setting) instanceof Error;
    const name = assignment?.[1] ?? (turnsOff ? negated![1]! : setting);
    let value: unknown = assignment ? assignment[2] : !turnsOff;
    const original = Vim.getOption(name);
    if (original instanceof Error) return { kind: "unknown-option", subject: setting };
    if (typeof original === "number") {
      if (!assignment || assignment[2] === "") {
        return { kind: "invalid-option-value", subject: setting };
      }
      const parsed = Number(assignment[2]);
      if (!Number.isFinite(parsed)) return { kind: "invalid-option-value", subject: setting };
      value = parsed;
    } else if (typeof original === "string" && !assignment) {
      return { kind: "invalid-option-value", subject: setting };
    }
    if (!changed.has(name)) changed.set(name, original);
    try {
      const result = Vim.setOption(name, value);
      if (result instanceof Error) return { kind: "invalid-option-value", subject: setting };
    } catch {
      return { kind: "invalid-option-value", subject: setting };
    }
  }
  return null;
}

let applied: { readonly source: string; readonly result: AppliedVimrc } | null = null;
// Options a vimrc set, with the value each had before, so applying another vimrc starts over.
const changedOptions = new Map<string, unknown>();

/**
 * Applies a vimrc to the shared engine, replacing what the previous one mapped or set. Supports
 * the map family, unmap, mapclear, set, let mapleader, and comments; reports any other line.
 */
export function applyVimrc(source: string): AppliedVimrc {
  if (applied?.source === source) return applied.result;
  Vim.mapclear();
  for (const [name, value] of changedOptions) {
    try {
      Vim.setOption(name, value);
    } catch {
      // Ignore options whose engine setter rejects restoration.
    }
  }
  changedOptions.clear();

  const problems: VimrcProblem[] = [];
  const mappedLhs: Record<MapMode, Set<string>> = {
    normal: new Set(),
    visual: new Set(),
    insert: new Set(),
  };
  let leader = "\\";
  source.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim().replace(/^:+/, "");
    const report = (kind: VimrcProblemKind, subject: string) =>
      problems.push({ line: index + 1, kind, subject });
    if (!line || line.startsWith('"')) return;
    const letLeader = LET_LEADER.exec(line);
    if (letLeader) {
      if (letLeader[1] === "mapleader") leader = unquoteLeader(letLeader[2]!, letLeader[3]!);
      return;
    }
    const map = MAP_COMMAND.exec(line);
    if (map) {
      const [, prefix = "", nore, bang, rest = ""] = map;
      const trimmed = rest.trim();
      const leadingFlags = LEADING_MAP_FLAGS.exec(trimmed)?.[0] ?? "";
      if (/<expr>/i.test(leadingFlags)) {
        report("expression-mapping", line);
        return;
      }
      const body = trimmed.replace(MAP_ARGUMENTS, "");
      const split = /^(\S+)\s+(.+)$/.exec(body);
      if (!split) {
        report("incomplete-mapping", line);
        return;
      }
      const lhs = withLeader(split[1]!, leader);
      const rhs = withLeader(split[2]!.trim(), leader);
      for (const context of contextsFor(prefix, bang === "!")) {
        try {
          if (nore) Vim.noremap(lhs, rhs, context);
          else Vim.map(lhs, rhs, context);
        } catch {
          report("unsupported", lhs);
          return;
        }
        if (context !== "operatorPending") mappedLhs[context].add(lhs);
      }
      return;
    }
    const unmap = UNMAP_COMMAND.exec(line);
    if (unmap) {
      const lhs = withLeader(unmap[3]!, leader);
      let removed = false;
      for (const context of contextsFor(unmap[1] ?? "", unmap[2] === "!")) {
        try {
          if (Vim.unmap(lhs, context) === true) {
            removed = true;
            if (context !== "operatorPending") mappedLhs[context].delete(lhs);
          }
        } catch {
          // Engine rejects unsupported ex unmap forms.
        }
      }
      if (!removed) report("no-such-mapping", lhs);
      return;
    }
    const mapclear = MAPCLEAR_COMMAND.exec(line);
    if (mapclear) {
      const prefix = mapclear[1] ?? "";
      const contexts =
        !prefix && mapclear[2] !== "!" ? null : contextsFor(prefix, mapclear[2] === "!");
      if (contexts) for (const context of contexts) Vim.mapclear(context);
      else Vim.mapclear();
      for (const mode of ["normal", "visual", "insert"] as const) {
        if (!contexts || contexts.includes(mode)) mappedLhs[mode].clear();
      }
      return;
    }
    const set = SET_COMMAND.exec(line);
    if (set) {
      const problem = setOptions(set[1]!, changedOptions);
      if (problem) report(problem.kind, problem.subject);
      return;
    }
    report("unsupported", line.split(/\s/)[0] ?? line);
  });

  const mappedKeys: Record<MapMode, Set<string>> = {
    normal: new Set([...mappedLhs.normal].map(firstKey)),
    visual: new Set([...mappedLhs.visual].map(firstKey)),
    insert: new Set([...mappedLhs.insert].map(firstKey)),
  };
  const result: AppliedVimrc = { problems, mappedKeys };
  applied = { source, result };
  return result;
}
