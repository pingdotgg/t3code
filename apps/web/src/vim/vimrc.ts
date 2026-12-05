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
  readonly mappedKeys: Readonly<Record<EngineContext, ReadonlySet<string>>>;
  /** Lowercase single-letter Ctrl keys mapped in any mode (e.g. `r` for `<C-r>`). */
  readonly mappedCtrlKeys: ReadonlySet<string>;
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
  ins: "Ins",
  insert: "Ins",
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

const OPTION_ALIASES: Record<string, string> = {
  ft: "filetype",
  tw: "textwidth",
  lmap: "langmap",
};

/** The engine's name for a key written in a mapping, such as `<C-j>` for `<c-J>`. */
function canonicalKey(written: string): string {
  if (!written.startsWith("<") || !written.endsWith(">") || written.length < 3) return written;
  const parts = written.slice(1, -1).split("-");
  const name = parts.pop() ?? "";
  const modifiers = parts.map((part) => part.toUpperCase().charAt(0));
  let key: string;
  if (name.length === 1) {
    if (modifiers.includes("S")) key = name.toUpperCase();
    else if (modifiers.length > 0 && /^[a-zA-Z]$/.test(name)) key = name.toLowerCase();
    else key = name;
  } else {
    key = KEY_NAMES[name.toLowerCase()] ?? name;
  }
  return modifiers.length === 0 && key.length === 1 ? key : `<${[...modifiers, key].join("-")}>`;
}

function canonicalizeKeys(text: string): string {
  return text.replace(/<[^<>\s]+>/g, (token) => canonicalKey(token));
}

function firstKey(lhs: string): string {
  const named = /^<[^<>\s]+>/.exec(lhs)?.[0];
  return canonicalKey(named ?? Array.from(lhs)[0] ?? "");
}

function extractMappedCtrlKeys(lhs: string, into: Set<string>): void {
  for (const match of lhs.matchAll(/<C-([a-z])>/g)) {
    if (match[1]) into.add(match[1]);
  }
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
  dryRun: boolean,
): Array<{ kind: VimrcProblemKind; subject: string }> {
  const issues: Array<{ kind: VimrcProblemKind; subject: string }> = [];
  for (const setting of argument.trim().split(/\s+/)) {
    const assignment = /^(\w+)\s*[=:]\s*(.*)$/.exec(setting);
    // `set noignorecase` turns a boolean option off, unless an option is named that way.
    const negated = assignment ? null : /^no(\w+)$/.exec(setting);
    const turnsOff = negated !== null && Vim.getOption(setting) instanceof Error;
    const rawName = assignment?.[1] ?? (turnsOff ? negated![1]! : setting);
    const name = OPTION_ALIASES[rawName] ?? rawName;
    let value: unknown = assignment ? assignment[2] : !turnsOff;
    const original = Vim.getOption(name);
    if (original instanceof Error) {
      issues.push({ kind: "unknown-option", subject: setting });
      continue;
    }
    if (original === undefined) {
      // Buffer-local options (such as filetype/textwidth) have no global value and are no-ops here.
      issues.push({ kind: "unsupported", subject: setting });
      continue;
    }
    if (typeof original === "boolean") {
      if (assignment) {
        issues.push({ kind: "invalid-option-value", subject: setting });
        continue;
      }
    } else if (typeof original === "number") {
      if (!assignment || assignment[2] === "") {
        issues.push({ kind: "invalid-option-value", subject: setting });
        continue;
      }
      const parsed = Number(assignment[2]);
      if (!Number.isFinite(parsed)) {
        issues.push({ kind: "invalid-option-value", subject: setting });
        continue;
      }
      value = parsed;
    } else if (typeof original === "string" && !assignment) {
      issues.push({ kind: "invalid-option-value", subject: setting });
      continue;
    }
    if (dryRun) continue;
    if (!changed.has(name)) changed.set(name, original);
    try {
      const result = Vim.setOption(name, value);
      if (result instanceof Error) issues.push({ kind: "invalid-option-value", subject: setting });
    } catch {
      issues.push({ kind: "invalid-option-value", subject: setting });
    }
  }
  return issues;
}

let applied: { readonly source: string; readonly result: AppliedVimrc } | null = null;
// Options a vimrc set, with the value each had before, so applying another vimrc starts over.
const changedOptions = new Map<string, unknown>();

function runVimrc(source: string, dryRun: boolean): AppliedVimrc {
  if (!dryRun) {
    Vim.mapclear();
    for (const [name, value] of changedOptions) {
      try {
        Vim.setOption(name, value);
      } catch {
        // Ignore options whose engine setter rejects restoration.
      }
    }
    changedOptions.clear();
  }

  const problems: VimrcProblem[] = [];
  const mappedLhs: Record<EngineContext, Set<string>> = {
    normal: new Set(),
    visual: new Set(),
    insert: new Set(),
    operatorPending: new Set(),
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
      const lhs = canonicalizeKeys(withLeader(split[1]!, leader));
      const rhs = canonicalizeKeys(withLeader(split[2]!.trim(), leader));
      const contexts = contextsFor(prefix, bang === "!");
      if (lhs !== ":" && lhs.startsWith(":")) {
        report("unsupported", lhs);
        return;
      }
      for (const context of contexts) {
        if (!dryRun) {
          try {
            if (nore) Vim.noremap(lhs, rhs, context);
            else Vim.map(lhs, rhs, context);
          } catch {
            report("unsupported", lhs);
            return;
          }
        }
        mappedLhs[context].add(lhs);
      }
      return;
    }
    const unmap = UNMAP_COMMAND.exec(line);
    if (unmap) {
      const lhs = canonicalizeKeys(withLeader(unmap[3]!, leader));
      let removed = false;
      for (const context of contextsFor(unmap[1] ?? "", unmap[2] === "!")) {
        if (!mappedLhs[context].has(lhs)) continue;
        if (!dryRun) {
          try {
            if (Vim.unmap(lhs, context) !== true) continue;
          } catch {
            continue;
          }
        }
        removed = true;
        mappedLhs[context].delete(lhs);
      }
      if (!removed) report("no-such-mapping", lhs);
      return;
    }
    const mapclear = MAPCLEAR_COMMAND.exec(line);
    if (mapclear) {
      const prefix = mapclear[1] ?? "";
      const contexts =
        !prefix && mapclear[2] !== "!" ? null : contextsFor(prefix, mapclear[2] === "!");
      if (!dryRun) {
        if (contexts) for (const context of contexts) Vim.mapclear(context);
        else Vim.mapclear();
      }
      for (const mode of ["normal", "visual", "insert", "operatorPending"] as const) {
        if (!contexts || contexts.includes(mode)) mappedLhs[mode].clear();
      }
      return;
    }
    const set = SET_COMMAND.exec(line);
    if (set) {
      for (const problem of setOptions(set[1]!, changedOptions, dryRun)) {
        report(problem.kind, problem.subject);
      }
      return;
    }
    report("unsupported", line.split(/\s/)[0] ?? line);
  });

  const mappedKeys: Record<EngineContext, Set<string>> = {
    normal: new Set([...mappedLhs.normal].map(firstKey)),
    visual: new Set([...mappedLhs.visual].map(firstKey)),
    insert: new Set([...mappedLhs.insert].map(firstKey)),
    operatorPending: new Set([...mappedLhs.operatorPending].map(firstKey)),
  };
  const mappedCtrlKeys = new Set<string>();
  for (const lhsSet of Object.values(mappedLhs)) {
    for (const lhs of lhsSet) extractMappedCtrlKeys(lhs, mappedCtrlKeys);
  }
  return { problems, mappedKeys, mappedCtrlKeys };
}

/** Checks a vimrc without mutating the live engine's mappings or options. */
export function validateVimrc(source: string): ReadonlyArray<VimrcProblem> {
  return runVimrc(source, true).problems;
}

/**
 * Applies a vimrc to the shared engine, replacing what the previous one mapped or set. Supports
 * the map family, unmap, mapclear, set, let mapleader, and comments; reports any other line.
 */
export function applyVimrc(source: string): AppliedVimrc {
  if (applied?.source === source) return applied.result;
  const result = runVimrc(source, false);
  applied = { source, result };
  return result;
}
