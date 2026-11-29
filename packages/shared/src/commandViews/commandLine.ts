import type { CommandInvocation } from "./types.ts";

const SHELLS = new Set(["sh", "bash", "zsh"]);
const SHELL_COMMAND_FLAGS = new Set(["-c", "-lc", "-cl"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const OPERATORS = new Set(["|", ";", "&", "<", ">", "(", ")", "`"]);
const JSON_VALUE_FLAGS = new Set(["-F", "--output", "-output", "--format", "-format"]);
const JSON_SWITCHES = new Set(["--json", "-json"]);
const FORMAT_FLAGS = new Set(["--format", "-format"]);
const SHAPING_FLAGS = new Set(["jq", "fields", "shape", "all", "items", "each"]);

/**
 * Splits one shell command into words, or returns null when running it would involve anything but
 * a single simple command: a pipe, list, redirection, subshell or substitution.
 */
function tokenize(command: string): string[] | null {
  const words: string[] = [];
  let word = "";
  let inWord = false;
  let index = 0;
  const endWord = () => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
  };

  while (index < command.length) {
    const char = command[index]!;
    if (char === " " || char === "\t") {
      endWord();
      index += 1;
    } else if (char === "\n" || char === "\r" || OPERATORS.has(char)) {
      return null;
    } else if (char === "#" && !inWord) {
      break;
    } else if (char === "'") {
      const close = command.indexOf("'", index + 1);
      if (close === -1) return null;
      word += command.slice(index + 1, close);
      inWord = true;
      index = close + 1;
    } else if (char === '"') {
      index += 1;
      let closed = false;
      while (index < command.length) {
        const inner = command[index]!;
        if (inner === '"') {
          closed = true;
          index += 1;
          break;
        }
        if (inner === "`" || (inner === "$" && command[index + 1] === "(")) return null;
        if (inner === "\\" && index + 1 < command.length) {
          const next = command[index + 1]!;
          word += '"\\$`\n'.includes(next) ? next : `\\${next}`;
          index += 2;
          continue;
        }
        word += inner;
        index += 1;
      }
      if (!closed) return null;
      inWord = true;
    } else if (char === "\\") {
      if (index + 1 >= command.length) return null;
      const next = command[index + 1]!;
      if (next !== "\n") {
        word += next;
        inWord = true;
      }
      index += 2;
    } else if (char === "$" && command[index + 1] === "(") {
      return null;
    } else {
      word += char;
      inWord = true;
      index += 1;
    }
  }
  endWord();
  return words;
}

function dropAssignments(words: string[]): string[] {
  let start = 0;
  while (start < words.length && ASSIGNMENT.test(words[start]!)) start += 1;
  return words.slice(start);
}

const basename = (program: string) => program.slice(program.lastIndexOf("/") + 1);

function flagName(arg: string): string | undefined {
  if (!arg.startsWith("-") || arg === "-" || arg === "--") return undefined;
  const equals = arg.indexOf("=");
  return equals === -1 ? arg : arg.slice(0, equals);
}

/** The value given to the first of `names`, as `-x value`, `--name value` or `--name=value`. */
export function optionValue(
  args: ReadonlyArray<string>,
  names: ReadonlyArray<string>,
): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--") return undefined;
    for (const name of names) {
      if (arg === name) return args[index + 1];
      if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1);
    }
  }
  return undefined;
}

/** The non-flag arguments, skipping the value after any flag in `valueFlags`. */
export function positionalArgs(
  args: ReadonlyArray<string>,
  valueFlags: ReadonlySet<string>,
): string[] {
  const positionals: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--") {
      positionals.push(...args.slice(index + 1));
      break;
    }
    if (flagName(arg) === undefined) positionals.push(arg);
    else if (valueFlags.has(arg)) index += 1;
  }
  return positionals;
}

function describeOutput(args: ReadonlyArray<string>): { asksForJson: boolean; shaped: boolean } {
  let asksForJson = false;
  let shaped = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    const name = flagName(arg);
    if (name === undefined) continue;
    if (JSON_SWITCHES.has(arg)) {
      asksForJson = true;
      continue;
    }
    if (SHAPING_FLAGS.has(name.replace(/^--?/, ""))) shaped = true;
    if (!JSON_VALUE_FLAGS.has(name)) continue;
    const value = name === arg ? args[index + 1] : arg.slice(name.length + 1);
    if (value?.toLowerCase() === "json") asksForJson = true;
    else if (FORMAT_FLAGS.has(name)) shaped = true;
  }
  return { asksForJson, shaped };
}

/**
 * Reduces a command line to one program invocation, after stripping a single `sh|bash|zsh -c`
 * wrapper, leading `VAR=value` assignments and the program's directory. Returns null for anything
 * compound or redirected, whose output is not one command's output.
 */
export function analyzeCommandLine(command: string): CommandInvocation | null {
  const outer = tokenize(command.trim());
  if (outer === null) return null;
  let words = dropAssignments(outer);
  const [shell, flag, script] = words;
  if (
    shell !== undefined &&
    SHELLS.has(basename(shell)) &&
    flag !== undefined &&
    SHELL_COMMAND_FLAGS.has(flag)
  ) {
    if (script === undefined || words.length !== 3) return null;
    const inner = tokenize(script.trim());
    if (inner === null) return null;
    words = dropAssignments(inner);
  }
  const [program, ...args] = words;
  if (program === undefined) return null;
  const name = basename(program);
  if (name === "") return null;
  return { program: name, args, ...describeOutput(args) };
}
