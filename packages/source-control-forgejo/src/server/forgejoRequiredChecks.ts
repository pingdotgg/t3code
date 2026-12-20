import * as Schema from "effect/Schema";
import type { PullRequestCheck } from "@t3tools/contracts";

// The branch endpoint reports the governing protection rule with repository read access.
export const ForgejoBranchStatusChecks = Schema.Struct({
  enable_status_check: Schema.optional(Schema.Boolean),
  status_check_contexts: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
});

type GlobNode =
  | { readonly kind: "char"; readonly test: (char: string) => boolean; readonly literal?: string }
  | { readonly kind: "star" }
  | { readonly kind: "alt"; readonly options: ReadonlyArray<ReadonlyArray<GlobNode>> };

type GlobState =
  | { readonly kind: "char"; readonly test: (char: string) => boolean; readonly next: number }
  | { readonly kind: "star"; readonly next: number }
  | { readonly kind: "split"; readonly next: ReadonlyArray<number> }
  | { readonly kind: "match" };

const STAR: GlobNode = { kind: "star" };
const ANY_CHAR: GlobNode = { kind: "char", test: () => true };
const literal = (expected: string): GlobNode => ({
  kind: "char",
  literal: expected,
  test: (char) => char === expected,
});

// Forgejo compiles each context with gobwas/glob v0.2.3 and no separator, and skips one that does
// not compile. `*` and `**` match any run of characters, `/` included, `?` one character, `[abc]`
// or `[a-z]` one character of the class (`[!...]` negates it), `{a,b}` any alternative, and `\`
// escapes the next character. `,` and `}` are literal outside braces.
const parseGlob = (glob: string): ReadonlyArray<GlobNode> | "invalid" | "unsupported" => {
  const chars = Array.from(glob);
  let i = 0;
  let supported = true;
  let nested = false;
  const charClass = (): GlobNode | null => {
    const negated = chars[i] === "!";
    if (negated) i++;
    const lo = chars[i];
    if (chars[i + 1] === "-") {
      const hi = chars[i + 2];
      if (lo === undefined || hi === undefined || chars[i + 3] !== "]") return null;
      const low = lo.codePointAt(0) ?? 0;
      const high = hi.codePointAt(0) ?? 0;
      if (high < low) return null;
      i += 4;
      return {
        kind: "char",
        test: (char) => {
          const code = char.codePointAt(0) ?? -1;
          return (code >= low && code <= high) !== negated;
        },
      };
    }
    const members = new Set<string>();
    for (;;) {
      let char = chars[i++];
      if (char === "\\") char = chars[i++];
      else if (char === "]") break;
      if (char === undefined) return null;
      members.add(char);
    }
    return members.size === 0
      ? null
      : { kind: "char", test: (char) => members.has(char) !== negated };
  };
  const sequence = (inBraces: boolean): Array<GlobNode> | null => {
    const nodes: Array<GlobNode> = [];
    for (let char = chars[i]; char !== undefined; char = chars[i]) {
      if (inBraces && (char === "," || char === "}")) break;
      i++;
      if (char === "*") nodes.push(STAR);
      else if (char === "?") nodes.push(ANY_CHAR);
      else if (char === "[") {
        const node = charClass();
        if (node === null) return null;
        nodes.push(node);
      } else if (char === "{") {
        // Not evaluated, which also bounds the recursion below and in `compileGlob`.
        if (inBraces) {
          nested = true;
          return null;
        }
        const options: Array<ReadonlyArray<GlobNode>> = [];
        for (;;) {
          const option = sequence(true);
          if (option === null) return null;
          // gobwas v0.2.3 mismatches these: `{Lint*,Build}` only matches names of Build's width.
          if (option.length === 0 || option.includes(STAR)) supported = false;
          options.push(option);
          // gobwas closes braces still open at the end of the pattern.
          if (chars[i++] !== ",") break;
        }
        nodes.push({ kind: "alt", options });
      } else if (char === "\\") {
        const escaped = chars[i++];
        if (escaped !== undefined) nodes.push(literal(escaped));
      } else nodes.push(literal(char));
    }
    return nodes;
  };
  const nodes = sequence(false);
  if (nested) return "unsupported";
  return nodes === null ? "invalid" : supported ? nodes : "unsupported";
};

// gobwas/glob v0.2.3 compiles literal `prefix*suffix` (with one or more consecutive `*`) to
// PrefixSuffix, which checks HasPrefix && HasSuffix and allows the prefix and suffix to overlap.
const prefixSuffix = (
  nodes: ReadonlyArray<GlobNode>,
): { readonly prefix: string; readonly suffix: string } | null => {
  const firstStar = nodes.findIndex((node) => node.kind === "star");
  if (firstStar <= 0) return null;
  let afterStars = firstStar;
  while (nodes[afterStars]?.kind === "star") afterStars++;
  if (afterStars === nodes.length) return null;
  let prefix = "";
  let suffix = "";
  for (let index = 0; index < nodes.length; index++) {
    if (index >= firstStar && index < afterStars) continue;
    const node = nodes[index];
    if (node?.kind !== "char" || node.literal === undefined) return null;
    if (index < firstStar) prefix += node.literal;
    else suffix += node.literal;
  }
  return { prefix, suffix };
};

// A state-set simulation rather than a regex, so a pattern full of `*` cannot backtrack and stall
// the event loop.
const compileGlob = (glob: string): ((name: string) => boolean) | "invalid" | "unsupported" => {
  const nodes = parseGlob(glob);
  if (typeof nodes === "string") return nodes;
  const affix = prefixSuffix(nodes);
  if (affix !== null) {
    return (name) => name.startsWith(affix.prefix) && name.endsWith(affix.suffix);
  }
  const states: Array<GlobState> = [{ kind: "match" }];
  const add = (state: GlobState) => states.push(state) - 1;
  const compile = (sequence: ReadonlyArray<GlobNode>, next: number): number =>
    sequence.reduceRight(
      (target, node) =>
        node.kind === "alt"
          ? add({ kind: "split", next: node.options.map((option) => compile(option, target)) })
          : add({ ...node, next: target }),
      next,
    );
  const start = compile(nodes, 0);
  const closure = (seeds: ReadonlyArray<number>) => {
    const reached = new Set<number>();
    const pending = [...seeds];
    for (let index = pending.pop(); index !== undefined; index = pending.pop()) {
      if (reached.has(index)) continue;
      reached.add(index);
      const state = states[index];
      if (state?.kind === "split") pending.push(...state.next);
      else if (state?.kind === "star") pending.push(state.next);
    }
    return reached;
  };
  return (name) => {
    let current = closure([start]);
    for (const char of name) {
      const next: Array<number> = [];
      for (const index of current) {
        const state = states[index];
        if (state?.kind === "star") next.push(index);
        else if (state?.kind === "char" && state.test(char)) next.push(state.next);
      }
      if (next.length === 0) return false;
      current = closure(next);
    }
    return current.has(0);
  };
};

export function markRequiredForgejoChecks(
  checks: ReadonlyArray<PullRequestCheck>,
  branch: typeof ForgejoBranchStatusChecks.Type,
): ReadonlyArray<PullRequestCheck> {
  const contexts = branch.enable_status_check ? (branch.status_check_contexts ?? []) : [];
  const compiled = [...new Set(contexts)].map((pattern) => ({
    pattern,
    matches: compileGlob(pattern),
  }));
  const unsupported = compiled.filter(({ matches }) => matches === "unsupported");
  if (unsupported.length > 0) {
    // Keep all observed checks gating, but never pass a policy we cannot evaluate.
    return [
      ...checks,
      ...unsupported.map(({ pattern }) => ({
        name: pattern,
        status: "pending" as const,
        description: "Required check pattern cannot be evaluated.",
        url: null,
      })),
    ];
  }
  const globs = compiled.flatMap(({ pattern, matches }) =>
    typeof matches === "function" ? [{ pattern, matches }] : [],
  );
  if (globs.length === 0) return checks;
  const marked = checks.map((check) =>
    globs.some(({ matches }) => matches(check.name)) ? { ...check, required: true } : check,
  );
  // Forgejo keeps an unmatched required pattern pending, including wildcards.
  const missing = globs.flatMap(({ pattern, matches }) =>
    !pattern.trim() || checks.some((check) => matches(check.name))
      ? []
      : [
          {
            name: pattern,
            status: "pending",
            description: null,
            url: null,
            required: true,
          } as const,
        ],
  );
  return [...marked, ...missing];
}
