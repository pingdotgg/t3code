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

export const VIM_CONTEXTS = ["normal", "visual", "insert", "operatorPending"] as const;
type EngineContext = (typeof VIM_CONTEXTS)[number];
type Mapping = { rhs: string; noremap: boolean };

const MAP_COMMAND = /^([nvxoi]?)(nore)?map(!?)(?:\s+(.*))?$/;
const UNMAP_COMMAND = /^([nvxoi]?)unmap(!?)\s+(\S+)\s*$/;
const MAPCLEAR_COMMAND = /^([nvxoi]?)mapclear(!?)\s*$/;
const LET_LEADER = /^let\s+(?:g:)?(mapleader|maplocalleader)\s*=\s*(["'])(.*)\2\s*$/;
const SET_COMMAND = /^se(?:t)?\s+(.+)$/;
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
  pageup: "PageUp",
  pagedown: "PageDown",
  lt: "lt",
  bar: "|",
};

function contextsFor(prefix: string, bang: boolean): EngineContext[] {
  if (bang || prefix === "i") return ["insert"];
  if (prefix === "n") return ["normal"];
  if (prefix === "v" || prefix === "x") return ["visual"];
  if (prefix === "o") return ["operatorPending"];
  return ["normal", "visual", "operatorPending"];
}

const MODIFIER_ORDER = ["C", "A", "M", "S"] as const;

/** The engine's name for a key written in a mapping, such as `<C-j>` for `<c-J>`. */
function canonicalKey(written: string): string {
  if (!written.startsWith("<") || !written.endsWith(">") || written.length < 3) return written;
  const parts = written.slice(1, -1).split("-");
  const name = parts.pop() ?? "";
  const rawModifiers = new Set(parts.map((part) => part.toUpperCase().charAt(0)));
  const modifiers: string[] = MODIFIER_ORDER.filter((mod) => rawModifiers.has(mod));
  for (const mod of rawModifiers) {
    if (!MODIFIER_ORDER.includes(mod as (typeof MODIFIER_ORDER)[number])) modifiers.push(mod);
  }
  let key: string;
  if (name.length === 1) {
    if (modifiers.length === 1 && modifiers[0] === "S" && /^[a-zA-Z]$/.test(name))
      return name.toUpperCase();
    if (modifiers.includes("S")) key = name.toUpperCase();
    else if (modifiers.length > 0 && /^[a-zA-Z]$/.test(name)) key = name.toLowerCase();
    else key = name;
  } else {
    key = KEY_NAMES[name.toLowerCase()] ?? name;
  }
  return modifiers.length === 0 && key.length === 1 ? key : `<${[...modifiers, key].join("-")}>`;
}

function unquoteLeader(quote: string, value: string): string {
  const text = quote === '"' ? value.replace(/\\<(\w+)>/g, "<$1>").replace(/\\\\/g, "\\") : value;
  return text === " " ? "<Space>" : text;
}

/** Resolve redefinitions and removals before touching the engine's shared keymap. */
export function parseVimrc(source: string) {
  const problems: VimrcProblem[] = [];
  const mappings = {
    normal: new Map<string, Mapping>(),
    visual: new Map<string, Mapping>(),
    insert: new Map<string, Mapping>(),
    operatorPending: new Map<string, Mapping>(),
  };
  const options = new Map<string, string | number | boolean>();
  let leader = "\\";
  let localLeader = "\\";
  const keys = (text: string) =>
    text
      .replace(/<leader>/gi, () => leader)
      .replace(/<localleader>/gi, () => localLeader)
      .replace(/<[^<>\s]+>/g, canonicalKey);
  // Events carry a literal "<", but the core tokenizes mapping output before expanding <lt>.
  const inputKeys = (text: string) => keys(text).replaceAll("<lt>", "<");
  source.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim().replace(/^:+/, "");
    const reported = new Set<string>();
    const report = (kind: VimrcProblemKind, subject: string) => {
      if (!reported.has(subject)) problems.push({ line: index + 1, kind, subject });
      reported.add(subject);
    };
    if (!line || line.startsWith('"')) return;
    const letLeader = LET_LEADER.exec(line);
    if (letLeader) {
      const value = unquoteLeader(letLeader[2]!, letLeader[3]!);
      if (letLeader[1] === "mapleader") leader = value;
      else localLeader = value;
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
      const body = trimmed.slice(leadingFlags.length);
      const split = /^(\S+)\s+(.+)$/.exec(body);
      if (!split) {
        report("incomplete-mapping", line);
        return;
      }
      const lhs = inputKeys(split[1]!);
      if (lhs !== ":" && lhs.startsWith(":")) {
        report("unsupported", lhs);
        return;
      }
      const mapping = { rhs: keys(split[2]!).replace(/<nop>/gi, ""), noremap: Boolean(nore) };
      for (const context of contextsFor(prefix, bang === "!")) {
        mappings[context].set(lhs, mapping);
      }
      return;
    }
    const unmap = UNMAP_COMMAND.exec(line);
    if (unmap) {
      const lhs = inputKeys(unmap[3]!);
      let removed = false;
      for (const context of contextsFor(unmap[1] ?? "", unmap[2] === "!")) {
        if (mappings[context].delete(lhs)) removed = true;
      }
      if (!removed) report("no-such-mapping", lhs);
      return;
    }
    const mapclear = MAPCLEAR_COMMAND.exec(line);
    if (mapclear) {
      const prefix = mapclear[1] ?? "";
      const bang = mapclear[2] === "!";
      const contexts = prefix || bang ? contextsFor(prefix, bang) : VIM_CONTEXTS;
      for (const context of contexts) mappings[context].clear();
      return;
    }
    const set = SET_COMMAND.exec(line);
    if (set) {
      for (const setting of set[1]!.split(/\s+/)) {
        const [, name, value] = /^(\w+)(?:[=:](.*))?$/.exec(setting) ?? [];
        switch (name) {
          case "pcre":
          case "nopcre":
            if (value === undefined) options.set("pcre", name === "pcre");
            else report("invalid-option-value", setting);
            break;
          case "langmap":
          case "lmap":
            if (value !== undefined) options.set("langmap", value);
            else report("invalid-option-value", setting);
            break;
          case "insertModeEscKeysTimeout":
            if (value && Number.isFinite(Number(value))) options.set(name, Number(value));
            else report("invalid-option-value", setting);
            break;
          default:
            report(
              /^(ft|filetype|tw|textwidth)$/.test(name ?? "") ? "unsupported" : "unknown-option",
              setting,
            );
        }
      }
      return;
    }
    report("unsupported", line.split(/\s/)[0] ?? line);
  });

  return { problems, mappings, options };
}
