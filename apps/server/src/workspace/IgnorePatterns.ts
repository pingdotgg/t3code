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
  readonly requiredLiteral: string;
  readonly tokens: ReadonlyArray<Token>;
  readonly fast: ((relativePath: string) => boolean) | undefined;
  readonly negated: boolean;
  readonly folderOnly: boolean;
}

export type IgnoreDecision = "ignored" | "included";

// Git wildcards consume UTF-8 bytes, including inside character classes.
export function globBytes(value: string) {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) > 0x7f) return Buffer.from(value).toString("latin1");
  }
  return value;
}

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

// A leading **/ can keep the matcher running through the entire path. Every match must
// contain each literal run. ASCII bytes occur verbatim even in a multibyte UTF-8 path.
function longestAsciiLiteral(tokens: ReadonlyArray<Token>): string {
  let longest = "";
  let run = "";
  for (const token of tokens) {
    if (token.type === "char" && token.char.charCodeAt(0) <= 0x7f) {
      run += token.char;
      if (run.length > longest.length) longest = run;
    } else {
      run = "";
    }
  }
  return longest;
}

function parseLine(rawLine: string): Pattern | undefined {
  let line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
  // Trailing spaces are dropped unless escaped; `\\ ` escapes the backslash, not the space.
  while (line.endsWith(" ") && !isTrailingCharacterEscaped(line)) {
    line = line.slice(0, -1);
  }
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
      if (!parsed) return undefined;
      tokens.push(parsed.token);
      index = parsed.end;
    } else if (char === "\\" && index + 1 < chars.length) {
      tokens.push({ type: "char", char: chars[++index]! });
    } else tokens.push({ type: "char", char });
  }
  const fast = compileFastMatcher(tokens);
  // After the leading `folders`, no token of a slash-free rule can consume `/`, so it can only
  // match the last segment.
  const basenameOnly =
    !anchored && !line.includes("/") && !tokens.some((token) => token.type === "any");
  const matchTokens = !fast && basenameOnly ? tokens.slice(1) : tokens;
  let prefix = "";
  if (!fast) {
    // Only leading ASCII literals compare identically before UTF-8 encoding.
    for (const token of matchTokens) {
      if (token.type !== "char" || token.char.charCodeAt(0) > 0x7f) break;
      prefix += token.char;
    }
  }
  const requiredLiteral =
    !fast && matchTokens[0]?.type === "folders" ? longestAsciiLiteral(matchTokens) : "";
  return { tokens: matchTokens, fast, prefix, requiredLiteral, negated, folderOnly, basenameOnly };
}

// `matches` is synchronous and per-call allocations regress against Sets; the 4,096-state cap
// (64 KiB) keeps oversized rules from pinning module memory.
const SPARSE_POOL_CAP = 4096;
const createSparsePool = (cap: number) =>
  [new Int32Array(cap), new Int32Array(cap), new Int32Array(cap), new Int32Array(cap)] as const;
let sparsePool: ReturnType<typeof createSparsePool> | undefined;

/**
 * States are token positions `0..tokens.length`. A `folders` token that has consumed part of a
 * segment uses `position + tokens.length + 1` instead: it may only finish after the next `/`, so
 * an inner globstar never matches `xbar` as `bar`.
 */
function matches(tokens: ReadonlyArray<Token>, path: string): boolean {
  const tokenCount = tokens.length;
  const folderOffset = tokenCount + 1;
  const needed = folderOffset * 2;
  let [currDense, currPos, nextDense, nextPos] =
    needed <= SPARSE_POOL_CAP
      ? (sparsePool ??= createSparsePool(SPARSE_POOL_CAP))
      : createSparsePool(needed);

  let currLen = 0;
  let nextLen = 0;
  const addNext = (position: number) => {
    // Wildcards also match nothing, so reaching one reaches the token after it.
    for (; position <= tokenCount; position += 1) {
      const existing = nextPos[position]!;
      if (existing < nextLen && nextDense[existing] === position) return;
      nextPos[position] = nextLen;
      nextDense[nextLen] = position;
      nextLen += 1;
      const type = tokens[position]?.type;
      if (type !== "star" && type !== "any" && type !== "folders") return;
    }
  };
  const swap = () => {
    const tmpDense = currDense;
    currDense = nextDense;
    nextDense = tmpDense;
    const tmpPos = currPos;
    currPos = nextPos;
    nextPos = tmpPos;
    currLen = nextLen;
  };

  addNext(0);
  swap();
  for (let pathIndex = 0; pathIndex < path.length; pathIndex += 1) {
    const char = path[pathIndex]!;
    nextLen = 0;
    for (let stateIndex = 0; stateIndex < currLen; stateIndex += 1) {
      const state = currDense[stateIndex]!;
      const position = state >= folderOffset ? state - folderOffset : state;
      const token = tokens[position];
      if (!token) continue;
      switch (token.type) {
        case "char":
          if (token.char === char) addNext(position + 1);
          break;
        case "one":
          if (char !== "/") addNext(position + 1);
          break;
        case "class": {
          let inRange = false;
          for (let index = 0; index < token.ranges.length && !inRange; index += 2) {
            inRange = token.ranges[index]! <= char && char <= token.ranges[index + 1]!;
          }
          if (char !== "/" && inRange !== token.negated) addNext(position + 1);
          break;
        }
        case "star":
          if (char !== "/") addNext(position);
          break;
        case "any":
          addNext(position);
          break;
        case "folders":
          if (char === "/") addNext(position);
          else {
            const folderState = position + folderOffset;
            const existing = nextPos[folderState]!;
            if (!(existing < nextLen && nextDense[existing] === folderState)) {
              nextPos[folderState] = nextLen;
              nextDense[nextLen] = folderState;
              nextLen += 1;
            }
          }
          break;
      }
    }
    if (nextLen === 0) return false;
    swap();
  }
  const acceptPos = currPos[tokenCount]!;
  return acceptPos < currLen && currDense[acceptPos] === tokenCount;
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
      let basenameStart: number | undefined;
      for (let index = patterns.length - 1; index >= 0; index -= 1) {
        const pattern = patterns[index]!;
        if (pattern.folderOnly && !isFolder) continue;
        if (pattern.prefix) {
          const start = pattern.basenameOnly
            ? (basenameStart ??= relativePath.lastIndexOf("/") + 1)
            : 0;
          if (!relativePath.startsWith(pattern.prefix, start)) continue;
        }
        if (pattern.requiredLiteral && !relativePath.includes(pattern.requiredLiteral)) continue;
        const matched = pattern.fast
          ? pattern.fast(relativePath)
          : matches(
              pattern.tokens,
              pattern.basenameOnly
                ? (basename ??= globBytes(
                    relativePath.slice((basenameStart ??= relativePath.lastIndexOf("/") + 1)),
                  ))
                : (path ??= globBytes(relativePath)),
            );
        if (matched) return pattern.negated ? "included" : "ignored";
      }
      return undefined;
    },
  };
}
