import * as Schema from "effect/Schema";
import type { PullRequestCheck } from "@t3tools/contracts";

// The branch endpoint reports the governing protection rule with repository read access.
export const ForgejoBranchStatusChecks = Schema.Struct({
  enable_status_check: Schema.optional(Schema.Boolean),
  status_check_contexts: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
});

type GlobNode =
  | { readonly kind: "any" }
  | { readonly kind: "one"; readonly test: (char: string) => boolean }
  | { readonly kind: "anyOf"; readonly alternatives: Array<Array<GlobNode>> };

const ANY: GlobNode = { kind: "any" };
const literal = (char: string): GlobNode => ({ kind: "one", test: (c) => c === char });

// Forgejo compiles contexts with gobwas/glob, no separator: `*` matches any run, `/` included.
// This follows its lexer: one range or char list per class, `\` escapes, unclosed `{` closes at
// the end. `null` is a compile error. Empty alternatives match inconsistently (`ci/b{,-x}` matches
// `ci/b`, `x{a,}{b,}y` misses `xy`), so a pattern with one is `"ambiguous"`.
function parseGlob(glob: string): Array<GlobNode> | null | "ambiguous" {
  const chars = Array.from(glob);
  const root: Array<GlobNode> = [];
  const open: Array<{ alternatives: Array<Array<GlobNode>>; parent: Array<GlobNode> }> = [];
  let sequence = root;
  let i = 0;
  while (i < chars.length) {
    const char = chars[i++]!;
    if (char === "*") sequence.push(ANY);
    else if (char === "?") sequence.push({ kind: "one", test: () => true });
    else if (char === "{") {
      const alternatives: Array<Array<GlobNode>> = [[]];
      sequence.push({ kind: "anyOf", alternatives });
      open.push({ alternatives, parent: sequence });
      sequence = alternatives[0]!;
    } else if (char === "," && open.length > 0) {
      if (sequence.length === 0) return "ambiguous";
      sequence = [];
      open.at(-1)!.alternatives.push(sequence);
    } else if (char === "}" && open.length > 0) {
      if (sequence.length === 0) return "ambiguous";
      sequence = open.pop()!.parent;
    } else if (char === "[") {
      const not = chars[i] === "!";
      if (not) i++;
      let test: (c: string) => boolean;
      if (chars[i + 1] === "-") {
        const lo = chars[i]!.codePointAt(0)!;
        const hi = chars[i + 2]?.codePointAt(0);
        if (hi === undefined || hi < lo) return null;
        test = (c) => c.codePointAt(0)! >= lo && c.codePointAt(0)! <= hi;
        i += 3;
      } else {
        const list: Array<string> = [];
        while (i < chars.length && chars[i] !== "]") {
          if (chars[i] === "\\") i++;
          if (i < chars.length) list.push(chars[i++]!);
        }
        if (list.length === 0) return null;
        test = (c) => list.includes(c);
      }
      if (chars[i++] !== "]") return null;
      sequence.push({ kind: "one", test: not ? (c) => !test(c) : test });
    } else if (char === "\\") {
      if (i < chars.length) sequence.push(literal(chars[i++]!));
    } else sequence.push(literal(char));
  }
  return open.length > 0 && sequence.length === 0 ? "ambiguous" : root;
}

// Tracks every reachable name offset instead of backtracking: O(pattern × name) per match.
function reachable(
  sequence: ReadonlyArray<GlobNode>,
  from: Uint8Array,
  text: ReadonlyArray<string>,
): Uint8Array {
  let current = from;
  for (const node of sequence) {
    const next = new Uint8Array(text.length + 1);
    if (node.kind === "any") {
      for (let k = 0, on = 0; k <= text.length; k++) next[k] = on |= current[k]!;
    } else if (node.kind === "one") {
      for (let k = 0; k < text.length; k++) {
        if (current[k] && node.test(text[k]!)) next[k + 1] = 1;
      }
    } else {
      for (const alternative of node.alternatives) {
        reachable(alternative, current, text).forEach((on, k) => {
          if (on) next[k] = 1;
        });
      }
    }
    current = next;
  }
  return current;
}

const matchesContext = (glob: ReadonlyArray<GlobNode>, name: string) => {
  const text = Array.from(name);
  const start = new Uint8Array(text.length + 1);
  start[0] = 1;
  return reachable(glob, start, text)[text.length] === 1;
};

export function markRequiredForgejoChecks(
  checks: ReadonlyArray<PullRequestCheck>,
  branch: typeof ForgejoBranchStatusChecks.Type,
): ReadonlyArray<PullRequestCheck> {
  const contexts = branch.enable_status_check ? (branch.status_check_contexts ?? []) : [];
  if (contexts.length === 0) return checks;
  const parsed = [...new Set(contexts)].map((name) => ({ name, glob: parseGlob(name) }));
  const ambiguous = parsed.filter(({ glob }) => glob === "ambiguous");
  if (ambiguous.length > 0) {
    // Forgejo gates on every check a pattern matches, so a partial match set could pass early.
    // Keep all observed checks gating, but never pass a policy we cannot evaluate.
    return [
      ...checks,
      ...ambiguous.map(({ name }) => ({
        name,
        status: "pending" as const,
        description: "Required check pattern cannot be evaluated.",
        url: null,
      })),
    ];
  }
  // Forgejo skips a context that fails to compile, so it never gates the merge.
  const patterns = parsed.flatMap(({ name, glob }) =>
    Array.isArray(glob) ? [{ name, glob }] : [],
  );
  const marked = checks.map((check) =>
    patterns.some(({ glob }) => matchesContext(glob, check.name))
      ? { ...check, required: true }
      : check,
  );
  // Forgejo keeps an unmatched required pattern pending, including wildcards.
  const missing = patterns.flatMap(({ name, glob }) =>
    !name.trim() || checks.some((check) => matchesContext(glob, check.name))
      ? []
      : [{ name, status: "pending", description: null, url: null, required: true } as const],
  );
  return [...marked, ...missing];
}
