import * as Schema from "effect/Schema";

/**
 * The A2UI regex dialect: a portable subset of ECMAScript `u`-mode patterns plus a static check
 * that rejects patterns prone to catastrophic backtracking. A pattern that passes compiles to a
 * native `RegExp` with the `u` flag, whose semantics are exactly the dialect's.
 */

const A2UI_REGEX_MAX_PATTERN_LENGTH = 256;
const A2UI_REGEX_MAX_VALUE_LENGTH = 4_096;

type Ranges = ReadonlyArray<readonly [number, number]>;

type Node =
  | { readonly type: "chars"; readonly set: Ranges }
  | { readonly type: "assert" }
  | { readonly type: "look"; readonly alt: Alternation }
  | { readonly type: "group"; readonly alt: Alternation }
  | { readonly type: "repeat"; readonly node: Node; readonly min: number; readonly max: number };

type Alternation = ReadonlyArray<ReadonlyArray<Node>>;

const MAX_CODE_POINT = 0x10ffff;

function normalize(ranges: ReadonlyArray<readonly [number, number]>): Ranges {
  const sorted = [...ranges].sort((left, right) => left[0] - right[0]);
  const merged: Array<[number, number]> = [];
  for (const [lo, hi] of sorted) {
    const last = merged.at(-1);
    if (last !== undefined && lo <= last[1] + 1) last[1] = Math.max(last[1], hi);
    else merged.push([lo, hi]);
  }
  return merged;
}

function complement(ranges: Ranges): Ranges {
  const result: Array<readonly [number, number]> = [];
  let next = 0;
  for (const [lo, hi] of ranges) {
    if (lo > next) result.push([next, lo - 1]);
    next = hi + 1;
  }
  if (next <= MAX_CODE_POINT) result.push([next, MAX_CODE_POINT]);
  return result;
}

function overlaps(left: Ranges, right: Ranges): boolean {
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    const [aLo, aHi] = left[i]!;
    const [bLo, bHi] = right[j]!;
    if (aHi < bLo) i++;
    else if (bHi < aLo) j++;
    else return true;
  }
  return false;
}

const DIGIT: Ranges = [[0x30, 0x39]];
const WORD: Ranges = normalize([
  [0x30, 0x39],
  [0x41, 0x5a],
  [0x5f, 0x5f],
  [0x61, 0x7a],
]);
const SPACE: Ranges = normalize([
  [0x09, 0x0d],
  [0x20, 0x20],
  [0xa0, 0xa0],
  [0x1680, 0x1680],
  [0x2000, 0x200a],
  [0x2028, 0x2029],
  [0x202f, 0x202f],
  [0x205f, 0x205f],
  [0x3000, 0x3000],
  [0xfeff, 0xfeff],
]);
const DOT: Ranges = complement(
  normalize([
    [0x0a, 0x0a],
    [0x0d, 0x0d],
    [0x2028, 0x2029],
  ]),
);
const SYNTAX_CHARACTERS = new Set("^$\\.*+?()[]{}|/");

export class A2uiRegexError extends Schema.TaggedError<A2uiRegexError>()("A2uiRegexError", {
  message: Schema.String,
}) {}

export const isA2uiRegexError = Schema.is(A2uiRegexError);

class Parser {
  private index = 0;
  private readonly chars: ReadonlyArray<string>;
  constructor(chars: ReadonlyArray<string>) {
    this.chars = chars;
  }

  parse(): Alternation {
    const alt = this.disjunction();
    if (this.index < this.chars.length) this.fail(`Unexpected "${this.peek()}"`);
    return alt;
  }

  private peek(offset = 0): string | undefined {
    return this.chars[this.index + offset];
  }

  private fail(message: string): never {
    throw new A2uiRegexError({ message: `${message} at position ${this.index}.` });
  }

  private disjunction(): Alternation {
    const branches: Array<ReadonlyArray<Node>> = [this.alternative()];
    while (this.peek() === "|") {
      this.index++;
      branches.push(this.alternative());
    }
    return branches;
  }

  private alternative(): ReadonlyArray<Node> {
    const nodes: Node[] = [];
    for (let char = this.peek(); char !== undefined && char !== "|" && char !== ")";) {
      nodes.push(this.term());
      char = this.peek();
    }
    return nodes;
  }

  private term(): Node {
    const char = this.peek();
    if (char === "^" || char === "$") {
      this.index++;
      return this.noQuantifier({ type: "assert" });
    }
    if (char === "\\" && (this.peek(1) === "b" || this.peek(1) === "B")) {
      this.index += 2;
      return this.noQuantifier({ type: "assert" });
    }
    if (char === "(" && this.peek(1) === "?") {
      const kind = this.peek(2);
      if (kind === "=" || kind === "!") {
        this.index += 3;
        const alt = this.disjunction();
        this.expect(")");
        return this.noQuantifier({ type: "look", alt });
      }
      if (kind === "<") {
        this.fail(
          this.peek(3) === "=" || this.peek(3) === "!"
            ? "Lookbehind is not allowed"
            : "Named groups are not allowed",
        );
      }
      if (kind !== ":") this.fail("Inline flags and unknown group types are not allowed");
    }
    return this.quantified(this.atom());
  }

  private noQuantifier(node: Node): Node {
    const next = this.peek();
    if (next === "*" || next === "+" || next === "?" || next === "{") {
      this.fail("Assertions cannot be quantified");
    }
    return node;
  }

  private expect(char: string) {
    if (this.peek() !== char) this.fail(`Expected "${char}"`);
    this.index++;
  }

  private atom(): Node {
    const char = this.peek();
    if (char === undefined) this.fail("Unexpected end of pattern");
    switch (char) {
      case ".":
        this.index++;
        return { type: "chars", set: DOT };
      case "(": {
        this.index += this.peek(1) === "?" ? 3 : 1;
        const alt = this.disjunction();
        this.expect(")");
        return { type: "group", alt };
      }
      case "[":
        return { type: "chars", set: this.characterClass() };
      case "\\":
        this.index++;
        return { type: "chars", set: this.escape(false) };
      case "*":
      case "+":
      case "?":
      case "{":
      case "}":
      case "]":
      case ")":
        return this.fail(`Unexpected "${char}"`);
      default: {
        this.index++;
        const code = char.codePointAt(0)!;
        return { type: "chars", set: [[code, code]] };
      }
    }
  }

  private quantified(node: Node): Node {
    const char = this.peek();
    let min: number;
    let max: number;
    if (char === "*" || char === "+" || char === "?") {
      this.index++;
      min = char === "+" ? 1 : 0;
      max = char === "?" ? 1 : Infinity;
    } else if (char === "{") {
      this.index++;
      min = this.integer();
      max = min;
      if (this.peek() === ",") {
        this.index++;
        max = this.peek() === "}" ? Infinity : this.integer();
      }
      this.expect("}");
      if (max < min) this.fail("Quantifier range is out of order");
    } else {
      return node;
    }
    if (this.peek() === "?") this.index++;
    return { type: "repeat", node, min, max };
  }

  private integer(): number {
    let digits = "";
    while (/^[0-9]$/.test(this.peek() ?? "")) digits += this.chars[this.index++];
    if (digits === "") this.fail("Expected a number");
    return Number(digits);
  }

  private hex(count: number): number {
    let digits = "";
    for (let i = 0; i < count; i++) {
      const char = this.peek();
      if (char === undefined || !/^[0-9a-fA-F]$/.test(char)) this.fail("Invalid hex escape");
      digits += char;
      this.index++;
    }
    return Number.parseInt(digits, 16);
  }

  /** Called after the backslash. */
  private escape(inClass: boolean): Ranges {
    const char = this.peek();
    if (char === undefined) this.fail("Pattern ends with a backslash");
    this.index++;
    const single = (code: number): Ranges => [[code, code]];
    switch (char) {
      case "d":
        return DIGIT;
      case "D":
        return complement(DIGIT);
      case "w":
        return WORD;
      case "W":
        return complement(WORD);
      case "s":
        return SPACE;
      case "S":
        return complement(SPACE);
      case "t":
        return single(0x09);
      case "n":
        return single(0x0a);
      case "v":
        return single(0x0b);
      case "f":
        return single(0x0c);
      case "r":
        return single(0x0d);
      case "b":
        if (inClass) return single(0x08);
        return this.fail("Unexpected \\b");
      case "0":
        if (/^[0-9]$/.test(this.peek() ?? "")) this.fail("Legacy octal escapes are not allowed");
        return single(0);
      case "x":
        return single(this.hex(2));
      case "u": {
        if (this.peek() === "{") {
          this.index++;
          let digits = "";
          while (/^[0-9a-fA-F]$/.test(this.peek() ?? "")) digits += this.chars[this.index++];
          this.expect("}");
          const code = Number.parseInt(digits, 16);
          if (digits === "" || code > MAX_CODE_POINT) this.fail("Invalid \\u{} escape");
          return single(code);
        }
        return single(this.hex(4));
      }
      case "-":
        if (inClass) return single(0x2d);
        break;
      default:
        if (SYNTAX_CHARACTERS.has(char)) return single(char.codePointAt(0)!);
        if (/^[1-9]$/.test(char)) this.fail("Backreferences are not allowed");
        if (char === "k") this.fail("Named backreferences are not allowed");
        if (char === "p" || char === "P") this.fail("Unicode property escapes are not allowed");
        if (char === "c") this.fail("Control-letter escapes are not allowed");
    }
    return this.fail(`Escape "\\${char}" is not allowed`);
  }

  private characterClass(): Ranges {
    this.expect("[");
    const negated = this.peek() === "^";
    if (negated) this.index++;
    const ranges: Array<readonly [number, number]> = [];
    const classAtom = (): { readonly set: Ranges; readonly single: number | undefined } => {
      const char = this.peek();
      if (char === undefined) this.fail("Unterminated character class");
      if (char === "\\") {
        this.index++;
        const set = this.escape(true);
        const only = set.length === 1 && set[0]![0] === set[0]![1] ? set[0]![0] : undefined;
        const isClassEscape = "dDwWsS".includes(this.chars[this.index - 1] ?? "");
        return { set, single: isClassEscape ? undefined : only };
      }
      this.index++;
      const code = char.codePointAt(0)!;
      return { set: [[code, code]], single: code };
    };
    while (this.peek() !== "]") {
      const first = classAtom();
      if (this.peek() === "-" && this.peek(1) !== "]" && this.peek(1) !== undefined) {
        this.index++;
        const second = classAtom();
        if (first.single === undefined || second.single === undefined) {
          this.fail("Class escapes cannot bound a range");
        }
        if (second.single < first.single) this.fail("Character range is out of order");
        ranges.push([first.single, second.single]);
      } else {
        ranges.push(...first.set);
      }
    }
    this.expect("]");
    const set = normalize(ranges);
    return negated ? complement(set) : set;
  }
}

function nullable(node: Node): boolean {
  switch (node.type) {
    case "chars":
      return false;
    case "assert":
    case "look":
      return true;
    case "group":
      return node.alt.some((branch) => branch.every(nullable));
    case "repeat":
      return node.min === 0 || nullable(node.node);
  }
}

function firstSet(node: Node): Ranges {
  switch (node.type) {
    case "chars":
      return node.set;
    case "assert":
    case "look":
      return [];
    case "group":
      return normalize(node.alt.flatMap((branch) => sequenceFirstSet(branch)));
    case "repeat":
      return firstSet(node.node);
  }
}

function sequenceFirstSet(nodes: ReadonlyArray<Node>): Ranges {
  const ranges: Array<readonly [number, number]> = [];
  for (const node of nodes) {
    ranges.push(...firstSet(node));
    if (!nullable(node)) break;
  }
  return normalize(ranges);
}

/** Every character the node can consume. */
function consumedSet(node: Node): Ranges {
  switch (node.type) {
    case "chars":
      return node.set;
    case "assert":
    case "look":
      return [];
    case "group":
      return normalize(node.alt.flatMap((branch) => branch.flatMap(consumedSet)));
    case "repeat":
      return consumedSet(node.node);
  }
}

// The spec's rules only cover unbounded quantifiers, yet bounded ones backtrack just as badly
// ((?:a?a?){30}b, (?:a|aa){1,40}). These rules treat every variable-length quantifier (max > min)
// as the spec treats unbounded ones; a few safe patterns are refused and can be written unrolled.
const isVariable = (node: Extract<Node, { type: "repeat" }>) => node.max > node.min;

function containsVariable(node: Node): boolean {
  switch (node.type) {
    case "chars":
    case "assert":
      return false;
    case "look":
    case "group":
      return node.alt.some((branch) => branch.some(containsVariable));
    case "repeat":
      return isVariable(node) || containsVariable(node.node);
  }
}

/** A group whose only content is one quantified atom counts as that atom. */
function unwrap(node: Node): Node {
  let current = node;
  while (current.type === "group" && current.alt.length === 1 && current.alt[0]!.length === 1) {
    current = current.alt[0]![0]!;
  }
  return current;
}

function variableAtom(node: Node): Extract<Node, { type: "repeat" }> | undefined {
  const atom = unwrap(node);
  return atom.type === "repeat" && isVariable(atom) ? atom : undefined;
}

const unsafe = (message: string): never => {
  throw new A2uiRegexError({
    message: `${message} Write the pattern so each character has one way to match.`,
  });
};

function checkSafety(alt: Alternation) {
  for (const branch of alt) {
    for (const node of branch) checkNode(node);
    // Rule 4: overlapping variable atoms with only empty-matching items between them.
    for (let i = 0; i < branch.length; i++) {
      const left = variableAtom(branch[i]!);
      if (left === undefined) continue;
      for (let j = i + 1; j < branch.length; j++) {
        const right = variableAtom(branch[j]!);
        if (right !== undefined && overlaps(consumedSet(left), firstSet(right))) {
          unsafe(
            "Two variable-length quantifiers over overlapping characters are adjacent (as in \\d+\\s*\\d+ or a?a?).",
          );
        }
        if (!nullable(branch[j]!)) break;
      }
    }
  }
}

function checkNode(node: Node) {
  switch (node.type) {
    case "chars":
    case "assert":
      return;
    case "look":
    case "group":
      checkSafety(node.alt);
      return;
    case "repeat": {
      if (node.max > 1 && containsVariable(node.node)) {
        unsafe(
          "A repeated group contains a variable-length quantifier (as in (a+)+ or (a{1,3}){2,5}).",
        );
      }
      const inner = unwrap(node.node);
      if (node.max > 1 && inner.type === "group" && inner.alt.length > 1) {
        const firsts = inner.alt.map((branch) => sequenceFirstSet(branch));
        for (let i = 0; i < firsts.length; i++) {
          for (let j = i + 1; j < firsts.length; j++) {
            if (overlaps(firsts[i]!, firsts[j]!)) {
              unsafe(
                "A quantifier repeats alternatives that can start with the same character (as in (a|ab)*).",
              );
            }
          }
        }
      }
      checkNode(node.node);
      return;
    }
  }
}

/** Parses and safety-checks a pattern, then compiles it. Throws `A2uiRegexError` when rejected. */
export function compileA2uiRegex(pattern: string): RegExp {
  const chars = Array.from(pattern);
  if (chars.length > A2UI_REGEX_MAX_PATTERN_LENGTH) {
    throw new A2uiRegexError({
      message: `Pattern is longer than ${A2UI_REGEX_MAX_PATTERN_LENGTH} code points.`,
    });
  }
  checkSafety(new Parser(chars).parse());
  try {
    return new RegExp(pattern, "u");
  } catch (cause) {
    throw new A2uiRegexError({
      message: cause instanceof Error ? cause.message : "Invalid pattern.",
    });
  }
}

const compiled = new Map<string, RegExp | A2uiRegexError>();
const MAX_CACHED_PATTERNS = 256;

/** Search semantics: valid when the pattern matches anywhere. Long values never match. */
export function testA2uiRegex(pattern: string, value: string): boolean {
  let regex = compiled.get(pattern);
  if (regex === undefined) {
    try {
      regex = compileA2uiRegex(pattern);
    } catch (error) {
      regex = isA2uiRegexError(error) ? error : new A2uiRegexError({ message: "Invalid pattern." });
    }
    if (compiled.size >= MAX_CACHED_PATTERNS) compiled.clear();
    compiled.set(pattern, regex);
  }
  if (isA2uiRegexError(regex)) throw regex;
  if (value.length > A2UI_REGEX_MAX_VALUE_LENGTH * 2) return false;
  if (Array.from(value).length > A2UI_REGEX_MAX_VALUE_LENGTH) return false;
  return regex.test(value);
}
