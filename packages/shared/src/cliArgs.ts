export interface ParsedCliArgs {
  readonly flags: Record<string, string | null>;
  readonly positionals: string[];
}

export interface ParseCliArgsOptions {
  readonly booleanFlags?: readonly string[];
  /** Flags that always take the next token as their value, even one starting with `--`. */
  readonly valueFlags?: readonly string[];
  /** Repeatable flags that take every token up to the next flag; values join with commas. */
  readonly listFlags?: readonly string[];
}

export function tokenizeCliArgs(args?: string): ReadonlyArray<string> {
  const input = args;
  if (!input) return [];

  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let quoted = false;

  for (let index = 0; index < input.length; index++) {
    const char = input[index];
    if (char === undefined) continue;

    if (quote) {
      if (char === quote) {
        quote = undefined;
        quoted = true;
      } else if (char === "\\" && quote === '"') {
        const next = input[index + 1];
        if (next !== undefined && ['"', "\\", "$", "`"].includes(next)) {
          current += next;
          index++;
        } else {
          current += char;
        }
      } else {
        current += char;
      }
      continue;
    }

    if (char === "'" || char === '"') {
      quote = char;
      quoted = true;
    } else if (/[ \t\n\r\f\v]/.test(char)) {
      if (current || quoted) {
        tokens.push(current);
        current = "";
        quoted = false;
      }
    } else if (char === "\\") {
      const next = input[index + 1];
      if (next !== undefined && /[\s'"]/.test(next)) {
        current += next;
        index++;
      } else {
        current += char;
      }
    } else {
      current += char;
    }
  }

  if (current || quoted) tokens.push(current);
  return tokens;
}

export function parseCliArgs(
  args: string | readonly string[],
  options?: ParseCliArgsOptions,
): ParsedCliArgs {
  const tokens = typeof args === "string" ? tokenizeCliArgs(args) : Array.from(args);
  const booleanSet = options?.booleanFlags ? new Set(options.booleanFlags) : undefined;
  const valueSet = options?.valueFlags ? new Set(options.valueFlags) : undefined;
  const listSet = options?.listFlags ? new Set(options.listFlags) : undefined;

  const flags: Record<string, string | null> = {};
  const setFlag = (name: string, value: string) => {
    if (!listSet?.has(name)) {
      flags[name] = value;
      return;
    }
    const earlier = flags[name];
    flags[name] = value === "" ? (earlier ?? "") : earlier ? `${earlier},${value}` : value;
  };
  const positionals: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;

    if (token === "--") {
      positionals.push(...tokens.slice(i + 1));
      break;
    }

    if (token.startsWith("--")) {
      const rest = token.slice(2);

      const eqIndex = rest.indexOf("=");
      if (eqIndex !== -1) {
        setFlag(rest.slice(0, eqIndex), rest.slice(eqIndex + 1));
        continue;
      }

      if (booleanSet?.has(rest)) {
        flags[rest] = null;
        continue;
      }

      const isList = listSet?.has(rest) ?? false;
      const next = tokens[i + 1];
      if (next !== undefined && (valueSet?.has(rest) || !next.startsWith(isList ? "-" : "--"))) {
        setFlag(rest, next);
        i++;
        while (isList && tokens[i + 1] !== undefined && !tokens[i + 1]!.startsWith("-")) {
          setFlag(rest, tokens[++i]!);
        }
      } else if (!isList || flags[rest] === undefined) {
        flags[rest] = null;
      }
    } else {
      positionals.push(token);
    }
  }

  return { flags, positionals };
}
