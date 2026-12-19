/**
 * Gitignore-syntax matching for `.ignore` files, which git cannot evaluate for us. Patterns come
 * from the repository, so each runs as an NFA over the path (O(pattern × path)): a backtracking
 * regex stalls for seconds on `a*a*a*…b`. Named classes use Git's ASCII byte classes.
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
  readonly basenameOnly: boolean;
  readonly prefix: string;
  readonly tokens: ReadonlyArray<Token>;
  readonly fast: ((relativePath: string) => boolean) | undefined;
  readonly negated: boolean;
  readonly folderOnly: boolean;
}

export type IgnoreDecision = "ignored" | "included";

// Git wildcards consume UTF-8 bytes, including inside character classes.
const globBytes = (value: string) => Buffer.from(value).toString("latin1");

const namedClasses = new Map<string, string>([
  ["alnum", "09AZaz"],
  ["alpha", "AZaz"],
  ["blank", "\t\t  "],
  ["cntrl", "\x00\x1f\x7f\x7f"],
  ["digit", "09"],
  ["graph", "!~"],
  ["lower", "az"],
  ["print", " ~"],
  ["punct", "!/:@[`{~"],
  ["space", "\t\n\r\r  "],
  ["upper", "AZ"],
  ["xdigit", "09AFaf"],
]);

function parseClass(chars: string, start: number) {
  let index = start + 1;
  const negated = chars[index] === "!" || chars[index] === "^";
  if (negated) index += 1;
  const ranges: string[] = [];
  // Each `[:` reads up to the next `]`, as in Git. Reusing that position keeps parsing linear.
  let close = -1;
  for (let first = true; index < chars.length; first = false) {
    let char = chars[index]!;
    if (char === "]" && !first)
      return { token: { type: "class", negated, ranges } as const, end: index };
    if (char === "[" && chars[index + 1] === ":") {
      if (close < index + 2) close = chars.indexOf("]", index + 2);
      if (close === -1) return undefined;
      if (close > index + 2 && chars[close - 1] === ":") {
        const named = namedClasses.get(chars.slice(index + 2, close - 1));
        if (!named) return undefined;
        ranges.push(...named);
        index = close + 1;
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
  // Trailing spaces are dropped unless escaped; `\\ ` escapes the backslash, not the space.
  while (line.endsWith(" ")) {
    let backslashes = 0;
    while (line[line.length - 2 - backslashes] === "\\") backslashes += 1;
    if (backslashes % 2 === 1) break;
    line = line.slice(0, -1);
  }
  if (line === "" || line.startsWith("#")) return undefined;
  const negated = line.startsWith("!");
  if (negated) line = line.slice(1);
  else if (line.startsWith("\\!") || line.startsWith("\\#")) line = line.slice(1);
  const folderOnly = line.endsWith("/") && !line.endsWith("\\/");
  if (folderOnly) line = line.slice(0, -1);
  if (line === "") return undefined;
  const anchored = line.slice(0, -1).includes("/");
  if (line.startsWith("/")) line = line.slice(1);

  const chars = globBytes(line);
  const tokens: Token[] = anchored ? [] : [{ type: "folders" }];
  // A `[` that never closes leaves every later `[` unclosed too, so one failed scan settles them
  // all; rescanning the suffix for each would make `[[[[…` quadratic.
  let classesClose = true;
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index]!;
    if (char === "*" && chars[index + 1] === "*") {
      const atSegmentStart = index === 0 || chars[index - 1] === "/";
      const next = chars[index + 2];
      if (atSegmentStart && next === "/") {
        tokens.push({ type: "folders" });
        index += 2;
        continue;
      }
      if (atSegmentStart && next === undefined) {
        tokens.push({ type: "any" });
        index += 1;
        continue;
      }
    }
    if (char === "*") tokens.push({ type: "star" });
    else if (char === "?") tokens.push({ type: "one" });
    else if (char === "[") {
      const parsed = classesClose ? parseClass(chars, index) : undefined;
      if (!parsed) classesClose = false;
      if (parsed) {
        tokens.push(parsed.token);
        index = parsed.end;
      } else tokens.push({ type: "char", char });
    } else if (char === "\\" && index + 1 < chars.length) {
      tokens.push({ type: "char", char: chars[++index]! });
    } else tokens.push({ type: "char", char });
  }
  const fast = compileFastMatcher(tokens);
  let prefix = "";
  if (!fast) {
    // Only leading ASCII literals compare identically before UTF-8 encoding.
    for (const token of tokens) {
      if (token.type !== "char" || token.char.charCodeAt(0) > 0x7f) break;
      prefix += token.char;
    }
  }
  // After the leading `folders`, no token of a slash-free rule can consume `/`, so it can only
  // match the last segment.
  const basenameOnly =
    !anchored && !line.includes("/") && !tokens.some((token) => token.type === "any");
  return { tokens, fast, prefix, negated, folderOnly, basenameOnly };
}

/**
 * States are token positions. A `folders` token that has consumed part of a segment is `~position`
 * instead: it may only finish after the next `/`, so an inner globstar never matches `xbar` as `bar`.
 */
function matches(tokens: ReadonlyArray<Token>, path: string): boolean {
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
      let path: string | undefined;
      let basename: string | undefined;
      for (let index = patterns.length - 1; index >= 0; index -= 1) {
        const pattern = patterns[index]!;
        if (pattern.folderOnly && !isFolder) continue;
        if (pattern.prefix && !relativePath.startsWith(pattern.prefix)) continue;
        const matched = pattern.fast
          ? pattern.fast(relativePath)
          : matches(
              pattern.tokens,
              pattern.basenameOnly
                ? (basename ??= globBytes(relativePath.slice(relativePath.lastIndexOf("/") + 1)))
                : (path ??= globBytes(relativePath)),
            );
        if (matched) return pattern.negated ? "included" : "ignored";
      }
      return undefined;
    },
  };
}
