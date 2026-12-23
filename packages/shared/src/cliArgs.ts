import { Platform } from "./HostProcess.ts";

export interface ParsedCliArgs {
  readonly flags: Record<string, string | null>;
  readonly positionals: string[];
}

export interface ParseCliArgsOptions {
  readonly booleanFlags?: readonly string[];
  /** Flags that always take the next token as their value, even one starting with `--`. */
  readonly valueFlags?: readonly string[];
}

// Inside double quotes `\\` is normally an escaped backslash. Windows UNC
// (`\\server\share`), extended-length (`\\?\C:\`), and device (`\\.\COM1`)
// values start with two literal backslashes. Require a possible server name and
// a non-empty segment, not an escape, so text such as `\\d+\w` or `\\d\$` is unchanged.
const quotedWindowsPathPrefix = /^\\\\(?:\?|[\p{L}\p{N}_.$@-]+)\\[^\\\s"'$`]/u;

function startsQuotedWindowsPath(input: string, index: number, current: string): boolean {
  if (input[index + 1] !== "\\") return false;
  // Rejects most text without rescanning a long token.
  if (input[index - 1] !== '"' && input[index - 1] !== "=") return false;
  if (!quotedWindowsPathPrefix.test(input.slice(index))) return false;
  // An equals sign after whitespace is prose, not `--flag=` or `key=`.
  return current === "" || (current.endsWith("=") && !/\s/u.test(current));
}

export function tokenizeCliArgs(
  args?: string,
  platform: NodeJS.Platform = Platform.defaultValue(),
): ReadonlyArray<string> {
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
        if (platform === "win32" && startsQuotedWindowsPath(input, index, current)) {
          current += "\\\\";
          index++;
        } else if (next !== undefined && ['"', "\\", "$", "`"].includes(next)) {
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

  const flags: Record<string, string | null> = {};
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
        flags[rest.slice(0, eqIndex)] = rest.slice(eqIndex + 1);
        continue;
      }

      if (booleanSet?.has(rest)) {
        flags[rest] = null;
        continue;
      }

      const next = tokens[i + 1];
      if (next !== undefined && (valueSet?.has(rest) || !next.startsWith("--"))) {
        flags[rest] = next;
        i++;
      } else {
        flags[rest] = null;
      }
    } else {
      positionals.push(token);
    }
  }

  return { flags, positionals };
}
