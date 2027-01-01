import { builtInSourceControlDefinitions } from "@t3tools/source-control-definitions/registry";
export const sourceControlDefinitions = builtInSourceControlDefinitions;

/** A host CLI command that merges or closes a change request, such as `gh pr merge`. */
export const isChangeRequestCloseCommand = (command: string) =>
  sourceControlDefinitions.definitions.some(
    (definition) => definition.changeRequestCloseCommand?.test(command) === true,
  );

// A whole word that names one, so a number inside `--subject "Release 20"` does not. Of the
// hosts' close commands only Azure's selects one with a flag, so `--subject=2026` and
// `--body=<pull request URL>` are option text.
const NAMED_CHANGE_REQUEST = /^(?:--id=)?#?(\d+)$|^(?!-)\S*\/(?:pulls?|merge_requests)\/(\d+)\/?$/u;
const FALSE_FLAG_VALUE = /^(?:false|0|f|no|n|off)$/iu;
const BOOLEAN_FLAG_VALUE = /^(?:true|false|1|0|t|f|yes|no|y|n|on|off)$/iu;
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u;

const POSIX_SHELL_NAMES = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash", "mksh"]);
const SHELL_NAMES = new Set([...POSIX_SHELL_NAMES, "fish", "csh", "tcsh"]);
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const SHELL_VALUE_FLAGS = new Set(["-o", "+o", "-O", "+O", "--rcfile", "--init-file"]);
const COMMAND_KEYWORDS = new Set([
  "{",
  "!",
  "if",
  "then",
  "elif",
  "else",
  "while",
  "until",
  "do",
  "coproc",
  "builtin",
]);

interface PrefixSpec {
  readonly valueFlags: ReadonlySet<string>;
  readonly valueShortFlags?: ReadonlySet<string>;
  readonly optionalValueShortFlags?: ReadonlySet<string>;
  readonly allowEnvAssignments?: boolean;
  readonly positionalCount?: number;
  readonly abortFlags?: ReadonlySet<string>;
  readonly abortShortFlags?: ReadonlySet<string>;
  readonly consumesStdin?: boolean;
  readonly pathQualified?: boolean;
}

const PREFIX_SPECS: ReadonlyMap<string, PrefixSpec> = new Map<string, PrefixSpec>([
  ["command", { valueFlags: new Set(), abortShortFlags: new Set(["v", "V"]) }],
  [
    "env",
    {
      valueFlags: new Set([
        "-u",
        "--unset",
        "-C",
        "--chdir",
        "-P",
        "-S",
        "--split-string",
        "-a",
        "--argv0",
        "--default-signal",
        "--ignore-signal",
        "--block-signal",
      ]),
      valueShortFlags: new Set(["u", "C", "P", "S", "a"]),
      allowEnvAssignments: true,
      pathQualified: true,
    },
  ],
  [
    "sudo",
    {
      valueFlags: new Set([
        "-u",
        "--user",
        "-g",
        "--group",
        "-C",
        "--close-from",
        "-p",
        "--prompt",
        "-h",
        "--host",
        "-r",
        "--role",
        "-t",
        "--type",
        "-T",
        "--command-timeout",
        "-D",
        "--chdir",
        "-R",
        "--chroot",
        "-U",
        "--other-user",
      ]),
      valueShortFlags: new Set(["u", "g", "C", "p", "h", "r", "t", "T", "D", "R", "U"]),
      allowEnvAssignments: true,
      pathQualified: true,
    },
  ],
  [
    "timeout",
    {
      valueFlags: new Set(["-k", "--kill-after", "-s", "--signal"]),
      valueShortFlags: new Set(["k", "s"]),
      positionalCount: 1,
      pathQualified: true,
    },
  ],
  [
    "nice",
    {
      valueFlags: new Set(["-n", "--adjustment"]),
      valueShortFlags: new Set(["n"]),
      pathQualified: true,
    },
  ],
  [
    "time",
    {
      valueFlags: new Set(["-f", "--format", "-o", "--output"]),
      valueShortFlags: new Set(["f", "o"]),
      pathQualified: true,
    },
  ],
  [
    "exec",
    {
      valueFlags: new Set(["-a"]),
      valueShortFlags: new Set(["a"]),
    },
  ],
  [
    "nohup",
    {
      valueFlags: new Set(),
      pathQualified: true,
    },
  ],
  [
    "setsid",
    {
      valueFlags: new Set(),
      pathQualified: true,
    },
  ],
  [
    "stdbuf",
    {
      valueFlags: new Set(["-i", "--input", "-o", "--output", "-e", "--error"]),
      valueShortFlags: new Set(["i", "o", "e"]),
      pathQualified: true,
    },
  ],
  [
    "xargs",
    {
      valueFlags: new Set([
        "-a",
        "--arg-file",
        "-d",
        "--delimiter",
        "-E",
        "-I",
        "-J",
        "-L",
        "-n",
        "--max-args",
        "-P",
        "--max-procs",
        "-R",
        "-S",
        "-s",
        "--max-chars",
        "--process-slot-var",
      ]),
      valueShortFlags: new Set(["a", "d", "E", "I", "J", "L", "n", "P", "R", "S", "s"]),
      optionalValueShortFlags: new Set(["e", "i", "l"]),
      abortFlags: new Set(["--help", "--version"]),
      consumesStdin: true,
      pathQualified: true,
    },
  ],
]);

const MAX_PARSE_DEPTH = 16;

const ANCHORED_CLOSE_COMMANDS = sourceControlDefinitions.definitions.flatMap((definition) =>
  definition.changeRequestCloseCommand === undefined
    ? []
    : [
        {
          kind: definition.kind,
          anchored: new RegExp(
            `^(?:${definition.changeRequestCloseCommand.source})`,
            definition.changeRequestCloseCommand.flags,
          ),
        },
      ],
);

const GITHUB_VALUE_LONG_FLAGS = new Set([
  "--author-email",
  "--body",
  "--body-file",
  "--comment",
  "--match-head-commit",
  "--repo",
  "--subject",
]);
const GITHUB_VALUE_SHORT_FLAGS = new Set(["A", "b", "c", "F", "R", "t"]);

const GITLAB_VALUE_LONG_FLAGS = new Set(["--message", "--repo", "--sha", "--squash-message"]);
const GITLAB_VALUE_SHORT_FLAGS = new Set(["m", "R"]);

const AZURE_VALUE_LONG_FLAGS = new Set([
  "--bypass-policy-reason",
  "--description",
  "--id",
  "--merge-commit-message",
  "--org",
  "--organization",
  "--output",
  "--project",
  "--query",
  "--repository",
  "--source-branch",
  "--status",
  "--subscription",
  "--target-branch",
  "--title",
]);
const AZURE_VALUE_SHORT_FLAGS = new Set(["d", "o", "p", "r", "s", "t"]);

const VALUE_FLAGS_BY_KIND: ReadonlyMap<
  string,
  {
    readonly long: ReadonlySet<string>;
    readonly short: ReadonlySet<string>;
  }
> = new Map([
  ["github", { long: GITHUB_VALUE_LONG_FLAGS, short: GITHUB_VALUE_SHORT_FLAGS }],
  ["gitlab", { long: GITLAB_VALUE_LONG_FLAGS, short: GITLAB_VALUE_SHORT_FLAGS }],
]);

interface PendingHeredoc {
  readonly delimiter: string;
  readonly stripTabs: boolean;
  readonly quoted: boolean;
  executeAsShell: boolean;
}

type CaseState = "expect_word" | "expect_in" | "pattern_start" | "pattern" | "body";

interface CaseFrame {
  state: CaseState;
  patternParens: number;
}

const isDigit = (ch: string | undefined): boolean => ch !== undefined && ch >= "0" && ch <= "9";

const skipHorizontalSpace = (source: string, index: number, end: number): number => {
  let i = index;
  while (i < end) {
    const ch = source[i];
    if (ch === " " || ch === "\t" || ch === "\r") i += 1;
    else if (ch === "\\" && source[i + 1] === "\n") i += 2;
    else break;
  }
  return i;
};

const isWordDelimiter = (source: string, index: number): boolean => {
  const ch = source[index];
  if (ch === undefined) return true;
  if (ch === "<" || ch === ">") return source[index + 1] !== "(";
  return /[\s;&|()]/u.test(ch);
};

/**
 * Consumes a redirection operator at `index`, including any unquoted POSIX `IO_NUMBER`
 * file-descriptor prefix immediately preceding `<` or `>` (such as `2>&1`, `10>&-`, or
 * `19>/dev/null`). Quoted or whitespace-separated numbers (`"4880">/dev/null`, `4880 >/dev/null`)
 * stay regular word operands.
 */
const consumeRedirectionOperator = (
  source: string,
  index: number,
  end: number,
):
  | {
      readonly nextIndex: number;
      readonly heredoc?: "normal" | "strip-tabs";
      readonly affectsStdin: boolean;
    }
  | undefined => {
  let i = index;
  let fd: number | undefined;
  if (isDigit(source[i])) {
    let digitsEnd = i;
    while (digitsEnd < end && isDigit(source[digitsEnd])) digitsEnd += 1;
    const op = source[digitsEnd];
    const opNext = source[digitsEnd + 1];
    if ((op === "<" || op === ">") && opNext !== "(") {
      fd = Number(source.slice(i, digitsEnd));
      i = digitsEnd;
    }
  }
  const ch = source[i];
  const next = source[i + 1];
  if (ch === "&" && next === ">") {
    return { nextIndex: source[i + 2] === ">" ? i + 3 : i + 2, affectsStdin: false };
  }
  if (ch === "<" && next !== "(") {
    const affectsStdin = fd === undefined || fd === 0;
    if (next === "<") {
      if (source[i + 2] === "-") {
        return { nextIndex: i + 3, heredoc: "strip-tabs", affectsStdin };
      }
      if (source[i + 2] === "<") return { nextIndex: i + 3, affectsStdin };
      return { nextIndex: i + 2, heredoc: "normal", affectsStdin };
    }
    return { nextIndex: next === "&" || next === ">" ? i + 2 : i + 1, affectsStdin };
  }
  if (ch === ">" && next !== "(") {
    return {
      nextIndex: next === ">" || next === "&" || next === "|" ? i + 2 : i + 1,
      affectsStdin: fd === 0,
    };
  }
  return undefined;
};

const commandBasename = (word: string): string => {
  const slash = Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\"));
  const base = slash === -1 ? word : word.slice(slash + 1);
  return /\.(?:exe|cmd|bat)$/iu.test(base) ? base.slice(0, -4).toLowerCase() : base;
};

const shortClusterConsumesNext = (
  word: string,
  valueShortFlags: ReadonlySet<string>,
  optionalValueShortFlags?: ReadonlySet<string>,
): boolean => {
  if (!/^-[A-Za-z0-9]/u.test(word)) return false;
  const body = word.slice(1);
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === undefined || ch === "=") return false;
    if (optionalValueShortFlags?.has(ch) === true) return false;
    if (valueShortFlags.has(ch)) return i === body.length - 1;
  }
  return false;
};

const hasAbortShortFlag = (
  word: string,
  abortShortFlags: ReadonlySet<string> | undefined,
): boolean => {
  if (abortShortFlags === undefined || !/^-[A-Za-z]+$/u.test(word)) return false;
  for (let i = 1; i < word.length; i += 1) {
    const ch = word[i];
    if (ch !== undefined && abortShortFlags.has(ch)) return true;
  }
  return false;
};

const ENV_SPLIT_ESCAPES: ReadonlyMap<string, string> = new Map([
  ["\\", "\\"],
  ["'", "'"],
  ['"', '"'],
  ["$", "$"],
  ["#", "#"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
  ["v", "\v"],
]);

/** Splits a GNU/BSD `env -S` / `--split-string` payload into argv words. */
const splitEnvString = (raw: string): Array<string> => {
  const tokens: Array<string> = [];
  let token = "";
  let hasToken = false;
  const pushToken = () => {
    if (hasToken) {
      tokens.push(token);
      token = "";
      hasToken = false;
    }
  };
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === undefined) break;
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\v" || ch === "\f") {
      pushToken();
      i += 1;
      continue;
    }
    if (ch === "#" && !hasToken) break;
    if (ch === "'") {
      hasToken = true;
      i += 1;
      while (i < raw.length && raw[i] !== "'") {
        if (raw[i] === "\\" && (raw[i + 1] === "'" || raw[i + 1] === "\\")) {
          token += raw[i + 1] ?? "";
          i += 2;
        } else {
          token += raw[i] ?? "";
          i += 1;
        }
      }
      if (raw[i] === "'") i += 1;
      continue;
    }
    if (ch === '"') {
      hasToken = true;
      i += 1;
      while (i < raw.length && raw[i] !== '"') {
        const inner = raw[i];
        if (inner === "\\" && i + 1 < raw.length) {
          const next = raw[i + 1] ?? "";
          token += next === "_" ? " " : (ENV_SPLIT_ESCAPES.get(next) ?? `\\${next}`);
          i += 2;
        } else if (inner === "$" && raw[i + 1] === "{") {
          const close = raw.indexOf("}", i + 2);
          token += "\0";
          i = close === -1 ? raw.length : close + 1;
        } else {
          token += inner ?? "";
          i += 1;
        }
      }
      if (raw[i] === '"') i += 1;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 >= raw.length) break;
      const next = raw[i + 1] ?? "";
      if (next === "c") {
        pushToken();
        break;
      }
      if (next === "_") {
        pushToken();
        i += 2;
        continue;
      }
      hasToken = true;
      token += ENV_SPLIT_ESCAPES.get(next) ?? next;
      i += 2;
      continue;
    }
    if (ch === "$" && raw[i + 1] === "{") {
      const close = raw.indexOf("}", i + 2);
      hasToken = true;
      token += "\0";
      i = close === -1 ? raw.length : close + 1;
      continue;
    }
    hasToken = true;
    token += ch;
    i += 1;
  }
  pushToken();
  return tokens;
};

const extractEnvSplitString = (
  flag: string,
  nextWord: string | undefined,
  valueShortFlags: ReadonlySet<string>,
): { readonly payload: string; readonly consumed: number } | undefined => {
  if (flag === "--split-string") {
    return nextWord !== undefined
      ? { payload: nextWord, consumed: 2 }
      : { payload: "", consumed: 1 };
  }
  if (flag.startsWith("--split-string=")) {
    return { payload: flag.slice("--split-string=".length), consumed: 1 };
  }
  if (!/^-[A-Za-z]/u.test(flag)) return undefined;
  for (let i = 1; i < flag.length; i += 1) {
    const ch = flag[i];
    if (ch === undefined || ch === "=") break;
    if (ch === "S") {
      if (i === flag.length - 1) {
        return nextWord !== undefined
          ? { payload: nextWord, consumed: 2 }
          : { payload: "", consumed: 1 };
      }
      return { payload: flag.slice(i + 1), consumed: 1 };
    }
    if (valueShortFlags.has(ch)) break;
  }
  return undefined;
};

const stripCommandPrefixes = (
  initialWords: ReadonlyArray<string>,
): { readonly words: ReadonlyArray<string>; readonly consumesStdin: boolean } => {
  let words = initialWords;
  let i = 0;
  let envSplits = 0;
  let consumesStdin = false;
  while (i < words.length) {
    const word = words[i];
    if (word === undefined) break;
    if (ENV_ASSIGNMENT.test(word) || COMMAND_KEYWORDS.has(word)) {
      i += 1;
      continue;
    }
    const base = commandBasename(word);
    const directSpec = PREFIX_SPECS.get(word);
    const baseSpec = base !== word ? PREFIX_SPECS.get(base) : undefined;
    const spec = directSpec ?? (baseSpec?.pathQualified === true ? baseSpec : undefined);
    if (spec === undefined) break;
    const isEnv = base === "env";
    const prefixStart = i;
    i += 1;
    let aborted = false;
    while (i < words.length) {
      const flag = words[i] ?? "";
      if (flag === "--") {
        i += 1;
        break;
      }
      if (spec.abortFlags?.has(flag) === true || hasAbortShortFlag(flag, spec.abortShortFlags)) {
        aborted = true;
        break;
      }
      if (isEnv && envSplits < MAX_PARSE_DEPTH) {
        const splitArg = extractEnvSplitString(
          flag,
          words[i + 1],
          spec.valueShortFlags ?? EMPTY_STRING_SET,
        );
        if (splitArg !== undefined) {
          envSplits += 1;
          words = [...splitEnvString(splitArg.payload), ...words.slice(i + splitArg.consumed)];
          i = 0;
          continue;
        }
      }
      if (
        spec.valueFlags.has(flag) ||
        (spec.valueShortFlags !== undefined &&
          shortClusterConsumesNext(flag, spec.valueShortFlags, spec.optionalValueShortFlags))
      ) {
        i += 2;
      } else if (
        flag.startsWith("-") ||
        (spec.allowEnvAssignments === true && ENV_ASSIGNMENT.test(flag))
      ) {
        i += 1;
      } else {
        break;
      }
    }
    if (aborted) {
      return {
        words: prefixStart === 0 ? words : words.slice(prefixStart),
        consumesStdin,
      };
    }
    if (spec.consumesStdin === true) consumesStdin = true;
    if (spec.positionalCount !== undefined) {
      i += spec.positionalCount;
    }
  }
  return { words: i === 0 ? words : words.slice(i), consumesStdin };
};

/**
 * True when a stripped command invokes a POSIX shell that will execute commands from stdin
 * (such as `bash`, `sh -e`, or `bash -s arg`, rather than `bash -c ...`, `bash -n`, or
 * `bash script.sh`).
 */
const isStdinShellCommand = (words: ReadonlyArray<string>): boolean => {
  const first = words[0];
  if (first === undefined || !POSIX_SHELL_NAMES.has(commandBasename(first))) return false;
  let hasSFlag = false;
  for (let i = 1; i < words.length; i += 1) {
    const word = words[i];
    if (word === undefined) break;
    if (word === "--" || word === "-") {
      return hasSFlag || i + 1 >= words.length;
    }
    if (SHELL_VALUE_FLAGS.has(word)) {
      if (word === "-o" && words[i + 1] === "noexec") return false;
      i += 1;
      continue;
    }
    if ((word.startsWith("-") || word.startsWith("+")) && word.length > 1) {
      if (word === "--noexec" || word === "--version" || word === "--help") return false;
      if (word.startsWith("-") && !word.startsWith("--")) {
        if (/^-[A-Za-z]*[cn][A-Za-z]*$/u.test(word)) return false;
        if (/^-[A-Za-z]*s[A-Za-z]*$/u.test(word)) hasSFlag = true;
      }
      if (/^[-+][A-Za-z]*[oO]$/u.test(word)) {
        if (word.startsWith("-") && word.endsWith("o") && words[i + 1] === "noexec") return false;
        i += 1;
      }
      continue;
    }
    return hasSFlag;
  }
  return true;
};

/** Extracts the inline script argument from `<shell> -c <script>`, `<shell> -lc <script>`, or `eval`. */
const extractShellWrapperScript = (words: ReadonlyArray<string>): string | undefined => {
  const first = words[0];
  if (first === undefined) return undefined;
  if (first === "eval") {
    const rest = words[1] === "--" ? words.slice(2) : words.slice(1);
    return rest.length > 0 ? rest.join(" ") : undefined;
  }
  if (!SHELL_NAMES.has(commandBasename(first))) return undefined;
  let hasCFlag = false;
  for (let i = 1; i < words.length; i += 1) {
    const word = words[i];
    if (word === undefined) break;
    if (word === "--") return hasCFlag ? words[i + 1] : undefined;
    if (SHELL_VALUE_FLAGS.has(word)) {
      i += 1;
    } else if ((word.startsWith("-") || word.startsWith("+")) && word.length > 1) {
      if (word.startsWith("-") && !word.startsWith("--") && /^-[A-Za-z]*c[A-Za-z]*$/u.test(word)) {
        hasCFlag = true;
      }
      if (/^[-+][A-Za-z]*[oO]$/u.test(word)) {
        i += 1;
      }
    } else {
      return hasCFlag ? word : undefined;
    }
  }
  return undefined;
};

const ANSI_C_ESCAPES: ReadonlyMap<string, string> = new Map([
  ["\\", "\\"],
  ["'", "'"],
  ['"', '"'],
  ["?", "?"],
  ["a", "\x07"],
  ["b", "\b"],
  ["e", "\x1b"],
  ["E", "\x1b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
  ["v", "\v"],
]);

const readAnsiCQuote = (
  source: string,
  start: number,
  end: number,
): { readonly text: string; readonly nextIndex: number } => {
  let i = start;
  let text = "";
  let terminated = false;
  const append = (value: string) => {
    if (!terminated) text += value;
  };
  while (i < end) {
    const ch = source[i];
    if (ch === "'") return { text, nextIndex: i + 1 };
    if (ch === "\\" && i + 1 < end) {
      const esc = source[i + 1] ?? "";
      const simple = ANSI_C_ESCAPES.get(esc);
      if (simple !== undefined) {
        append(simple);
        i += 2;
        continue;
      }
      if (esc === "x" || esc === "u" || esc === "U") {
        const maxDigits = esc === "x" ? 2 : esc === "u" ? 4 : 8;
        let hexEnd = i + 2;
        while (
          hexEnd < end &&
          hexEnd < i + 2 + maxDigits &&
          /[0-9a-fA-F]/u.test(source[hexEnd] ?? "")
        ) {
          hexEnd += 1;
        }
        if (hexEnd > i + 2) {
          const code = Number.parseInt(source.slice(i + 2, hexEnd), 16);
          if (code === 0) {
            terminated = true;
          } else if (code <= 0x10ffff) {
            append(String.fromCodePoint(code));
          }
          i = hexEnd;
          continue;
        }
      }
      if (esc >= "0" && esc <= "7") {
        let octEnd = i + 1;
        while (
          octEnd < end &&
          octEnd < i + 4 &&
          (source[octEnd] ?? "") >= "0" &&
          (source[octEnd] ?? "") <= "7"
        ) {
          octEnd += 1;
        }
        const code = Number.parseInt(source.slice(i + 1, octEnd), 8) & 0xff;
        if (code === 0) terminated = true;
        else append(String.fromCharCode(code));
        i = octEnd;
        continue;
      }
      if (esc === "c" && i + 2 < end) {
        const ctrl = source[i + 2] ?? "";
        const advance = ctrl === "\\" && i + 3 < end && source[i + 3] === "\\" ? 4 : 3;
        const code = ctrl === "?" ? 0x7f : ctrl.charCodeAt(0) & 0x1f;
        if (code === 0) terminated = true;
        else append(String.fromCharCode(code));
        i += advance;
        continue;
      }
      append(`\\${esc}`);
      i += 2;
      continue;
    }
    if (ch !== undefined) append(ch);
    i += 1;
  }
  return { text, nextIndex: i };
};

const readDoubleQuoted = (
  source: string,
  start: number,
  end: number,
  commands: Array<ReadonlyArray<string>>,
  depth: number,
): { readonly text: string; readonly nextIndex: number } => {
  let i = start;
  let text = "";
  while (i < end && source[i] !== '"') {
    const inner = source[i];
    if (inner === "\\") {
      const next = source[i + 1];
      if (next === "\n") {
        i += 2;
      } else if (
        next !== undefined &&
        (next === "\\" || next === '"' || next === "$" || next === "`")
      ) {
        text += next;
        i += 2;
      } else {
        text += "\\";
        i += 1;
      }
    } else if (inner === "$" && source[i + 1] === "(") {
      text += "\0";
      i = readDollarParen(source, i, end, commands, depth);
    } else if (inner === "$" && source[i + 1] === "{") {
      text += "\0";
      i =
        depth < MAX_PARSE_DEPTH
          ? readParameterExpansion(source, i + 2, end, true, commands, depth + 1)
          : i + 2;
    } else if (inner === "`") {
      text += "\0";
      i = readBacktick(source, i + 1, end, true, commands, depth);
    } else {
      if (inner !== undefined) text += inner;
      i += 1;
    }
  }
  if (source[i] === '"') i += 1;
  return { text, nextIndex: i };
};

/**
 * Reads `${...}` parameter expansion starting right after `${`, respecting nested quotes, escapes,
 * `${...}`, `$(...)`, and backticks so nested `"${foo:-"it's"}"` never corrupts outer quote state.
 */
const readParameterExpansion = (
  source: string,
  start: number,
  end: number,
  inDoubleQuotes: boolean,
  commands: Array<ReadonlyArray<string>>,
  depth: number,
): number => {
  let i = start;
  while (i < end) {
    const ch = source[i];
    if (ch === "}") return i + 1;
    if (ch === "\\") {
      i += i + 1 < end ? 2 : 1;
      continue;
    }
    if (ch === "$" && source[i + 1] === "(") {
      i = readDollarParen(source, i, end, commands, depth);
      continue;
    }
    if (ch === "$" && source[i + 1] === "{") {
      i =
        depth < MAX_PARSE_DEPTH
          ? readParameterExpansion(source, i + 2, end, inDoubleQuotes, commands, depth + 1)
          : i + 2;
      continue;
    }
    if (ch === "`") {
      i = readBacktick(source, i + 1, end, inDoubleQuotes, commands, depth);
      continue;
    }
    if (ch === '"') {
      i =
        depth < MAX_PARSE_DEPTH
          ? readDoubleQuoted(source, i + 1, end, commands, depth + 1).nextIndex
          : i + 1;
      continue;
    }
    if (ch === "$" && source[i + 1] === "'") {
      i = readAnsiCQuote(source, i + 2, end).nextIndex;
      continue;
    }
    if (!inDoubleQuotes && ch === "'") {
      i += 1;
      while (i < end && source[i] !== "'") i += 1;
      if (source[i] === "'") i += 1;
      continue;
    }
    i += 1;
  }
  return i;
};

/**
 * Parses `$((...))` or `((...))`: arithmetic when the inner `(` closes immediately before `)`,
 * collecting any nested command substitutions inside it; otherwise falls back to command
 * substitution or subshell parsing (e.g. `$((gh pr close 20); echo done)` or
 * `((gh pr close 20); echo done)`).
 */
const readDoubleParen = (
  source: string,
  contentStart: number,
  fallbackStart: number,
  end: number,
  commands: Array<ReadonlyArray<string>>,
  depth: number,
  sharedHeredocs?: Array<PendingHeredoc>,
): number => {
  if (depth >= MAX_PARSE_DEPTH) return fallbackStart;
  let i = contentStart;
  let parenDepth = 1;
  const arithCommands: Array<ReadonlyArray<string>> = [];
  while (i < end && parenDepth > 0) {
    const ch = source[i];
    if (ch === "\\") {
      i += i + 1 < end ? 2 : 1;
      continue;
    }
    if (ch === '"') {
      i = readDoubleQuoted(source, i + 1, end, arithCommands, depth + 1).nextIndex;
      continue;
    }
    if (ch === "$" && source[i + 1] === "'") {
      i = readAnsiCQuote(source, i + 2, end).nextIndex;
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < end && source[i] !== "'") i += 1;
      if (source[i] === "'") i += 1;
      continue;
    }
    if (ch === "$" && source[i + 1] === "(") {
      i = readDollarParen(source, i, end, arithCommands, depth + 1);
      continue;
    }
    if (ch === "$" && source[i + 1] === "{") {
      i = readParameterExpansion(source, i + 2, end, false, arithCommands, depth + 1);
      continue;
    }
    if (ch === "`") {
      i = readBacktick(source, i + 1, end, false, arithCommands, depth + 1);
      continue;
    }
    if (ch === "(") parenDepth += 1;
    else if (ch === ")") parenDepth -= 1;
    i += 1;
  }
  if (parenDepth === 0 && source[i] === ")") {
    commands.push(...arithCommands);
    return i + 1;
  }
  if (parenDepth === 0) {
    return parseCommands(source, fallbackStart, end, "rparen", commands, depth + 1, sharedHeredocs);
  }
  commands.push(...arithCommands);
  return i;
};

const readDollarParen = (
  source: string,
  index: number,
  end: number,
  commands: Array<ReadonlyArray<string>>,
  depth: number,
): number => {
  if (source[index + 2] === "(") {
    return readDoubleParen(source, index + 3, index + 2, end, commands, depth);
  }
  return depth < MAX_PARSE_DEPTH
    ? parseCommands(source, index + 2, end, "rparen", commands, depth + 1)
    : index + 2;
};

const readBacktick = (
  source: string,
  index: number,
  end: number,
  inDoubleQuotes: boolean,
  commands: Array<ReadonlyArray<string>>,
  depth: number,
): number => {
  let i = index;
  let body = "";
  while (i < end) {
    const ch = source[i];
    if (ch === "`") {
      i += 1;
      break;
    }
    if (ch === "\\") {
      const next = source[i + 1];
      if (next === "\n") {
        i += 2;
        continue;
      }
      if (
        next !== undefined &&
        (next === "\\" || next === "$" || next === "`" || (inDoubleQuotes && next === '"'))
      ) {
        body += next;
        i += 2;
        continue;
      }
    }
    if (ch !== undefined) body += ch;
    i += 1;
  }
  if (depth < MAX_PARSE_DEPTH && body.length > 0) {
    parseCommands(body, 0, body.length, "eof", commands, depth + 1);
  }
  return i;
};

const readHeredocDelimiter = (
  source: string,
  start: number,
  end: number,
):
  | { readonly delimiter: string; readonly quoted: boolean; readonly nextIndex: number }
  | undefined => {
  let i = start;
  let delimiter = "";
  let quoted = false;
  let hasContent = false;
  while (i < end && !isWordDelimiter(source, i)) {
    const ch = source[i];
    if (ch === undefined) break;
    if (ch === "\\") {
      if (source[i + 1] === "\n") {
        i += 2;
        continue;
      }
      quoted = true;
      hasContent = true;
      delimiter += source[i + 1] ?? "";
      i += i + 1 < end ? 2 : 1;
    } else if (ch === "'") {
      quoted = true;
      hasContent = true;
      i += 1;
      while (i < end && source[i] !== "'") {
        delimiter += source[i] ?? "";
        i += 1;
      }
      if (source[i] === "'") i += 1;
    } else if (ch === "$" && source[i + 1] === "'") {
      quoted = true;
      hasContent = true;
      const ansi = readAnsiCQuote(source, i + 2, end);
      delimiter += ansi.text;
      i = ansi.nextIndex;
    } else if (ch === "$" && source[i + 1] === '"') {
      i += 1;
    } else if (ch === '"') {
      quoted = true;
      hasContent = true;
      i += 1;
      while (i < end && source[i] !== '"') {
        const inner = source[i];
        if (inner === "\\") {
          const next = source[i + 1];
          if (next === "\n") {
            i += 2;
          } else if (next === "\\" || next === '"' || next === "$" || next === "`") {
            delimiter += next;
            i += 2;
          } else {
            delimiter += "\\";
            i += 1;
          }
        } else {
          if (inner !== undefined) delimiter += inner;
          i += 1;
        }
      }
      if (source[i] === '"') i += 1;
    } else {
      delimiter += ch;
      hasContent = true;
      i += 1;
    }
  }
  return hasContent ? { delimiter, quoted, nextIndex: i } : undefined;
};

const expandUnquotedHeredocBody = (
  source: string,
  start: number,
  end: number,
  commands: Array<ReadonlyArray<string>>,
  depth: number,
  collectText: boolean,
): string => {
  let i = start;
  let text = "";
  while (i < end) {
    const ch = source[i];
    if (ch === "\\") {
      const next = source[i + 1];
      if (next === "\n") {
        i += 2;
        continue;
      }
      if (next === "\\" || next === "$" || next === "`") {
        if (collectText) text += next;
        i += 2;
        continue;
      }
      if (collectText) text += "\\";
      i += 1;
      continue;
    }
    if (ch === "$" && source[i + 1] === "(") {
      if (collectText) text += "\0";
      i = readDollarParen(source, i, end, commands, depth);
      continue;
    }
    if (ch === "$" && source[i + 1] === "{") {
      if (collectText) text += "\0";
      i =
        depth < MAX_PARSE_DEPTH
          ? readParameterExpansion(source, i + 2, end, true, commands, depth + 1)
          : i + 2;
      continue;
    }
    if (ch === "`") {
      if (collectText) text += "\0";
      i = readBacktick(source, i + 1, end, false, commands, depth);
      continue;
    }
    if (collectText && ch !== undefined) text += ch;
    i += 1;
  }
  return text;
};

const processHeredocBody = (
  source: string,
  bodyStart: number,
  bodyEnd: number,
  heredoc: PendingHeredoc,
  commands: Array<ReadonlyArray<string>>,
  depth: number,
): void => {
  if (bodyEnd <= bodyStart) return;
  if (heredoc.executeAsShell) {
    if (depth >= MAX_PARSE_DEPTH) return;
    const rawBody = heredoc.stripTabs
      ? source.slice(bodyStart, bodyEnd).replace(/^\t+/gmu, "")
      : source.slice(bodyStart, bodyEnd);
    const script = heredoc.quoted
      ? rawBody
      : expandUnquotedHeredocBody(rawBody, 0, rawBody.length, commands, depth, true);
    if (script.length > 0) {
      parseCommands(script, 0, script.length, "eof", commands, depth + 1);
    }
    return;
  }
  if (!heredoc.quoted) {
    expandUnquotedHeredocBody(source, bodyStart, bodyEnd, commands, depth, false);
  }
};

const consumeHeredocBody = (
  source: string,
  start: number,
  end: number,
  heredoc: PendingHeredoc,
  commands: Array<ReadonlyArray<string>>,
  depth: number,
): number => {
  let i = start;
  const bodyStart = start;
  while (i < end) {
    const lineStart = i;
    const nl = source.indexOf("\n", i);
    const lineEnd = nl === -1 || nl >= end ? end : nl;
    const rawEnd = lineEnd > lineStart && source[lineEnd - 1] === "\r" ? lineEnd - 1 : lineEnd;
    let cmpStart = lineStart;
    if (heredoc.stripTabs) {
      while (cmpStart < rawEnd && source[cmpStart] === "\t") cmpStart += 1;
    }
    const nextLine = lineEnd < end ? lineEnd + 1 : end;
    if (source.slice(cmpStart, rawEnd) === heredoc.delimiter) {
      processHeredocBody(source, bodyStart, lineStart, heredoc, commands, depth);
      return nextLine;
    }
    i = nextLine;
  }
  processHeredocBody(source, bodyStart, end, heredoc, commands, depth);
  return end;
};

/**
 * Reads one complete shell word, joining adjacent bare, quoted, and substitution pieces.
 * Executable substitutions (`$(...)`, backticks, `<(...)`, `>(...)`) are recursively parsed into
 * `commands` and represented as `\0` in the returned outer word so their inner tokens never leak
 * into the outer command's flags or PR numbers.
 */
const readWord = (
  source: string,
  start: number,
  end: number,
  commands: Array<ReadonlyArray<string>>,
  depth: number,
): { readonly word: string; readonly quoted: boolean; readonly nextIndex: number } | undefined => {
  let i = start;
  let word = "";
  let hasContent = false;
  let quoted = false;
  while (i < end && !isWordDelimiter(source, i)) {
    const ch = source[i];
    if (ch === undefined) break;
    if (ch === "\\") {
      if (source[i + 1] === "\n") {
        i += 2;
        continue;
      }
      word += source[i + 1] ?? "";
      i += i + 1 < end ? 2 : 1;
      hasContent = true;
      quoted = true;
    } else if (ch === "'") {
      hasContent = true;
      quoted = true;
      i += 1;
      while (i < end && source[i] !== "'") {
        word += source[i] ?? "";
        i += 1;
      }
      if (source[i] === "'") i += 1;
    } else if (ch === '"') {
      hasContent = true;
      quoted = true;
      const dq = readDoubleQuoted(source, i + 1, end, commands, depth);
      word += dq.text;
      i = dq.nextIndex;
    } else if (ch === "$" && source[i + 1] === "'") {
      hasContent = true;
      quoted = true;
      const ansi = readAnsiCQuote(source, i + 2, end);
      word += ansi.text;
      i = ansi.nextIndex;
    } else if (ch === "$" && source[i + 1] === '"') {
      quoted = true;
      i += 1;
    } else if (ch === "$" && source[i + 1] === "(") {
      hasContent = true;
      word += "\0";
      i = readDollarParen(source, i, end, commands, depth);
    } else if (ch === "$" && source[i + 1] === "{") {
      hasContent = true;
      word += "\0";
      i =
        depth < MAX_PARSE_DEPTH
          ? readParameterExpansion(source, i + 2, end, false, commands, depth + 1)
          : i + 2;
    } else if (ch === "`") {
      hasContent = true;
      word += "\0";
      i = readBacktick(source, i + 1, end, false, commands, depth);
    } else if ((ch === "<" || ch === ">") && source[i + 1] === "(") {
      hasContent = true;
      word += "\0";
      i =
        depth < MAX_PARSE_DEPTH
          ? parseCommands(source, i + 2, end, "rparen", commands, depth + 1)
          : i + 2;
    } else {
      word += ch;
      hasContent = true;
      i += 1;
    }
  }
  return hasContent ? { word, quoted, nextIndex: i } : undefined;
};

const canPrecedeCaseKeyword = (words: ReadonlyArray<string>): boolean => {
  let i = 0;
  while (i < words.length) {
    const word = words[i];
    if (word === undefined) break;
    if (COMMAND_KEYWORDS.has(word)) {
      i += 1;
    } else if (word === "time") {
      i += 1;
      while (i < words.length && (words[i] === "-p" || words[i] === "--")) i += 1;
    } else {
      return false;
    }
  }
  return true;
};

/**
 * Parses executable simple commands from `source`, descending into subshells, substitutions,
 * `<shell> -c` / `eval` wrappers, and POSIX shell stdin heredocs (`bash <<'SH'`) while ignoring
 * comments, non-shell heredoc data, and literal quoted text.
 */
const parseCommands = (
  source: string,
  start: number,
  end: number,
  stopAt: "eof" | "rparen",
  commands: Array<ReadonlyArray<string>>,
  depth: number,
  sharedHeredocs?: Array<PendingHeredoc>,
): number => {
  let i = start;
  let current: Array<string> = [];
  let nested: Array<ReadonlyArray<string>> = [];
  let stdinHeredoc: PendingHeredoc | undefined;
  const pendingHeredocs = sharedHeredocs ?? [];
  const caseStack: Array<CaseFrame> = [];
  const flush = () => {
    const heredoc = stdinHeredoc;
    stdinHeredoc = undefined;
    if (current.length > 0) {
      const { words: stripped, consumesStdin } = stripCommandPrefixes(current);
      current = [];
      if (stripped.length > 0) {
        if (!consumesStdin && heredoc !== undefined && isStdinShellCommand(stripped)) {
          heredoc.executeAsShell = true;
        }
        const wrapperScript = extractShellWrapperScript(stripped);
        if (wrapperScript !== undefined && depth < MAX_PARSE_DEPTH) {
          parseCommands(wrapperScript, 0, wrapperScript.length, "eof", commands, depth + 1);
        } else {
          commands.push(stripped);
        }
      }
    }
    if (nested.length > 0) {
      commands.push(...nested);
      nested = [];
    }
  };

  while (i < end) {
    i = skipHorizontalSpace(source, i, end);
    if (i >= end) break;
    const ch = source[i];
    if (ch === undefined) break;

    const topCase = caseStack.at(-1);
    const inCasePattern =
      topCase !== undefined && (topCase.state === "pattern_start" || topCase.state === "pattern");

    if (ch === ")" && topCase !== undefined && inCasePattern) {
      if (topCase.patternParens > 0) {
        topCase.patternParens -= 1;
      } else {
        current = [];
        stdinHeredoc = undefined;
        if (nested.length > 0) {
          commands.push(...nested);
          nested = [];
        }
        topCase.state = "body";
      }
      i += 1;
      continue;
    }
    if (stopAt === "rparen" && ch === ")") {
      flush();
      return i + 1;
    }
    if (ch === "\n") {
      flush();
      i += 1;
      if (pendingHeredocs.length > 0) {
        const queued = pendingHeredocs.splice(0);
        for (const heredoc of queued) {
          i = consumeHeredocBody(source, i, end, heredoc, commands, depth);
        }
      }
      continue;
    }
    if (ch === ";") {
      flush();
      if (source[i + 1] === ";") {
        i += source[i + 2] === "&" ? 3 : 2;
        if (topCase?.state === "body") {
          topCase.state = "pattern_start";
          topCase.patternParens = 0;
        }
      } else if (source[i + 1] === "&") {
        i += 2;
        if (topCase?.state === "body") {
          topCase.state = "pattern_start";
          topCase.patternParens = 0;
        }
      } else {
        i += 1;
      }
      continue;
    }
    if (ch === "|") {
      if (topCase !== undefined && inCasePattern) {
        topCase.state = "pattern";
        i += 1;
        continue;
      }
      flush();
      i += source[i + 1] === "|" || source[i + 1] === "&" ? 2 : 1;
      continue;
    }
    if (ch === "&" && source[i + 1] !== ">") {
      flush();
      i += source[i + 1] === "&" ? 2 : 1;
      continue;
    }
    if (ch === "(") {
      if (topCase !== undefined && inCasePattern) {
        if (topCase.state === "pattern_start") {
          topCase.state = "pattern";
        } else {
          topCase.patternParens += 1;
        }
        i += 1;
        continue;
      }
      flush();
      if (source[i + 1] === "(") {
        i = readDoubleParen(source, i + 2, i + 1, end, commands, depth, pendingHeredocs);
      } else {
        i =
          depth < MAX_PARSE_DEPTH
            ? parseCommands(source, i + 1, end, "rparen", commands, depth + 1, pendingHeredocs)
            : i + 1;
      }
      continue;
    }
    if (ch === ")") {
      flush();
      i += 1;
      continue;
    }
    if (ch === "#") {
      // `#42` alone at the end of a command line can be an unquoted PR number; otherwise `#` starts
      // a shell comment through the end of the line.
      let isTrailingPrNumber = false;
      if (current.length > 0) {
        let j = i + 1;
        while (j < end && isDigit(source[j])) j += 1;
        if (j > i + 1) {
          const afterDigits = skipHorizontalSpace(source, j, end);
          isTrailingPrNumber = afterDigits >= end || source[afterDigits] === "\n";
        }
      }
      if (!isTrailingPrNumber) {
        flush();
        const newline = source.indexOf("\n", i);
        i = newline === -1 || newline >= end ? end : newline;
        continue;
      }
    }

    const redir = consumeRedirectionOperator(source, i, end);
    if (redir !== undefined) {
      i = skipHorizontalSpace(source, redir.nextIndex, end);
      if (redir.heredoc !== undefined) {
        const delim = readHeredocDelimiter(source, i, end);
        if (delim !== undefined) {
          const entry: PendingHeredoc = {
            delimiter: delim.delimiter,
            stripTabs: redir.heredoc === "strip-tabs",
            quoted: delim.quoted,
            executeAsShell: false,
          };
          pendingHeredocs.push(entry);
          if (redir.affectsStdin) stdinHeredoc = entry;
          i = delim.nextIndex;
        }
      } else {
        if (redir.affectsStdin) stdinHeredoc = undefined;
        const target = readWord(source, i, end, nested, depth);
        if (target !== undefined) i = target.nextIndex;
      }
      continue;
    }

    const parsed = readWord(source, i, end, nested, depth);
    if (parsed !== undefined) {
      i = parsed.nextIndex;
      const word = parsed.word;
      if (topCase?.state === "expect_word") {
        topCase.state = "expect_in";
        continue;
      }
      if (topCase?.state === "expect_in") {
        if (!parsed.quoted && word === "in") {
          topCase.state = "pattern_start";
          topCase.patternParens = 0;
        }
        continue;
      }
      if (topCase?.state === "pattern_start") {
        if (!parsed.quoted && word === "esac") {
          caseStack.pop();
        } else {
          topCase.state = "pattern";
        }
        continue;
      }
      if (topCase?.state === "pattern") {
        continue;
      }
      if (topCase?.state === "body" && !parsed.quoted && word === "esac" && current.length === 0) {
        caseStack.pop();
        continue;
      }
      if (!parsed.quoted && word === "case" && canPrecedeCaseKeyword(current)) {
        flush();
        caseStack.push({ state: "expect_word", patternParens: 0 });
        continue;
      }
      current.push(word);
    } else {
      i += 1;
    }
  }
  flush();
  return i;
};

const longFlagValue = (word: string, name: string): string | true | undefined => {
  if (word === name) return true;
  if (word.startsWith(`${name}=`)) return word.slice(name.length + 1);
  return undefined;
};

const azureStatusValue = (words: ReadonlyArray<string>): string | undefined => {
  let status: string | undefined;
  let skipNext = false;
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    if (word === undefined) continue;
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (word === "--") break;
    const value = longFlagValue(word, "--status");
    if (value !== undefined) {
      if (value === true) {
        status = words[i + 1];
        i += 1;
      } else {
        status = value;
      }
      continue;
    }
    if (
      AZURE_VALUE_LONG_FLAGS.has(word) ||
      shortClusterConsumesNext(word, AZURE_VALUE_SHORT_FLAGS)
    ) {
      skipNext = true;
    }
  }
  return status;
};

const matchCloseCommand = (
  words: ReadonlyArray<string>,
): { readonly kind: string; readonly matchedCommand: string } | undefined => {
  const first = words[0];
  if (first === undefined) return undefined;
  // Normalize binary path on word 0 and sanitize multi-word/separator option values so anchored
  // host close regexes (such as Azure's `--status completed`) never split on or false-match
  // inside quoted message text.
  const head = [
    commandBasename(first),
    ...words.slice(1).map((word) => (word === "" || /[\s;&|\0]/u.test(word) ? "_" : word)),
  ].join(" ");
  for (const { kind, anchored } of ANCHORED_CLOSE_COMMANDS) {
    const match = anchored.exec(head);
    if (match === null) continue;
    if (kind === "azure-devops") {
      const status = azureStatusValue(words);
      if (status !== "completed" && status !== "abandoned") continue;
      return { kind, matchedCommand: `az repos pr update --status ${status}` };
    }
    return { kind, matchedCommand: match[0] };
  }
  return undefined;
};

/**
 * True when a matched close command only changes deferred auto-merge state instead of merging or
 * closing immediately (e.g. `gh pr merge --auto`, `gh pr merge --disable-auto`,
 * `glab mr merge --auto-merge`, or `az repos pr update --auto-complete true`).
 */
const isDeferredAutoMerge = (
  kind: string,
  matchedCommand: string,
  words: ReadonlyArray<string>,
): boolean => {
  if (kind === "github") {
    if (/\bclose$/u.test(matchedCommand)) return false;
    let autoMerge = false;
    let disableAuto = false;
    let skipNext = false;
    for (const word of words) {
      if (skipNext) {
        skipNext = false;
        continue;
      }
      if (word === "--") break;
      const autoValue = longFlagValue(word, "--auto");
      if (autoValue !== undefined) {
        autoMerge = autoValue === true || !FALSE_FLAG_VALUE.test(autoValue);
        continue;
      }
      // `gh pr merge --disable-auto` only disables auto-merge and exits without merging.
      const disableAutoValue = longFlagValue(word, "--disable-auto");
      if (disableAutoValue !== undefined) {
        disableAuto = disableAutoValue === true || !FALSE_FLAG_VALUE.test(disableAutoValue);
        continue;
      }
      if (
        GITHUB_VALUE_LONG_FLAGS.has(word) ||
        shortClusterConsumesNext(word, GITHUB_VALUE_SHORT_FLAGS)
      ) {
        skipNext = true;
      }
    }
    return autoMerge || disableAuto;
  }

  if (kind === "gitlab") {
    if (/\bclose$/u.test(matchedCommand)) return false;
    let autoMerge = false;
    let skipNext = false;
    for (const word of words) {
      if (skipNext) {
        skipNext = false;
        continue;
      }
      if (word === "--") break;
      const longValue =
        longFlagValue(word, "--auto-merge") ?? longFlagValue(word, "--when-pipeline-succeeds");
      if (longValue !== undefined) {
        autoMerge = longValue === true || !FALSE_FLAG_VALUE.test(longValue);
        continue;
      }
      if (GITLAB_VALUE_LONG_FLAGS.has(word)) {
        skipNext = true;
        continue;
      }
      if (/^-[A-Za-z]/u.test(word)) {
        const body = word.slice(1);
        for (let i = 0; i < body.length; i += 1) {
          const ch = body[i];
          if (ch === undefined || ch === "=") break;
          if (GITLAB_VALUE_SHORT_FLAGS.has(ch)) {
            if (i === body.length - 1) skipNext = true;
            break;
          }
          if (ch === "a") {
            const rest = body.slice(i + 1);
            autoMerge = !rest.startsWith("=") || !FALSE_FLAG_VALUE.test(rest.slice(1));
            if (rest.startsWith("=")) break;
          }
        }
      }
    }
    return autoMerge;
  }

  if (kind === "azure-devops") {
    if (/--status[\s=]+["']?abandoned\b/u.test(matchedCommand)) return false;
    let autoComplete = false;
    let skipNext = false;
    for (let i = 0; i < words.length; i += 1) {
      const word = words[i];
      if (word === undefined) continue;
      if (skipNext) {
        skipNext = false;
        continue;
      }
      if (word === "--") break;
      const autoValue = longFlagValue(word, "--auto-complete");
      if (autoValue !== undefined) {
        if (autoValue !== true) {
          autoComplete = !FALSE_FLAG_VALUE.test(autoValue);
        } else {
          const next = words[i + 1];
          if (next !== undefined && BOOLEAN_FLAG_VALUE.test(next)) {
            autoComplete = !FALSE_FLAG_VALUE.test(next);
            i += 1;
          } else {
            autoComplete = true;
          }
        }
        continue;
      }
      if (
        AZURE_VALUE_LONG_FLAGS.has(word) ||
        shortClusterConsumesNext(word, AZURE_VALUE_SHORT_FLAGS)
      ) {
        skipNext = true;
      }
    }
    return autoComplete;
  }

  return false;
};

const azurePullRequestId = (words: ReadonlyArray<string>): string | undefined => {
  let id: string | undefined;
  let skipNext = false;
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    if (word === undefined) continue;
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (word === "--") break;
    const idValue = longFlagValue(word, "--id");
    if (idValue !== undefined) {
      const raw = idValue === true ? words[i + 1] : idValue;
      if (idValue === true) i += 1;
      const match = raw !== undefined ? /^#?(\d+)$/u.exec(raw) : null;
      id = match?.[1];
      continue;
    }
    if (
      AZURE_VALUE_LONG_FLAGS.has(word) ||
      shortClusterConsumesNext(word, AZURE_VALUE_SHORT_FLAGS)
    ) {
      skipNext = true;
    }
  }
  return id;
};

const extractChangeRequestTarget = (
  kind: string,
  words: ReadonlyArray<string>,
): string | undefined => {
  if (kind === "azure-devops") {
    return azurePullRequestId(words);
  }
  const valueFlags = VALUE_FLAGS_BY_KIND.get(kind);
  let afterDoubleDash = false;
  let skipNext = false;
  for (const word of words) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (!afterDoubleDash) {
      if (word === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (
        valueFlags !== undefined &&
        (valueFlags.long.has(word) || shortClusterConsumesNext(word, valueFlags.short))
      ) {
        skipNext = true;
        continue;
      }
    }
    const [, number, url] = NAMED_CHANGE_REQUEST.exec(word) ?? [];
    const target = number ?? url;
    if (target !== undefined) return target;
  }
  return undefined;
};

/**
 * The change request numbers a merge or close command ends itself, "any" when an immediate one
 * names none (as a bare `gh pr merge` on the checked-out branch or `gh stack merge` does), or
 * `undefined` when every matched command only changes auto-merge state.
 */
export function changeRequestsClosedBy(input: string): ReadonlySet<number> | "any" | undefined {
  const commands: Array<ReadonlyArray<string>> = [];
  parseCommands(input, 0, input.length, "eof", commands, 0);

  let matchedImmediate = false;
  let closesAny = false;
  const named = new Set<number>();
  for (const words of commands) {
    const matched = matchCloseCommand(words);
    if (matched === undefined) continue;
    if (isDeferredAutoMerge(matched.kind, matched.matchedCommand, words)) continue;
    matchedImmediate = true;
    // Every host's merge and close takes one change request, so any later one is option text.
    const target = extractChangeRequestTarget(matched.kind, words);
    if (target === undefined) {
      closesAny = true;
    } else {
      named.add(Number(target));
    }
  }
  if (!matchedImmediate) return undefined;
  return closesAny ? "any" : named;
}
