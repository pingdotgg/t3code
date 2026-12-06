const BARE_KEY = /[A-Za-z0-9_-]+/uy;
const KEY_ESCAPE = /\\(?:u([0-9A-Fa-f]{4})|U([0-9A-Fa-f]{8})|x([0-9A-Fa-f]{2})|[^])/gu;
const ASSIGNMENT = /[ \t]*=/uy;
// Where an unclosed string or array was meant to end is a guess, so any line that could assign
// the key counts.
const SQLITE_HOME_LINE = /^[ \t]*["']?sqlite_home["']?[ \t]*=/mu;

const unescapeKey = (key: string) =>
  key.replace(KEY_ESCAPE, (escape, ...hex: Array<string | undefined>) => {
    const code = Number.parseInt(hex[0] ?? hex[1] ?? hex[2] ?? "", 16);
    // Only an ASCII escape can spell part of the key.
    return code < 0x80 ? String.fromCharCode(code) : escape;
  });

const BASIC_ESCAPES: Record<string, string> = {
  b: "\b",
  t: "\t",
  n: "\n",
  f: "\f",
  r: "\r",
  e: "\u001b",
  '"': '"',
  "\\": "\\",
};
const VALUE_END = /[ \t]*(?:#[^\n]*)?(?:\r?\n|$)/uy;

/** A one-line string value starting at `start`, or undefined for anything Codex might read otherwise. */
const readPathValue = (config: string, start: number): string | undefined => {
  let index = start;
  while (config[index] === " " || config[index] === "\t") index++;
  const quote = config[index];
  if ((quote !== "'" && quote !== '"') || config.startsWith(quote.repeat(3), index))
    return undefined;
  let value = "";
  for (index++; index < config.length; index++) {
    const char = config[index] ?? "";
    if (char === "\n") return undefined;
    if (char === quote) break;
    if (char !== "\\" || quote === "'") {
      value += char;
      continue;
    }
    const escape = config[++index] ?? "";
    const hexLength = escape === "u" ? 4 : escape === "U" ? 8 : escape === "x" ? 2 : 0;
    if (hexLength > 0) {
      const hex = config.slice(index + 1, index + 1 + hexLength);
      const code = Number.parseInt(hex, 16);
      const valid = /^[0-9A-Fa-f]+$/u.test(hex) && hex.length === hexLength;
      if (!valid || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return undefined;
      value += String.fromCodePoint(code);
      index += hexLength;
    } else if (escape in BASIC_ESCAPES) value += BASIC_ESCAPES[escape];
    else return undefined;
  }
  if (config[index] !== quote) return undefined;
  VALUE_END.lastIndex = index + 1;
  return VALUE_END.test(config) ? value : undefined;
};

/**
 * Whether a Codex config.toml sets `sqlite_home`, and to what. Codex reads it from the root table
 * only, so a table's key of that name, such as an MCP server's environment variable, and the text
 * of a string or a comment are not the setting. The value is known only for a one-line string in
 * a file Codex can parse.
 */
export const codexConfigSqliteHome = (
  config: string,
): { readonly value: string | undefined } | undefined => {
  let unclosed = false;
  const values: Array<string | undefined> = [];

  /** The index after the string that opens at `start`. */
  const stringEnd = (start: number) => {
    const quote = config[start] ?? "";
    const closing = config.startsWith(quote.repeat(3), start) ? quote.repeat(3) : quote;
    for (let index = start + closing.length; index < config.length; index++) {
      const char = config[index];
      if (char === "\n" && closing.length === 1) break;
      if (char === "\\" && quote === '"' && config[index + 1] !== "\n") index++;
      else if (config.startsWith(closing, index)) {
        index += closing.length;
        // A multi-line string may end in up to two quotes of its own.
        for (let extra = 0; closing.length === 3 && extra < 2 && config[index] === quote; extra++) {
          index++;
        }
        return index;
      }
    }
    unclosed = true;
    return config.length;
  };

  let index = 0;
  while (index < config.length) {
    const char = config[index] ?? "";
    // `\s` covers the byte order mark a Windows editor may write.
    if (/\s/u.test(char)) {
      index++;
      continue;
    }
    // Nothing after the first table header belongs to the root table.
    if (char === "[") break;
    if (char !== "#") {
      let key: string | undefined;
      if (char === '"' || char === "'") {
        const end = stringEnd(index);
        key = config.slice(index + 1, end - 1);
        if (char === '"') key = unescapeKey(key);
        index = end;
      } else {
        BARE_KEY.lastIndex = index;
        key = BARE_KEY.exec(config)?.[0];
        index += key?.length ?? 0;
      }
      ASSIGNMENT.lastIndex = index;
      // `sqlite_home.x` is a table, which Codex does not read as a path.
      if (key === "sqlite_home" && ASSIGNMENT.test(config)) {
        values.push(readPathValue(config, ASSIGNMENT.lastIndex));
      }
    }
    // A value ends at the first newline outside its strings, arrays and inline tables.
    let depth = 0;
    for (; index < config.length; index++) {
      const valueChar = config[index];
      if (valueChar === "\n" && depth <= 0) break;
      if (valueChar === "#") {
        const lineEnd = config.indexOf("\n", index);
        index = (lineEnd < 0 ? config.length : lineEnd) - 1;
      } else if (valueChar === '"' || valueChar === "'") index = stringEnd(index) - 1;
      else if (valueChar === "[" || valueChar === "{") depth++;
      else if (valueChar === "]" || valueChar === "}") depth--;
    }
    if (depth > 0) unclosed = true;
  }
  if (unclosed) return SQLITE_HOME_LINE.test(config) ? { value: undefined } : undefined;
  if (values.length === 0) return undefined;
  // Codex drops a config that sets one key twice.
  return { value: values.length === 1 ? values[0] : undefined };
};

export const codexConfigSetsSqliteHome = (config: string): boolean =>
  codexConfigSqliteHome(config) !== undefined;
