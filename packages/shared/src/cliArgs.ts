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

// Claude, Codex and Pi flags whose value is a path. Other values can be free text,
// where a regex such as `\\bTODO\b` looks the same as a network share.
const pathFlags = [
  "--add-dir",
  "--agent-dir",
  "--agents",
  "--append-system-prompt-file",
  "--cloud-skills-snapshot",
  "--debug-file",
  "--extension",
  "-e",
  "--mcp-config",
  "--plugin-dir",
  "--prompt-template",
  "--session-dir",
  "--settings",
  "--skill",
  "--system-prompt-file",
  "--theme",
  "--ws-shared-secret-file",
  "--ws-token-file",
];

// Inside double quotes `\\` is normally an escaped backslash. Windows UNC
// (`\\server\share`), extended-length (`\\?\C:\`), and device (`\\.\COM1`)
// paths start with two literal backslashes. Require a non-empty segment after
// the separator so an escaped path such as `\\\\server\\share` is unchanged.
const quotedWindowsPathPrefix = /^\\\\[^\\\s"']+\\[^\\\s"']/u;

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
  let lastFlag = "";

  for (let index = 0; index < input.length; index++) {
    const char = input[index];
    if (char === undefined) continue;

    if (quote) {
      if (char === quote) {
        quote = undefined;
        quoted = true;
      } else if (char === "\\" && quote === '"') {
        const next = input[index + 1];
        if (
          platform === "win32" &&
          next === "\\" &&
          pathFlags.some((flag) => (current === "" ? lastFlag === flag : current === `${flag}=`)) &&
          quotedWindowsPathPrefix.test(input.slice(index))
        ) {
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
        if (current.startsWith("-")) lastFlag = current;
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
