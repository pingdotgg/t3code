/**
 * Gitignore-syntax matching for `.ignore` files, which git cannot evaluate for us. Patterns come
 * from the repository, so each runs as an NFA over the path (O(pattern × path)): a backtracking
 * regex stalls for seconds on `a*a*a*…b`. Character classes use Git's ASCII ranges.
 */

type Token =
  | { readonly type: "char"; readonly char: string }
  | { readonly type: "one" }
  | { readonly type: "class"; readonly negated: boolean; readonly ranges: ReadonlyArray<string> }
  | { readonly type: "star" }
  | { readonly type: "any" }
  /** A leading or inner `**` segment: nothing, or anything ending in `/`. */
  | { readonly type: "folders" };

interface Pattern {
  readonly tokens: ReadonlyArray<Token>;
  readonly fast: ((relativePath: string) => boolean) | undefined;
  readonly negated: boolean;
  readonly folderOnly: boolean;
}

export type IgnoreDecision = "ignored" | "included";

const posixClasses: Readonly<Record<string, ReadonlyArray<string>>> = {
  alnum: ["0", "9", "A", "Z", "a", "z"],
  alpha: ["A", "Z", "a", "z"],
  blank: ["\t", "\t", " ", " "],
  cntrl: ["\x00", "\x1f", "\x7f", "\x7f"],
  digit: ["0", "9"],
  graph: ["!", "~"],
  lower: ["a", "z"],
  print: [" ", "~"],
  punct: ["!", "/", ":", "@", "[", "`", "{", "~"],
  space: ["\t", "\n", "\r", "\r", " ", " "],
  upper: ["A", "Z"],
  xdigit: ["0", "9", "A", "F", "a", "f"],
};

const utf8 = new TextEncoder();

// Git wildcards consume UTF-8 bytes, including inside character classes.
const globBytes = (value: string) =>
  Array.from(utf8.encode(value), (byte) => String.fromCharCode(byte));

function parseClass(chars: ReadonlyArray<string>, start: number) {
  let index = start + 1;
  const negated = chars[index] === "!" || chars[index] === "^";
  if (negated) index += 1;
  const ranges: string[] = [];
  let closing = -1;
  for (let first = true; index < chars.length; first = false) {
    let char = chars[index]!;
    if (char === "]" && !first)
      return { token: { type: "class", negated, ranges } as const, end: index };
    if (char === "[" && chars[index + 1] === ":") {
      // Reuse the next closing bracket so nested malformed names cannot cause quadratic scans.
      if (closing < index) closing = chars.indexOf("]", index + 2);
      if (closing === -1) return undefined;
      if (chars[closing - 1] === ":") {
        const name = chars.slice(index + 2, closing - 1).join("");
        const named = Object.hasOwn(posixClasses, name) ? posixClasses[name] : undefined;
        if (!named) return { invalid: true as const };
        ranges.push(...named);
        index = closing + 1;
        continue;
      }
    }
    if (char === "\\" && index + 1 < chars.length) char = chars[++index]!;
    if (chars[index + 1] === "-" && index + 2 < chars.length && chars[index + 2] !== "]") {
      let last = chars[index + 2]!;
      index += 2;
      if (last === "\\" && index + 1 < chars.length) last = chars[++index]!;
      ranges.push(char, last);
    } else {
      ranges.push(char, char);
    }
    index += 1;
  }
  return undefined;
}

function isTrailingCharacterEscaped(line: string): boolean {
  let backslashes = 0;
  while (line[line.length - 2 - backslashes] === "\\") backslashes += 1;
  return backslashes % 2 === 1;
}

// ASCII-only `literal`, `**/literal` and `*suffix` rules compare the same on UTF-16 and UTF-8,
// so they can skip encoding the path.
function compileFastMatcher(tokens: ReadonlyArray<Token>) {
  const start = tokens[0]?.type === "folders" ? (tokens[1]?.type === "star" ? 2 : 1) : 0;
  let literal = "";
  for (const token of tokens.slice(start)) {
    if (token.type !== "char" || token.char.charCodeAt(0) > 0x7f) return undefined;
    literal += token.char;
  }
  if (start === 0) return (rel: string) => rel === literal;
  if (start === 2)
    return literal && !literal.includes("/") ? (rel: string) => rel.endsWith(literal) : undefined;
  const suffix = `/${literal}`;
  return (rel: string) => rel === literal || rel.endsWith(suffix);
}

function parseLine(rawLine: string): Pattern | undefined {
  let line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
  // Trailing spaces are dropped unless escaped.
  let end = line.length;
  while (line[end - 1] === " ") {
    let escapeStart = end - 1;
    while (escapeStart > 0 && line[escapeStart - 1] === "\\") escapeStart -= 1;
    if ((end - 1 - escapeStart) % 2 === 1) break;
    end -= 1;
  }
  line = line.slice(0, end);
  if (line === "" || line.startsWith("#")) return undefined;
  const negated = line.startsWith("!");
  if (negated) line = line.slice(1);
  else if (line.startsWith("\\!") || line.startsWith("\\#")) line = line.slice(1);
  const folderOnly = line.endsWith("/") && !isTrailingCharacterEscaped(line);
  if (folderOnly) line = line.slice(0, -1);
  if (line === "") return undefined;
  const anchored = line.slice(0, -1).includes("/");
  if (line.startsWith("/")) line = line.slice(1);

  const chars = globBytes(line);
  const tokens: Token[] = anchored ? [] : [{ type: "folders" }];
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index]!;
    if (char === "*" && chars[index + 1] === "*" && (index === 0 || chars[index - 1] === "/")) {
      let end = index + 2;
      while (chars[end] === "*") end += 1;
      const next = chars[end];
      if (next === "/") {
        tokens.push({ type: "folders" });
        index = end;
        continue;
      }
      if (next === undefined) {
        tokens.push({ type: "any" });
        index = end - 1;
        continue;
      }
    }
    if (char === "*") tokens.push({ type: "star" });
    else if (char === "?") tokens.push({ type: "one" });
    else if (char === "[") {
      const parsed = parseClass(chars, index);
      if (!parsed || "invalid" in parsed) return undefined;
      tokens.push(parsed.token);
      index = parsed.end;
    } else if (char === "\\") {
      if (index + 1 === chars.length) return undefined;
      tokens.push({ type: "char", char: chars[++index]! });
    } else tokens.push({ type: "char", char });
  }
  return { tokens, fast: compileFastMatcher(tokens), negated, folderOnly };
}

/**
 * States are token positions. A `folders` token that has consumed part of a segment is `~position`
 * instead: it may only finish after the next `/`, so an inner globstar never matches `xbar` as `bar`.
 */
function matches(tokens: ReadonlyArray<Token>, path: ReadonlyArray<string>): boolean {
  let states = new Set<number>();
  const add = (set: Set<number>, position: number) => {
    // Wildcards also match nothing, so reaching one reaches the token after it.
    for (; position <= tokens.length && !set.has(position); position += 1) {
      set.add(position);
      const type = tokens[position]?.type;
      if (type !== "star" && type !== "any" && type !== "folders") return;
    }
  };
  add(states, 0);
  for (const char of path) {
    const next = new Set<number>();
    for (const state of states) {
      const position = state < 0 ? ~state : state;
      const token = tokens[position];
      if (!token) continue;
      switch (token.type) {
        case "char":
          if (token.char === char) add(next, position + 1);
          break;
        case "one":
          if (char !== "/") add(next, position + 1);
          break;
        case "class": {
          let inRange = false;
          for (let index = 0; index < token.ranges.length && !inRange; index += 2) {
            inRange = token.ranges[index]! <= char && char <= token.ranges[index + 1]!;
          }
          if (char !== "/" && inRange !== token.negated) add(next, position + 1);
          break;
        }
        case "star":
          if (char !== "/") add(next, position);
          break;
        case "any":
          add(next, position);
          break;
        case "folders":
          if (char === "/") add(next, position);
          else next.add(~position);
          break;
      }
    }
    if (next.size === 0) return false;
    states = next;
  }
  return states.has(tokens.length);
}

export interface IgnoreFile {
  /** The last pattern that matches decides; `undefined` when none does. */
  readonly decide: (relativePath: string, isFolder: boolean) => IgnoreDecision | undefined;
}

export function parseIgnoreFile(contents: string): IgnoreFile {
  const patterns = contents.split("\n").flatMap((line) => parseLine(line) ?? []);
  return {
    decide: (relativePath, isFolder) => {
      let path: ReadonlyArray<string> | undefined;
      for (let index = patterns.length - 1; index >= 0; index -= 1) {
        const pattern = patterns[index]!;
        if (pattern.folderOnly && !isFolder) continue;
        const matched = pattern.fast
          ? pattern.fast(relativePath)
          : matches(pattern.tokens, (path ??= globBytes(relativePath)));
        if (matched) return pattern.negated ? "included" : "ignored";
      }
      return undefined;
    },
  };
}
