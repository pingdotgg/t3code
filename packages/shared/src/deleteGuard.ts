// @effect-diagnostics nodeBuiltinImport:off -- pure path classification needs explicit win32/posix semantics independent of host OS; synchronous host probes run inside sync permission hooks.
import type * as Path from "effect/Path";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "./HostProcess.ts";
import { isNetworkPath } from "./path.ts";

export interface DeleteGuardInput {
  readonly command: string;
  readonly hookCwd: string;
  readonly roots: ReadonlyArray<string>;
  readonly platform: NodeJS.Platform;
  readonly homeDir?: string;
  readonly realPath?: (candidate: string) => string | undefined;
  /** Which shell runs the command. Claude's Bash tool is Git Bash even on Windows. Defaults by platform. */
  readonly shell?: "posix" | "powershell";
  /** The work tree git really uses from `cwd` (honors core.worktree and GIT_* env), or undefined. */
  readonly gitWorkTree?: (cwd: string) => string | undefined;
}

export type DeleteGuardResult =
  | { readonly kind: "none" }
  | { readonly kind: "allow" }
  | { readonly kind: "deny"; readonly reason: string; readonly offender: string };

interface Token {
  readonly raw: string;
  readonly value: string;
  readonly quoted: "none" | "single" | "double";
}

interface CommandStep {
  readonly raw: string;
  readonly receivedPipe: boolean;
}

const isWithinRoot = (path: Path.Path, candidate: string, root: string) => {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
};

/**
 * Filesystem and git probes for commands that run on this machine. A guard checking commands
 * for another platform gets none, so symlinks and git work trees are judged from the text alone.
 */
export function hostDeleteGuardProbes(
  platform: NodeJS.Platform,
): Pick<DeleteGuardInput, "realPath" | "gitWorkTree"> {
  if (platform !== HostProcess.Platform.defaultValue()) return {};
  return {
    realPath: (candidate) => {
      try {
        return NodeFS.realpathSync.native(candidate);
      } catch {
        return undefined;
      }
    },
    // Only consulted for `git clean` / `git rm`, so the synchronous spawn stays off the hot path.
    gitWorkTree: (cwd) => {
      try {
        return NodeChildProcess.execFileSync("git", ["rev-parse", "--show-toplevel"], {
          cwd,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          timeout: 5_000,
          windowsHide: true,
        }).trim();
      } catch {
        return undefined;
      }
    },
  };
}

const WIN32_PATH = NodePath.win32 as unknown as Path.Path;
const POSIX_PATH = NodePath.posix as unknown as Path.Path;

const WIN32_DRIVE_ABSOLUTE_RE = /^[a-zA-Z]:[/\\]/;
const WIN32_DRIVE_RELATIVE_RE = /^[a-zA-Z]:(?![/\\])/;
const OPAQUE_OPERAND_RE = /[$%*?[~`]/;
const FORBIDDEN_OPERAND_SYNTAX_RE = /[,({]|::/;
const PS_DRIVE_PREFIX_RE = /^(?![a-zA-Z]:[/\\])[^/\\]+:/;
const PS_FILTER_WILDCARD_RE = /[*?[\]$%,({`]/;
const CMD_ENV_VAR_RE = /%[^%\s]+%/;
const DOTNET_DELETE_RE =
  /\[(?:System\.)?IO\.(?:File|Directory)\]::Delete\w*\b|::\s*delete\w*\s*\(/i;
const METHOD_DELETE_RE = /(?:\.|::)\s*delete\w*\s*\(/i;
const isPowerShellEncodedCommandFlag = (value: string): boolean => {
  if (!value.startsWith("-") && !value.startsWith("/")) return false;
  const flag = value.slice(1).toLowerCase();
  return flag === "ec" || (flag.length >= 1 && "encodedcommand".startsWith(flag));
};
const isPowerShellFileFlag = (value: string): boolean => {
  if (!value.startsWith("-") && !value.startsWith("/")) return false;
  const flag = value.slice(1).toLowerCase();
  return flag.length >= 1 && "file".startsWith(flag);
};
const PS_COMMAND_FLAG_RE = /^[-/](?:c|cmd|command)$/i;
const PS_PATH_FLAG_RE =
  /^-(?:pa|pat|path|li|lit|lite|liter|litera|literal|literalp|literalpa|literalpat|literalpath|lp|psp|pspa|pspat|pspath)$/i;
const PS_FILTER_FLAG_RE =
  /^-(?:inc|incl|inclu|includ|include|exc|excl|exclu|exclud|exclude|fil|filt|filte|filter)$/i;
const CMD_SWITCH_RE = /^\/(?:[sqfp]|a(?::[+-]?[rhsailo]+)?)$/i;
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const CD_MENTION_RE =
  /(?<![A-Za-z0-9_-])(?:cd|chdir|pushd|popd|set-location|push-location|pop-location|sl)(?![A-Za-z0-9_-])/i;
const RSYNC_DELETE_FLAG_RE = /^--delete(?:-[a-z-]+)?$|^--del$/i;
// Git Bash (MSYS) rewrites `//x` to `/x` for native programs, so both spellings count.
const ROBOCOPY_DELETE_SWITCH_RE = /^\/\/?(?:mir|purge|mov|move)$/i;
const GIT_READ_ONLY_SUBCOMMANDS = new Set([
  "status",
  "log",
  "diff",
  "show",
  "rev-parse",
  "ls-files",
  "ls-tree",
  "branch",
  "fetch",
  "describe",
  "blame",
  "grep",
  "config",
  "remote",
  "tag",
  "cat-file",
  "rev-list",
  "shortlog",
  "reflog",
  "version",
  "help",
  // These write history or the index but never remove working-tree files.
  "add",
  "commit",
  "push",
]);
// Text that can point git at another work tree through persisted config.
const GIT_WORKTREE_CONFIG_TEXT_RE = /core\.worktree|\.git[\\/]+config\b/i;
const SCRIPT_HOST_VERBS = new Set(["wscript", "cscript", "mshta"]);
const PROCESS_SUBSTITUTION_RE = /[<>]\(/;
const GIT_DANGEROUS_ENV_PATTERN =
  "(?:GIT_WORK_TREE|GIT_DIR|GIT_INDEX_FILE|GIT_COMMON_DIR|GIT_CONFIG|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_[A-Za-z0-9_]*|GIT_CONFIG_VALUE_[A-Za-z0-9_]*)";
const GIT_TREE_ENV_RE = new RegExp(`^${GIT_DANGEROUS_ENV_PATTERN}=`, "i");
const PS_GIT_ENV_VAR_RE = new RegExp(`^\\$env:${GIT_DANGEROUS_ENV_PATTERN}(?:=|$)`, "i");
const PS_ENV_DRIVE_GIT_RE = new RegExp(
  `^(?:-(?:pa|pat|path|li|lit|lite|liter|litera|literal|literalp|literalpa|literalpat|literalpath|lp):)?env:\\\\?${GIT_DANGEROUS_ENV_PATTERN}$`,
  "i",
);
const GIT_ENV_ASSIGN_BACKSTOP_RE = new RegExp(`\\b${GIT_DANGEROUS_ENV_PATTERN}\\s*=`, "i");
const ENV_ASSIGN_BUILTINS = new Set(["export", "declare", "typeset", "set", "local", "readonly"]);
const GIT_CORE_WORKTREE_CONFIG_RE = /^core\.worktree(?:=|$)/i;
const PS_LINK_ITEM_TYPE_RE =
  /-(?:i(?:t(?:e(?:m(?:t(?:y(?:p(?:e)?)?)?)?)?)?)?|t(?:y(?:p(?:e)?)?)?)(?:[:\s]+['"]?)(?:symboliclink|junction|hardlink)\b/i;
const LINK_CREATION_BACKSTOP_RE =
  /(?<![A-Za-z0-9_-])(?:ln|mklink)(?![A-Za-z0-9_-])|\bfsutil\s+hardlink\s+create\b/i;
const PIPE_TO_IEX_RE = /\|\s*(?:iex|invoke-expression)(?![A-Za-z0-9_-])/i;
const NESTED_IEX_EXPR_RE = /\b(?:iex|invoke-expression)\s*\(/i;
const EVAL_PRIMITIVE_RE = /\b(?:exec|eval|iex|invoke-expression)\b/i;
const START_PROCESS_FILEPATH_FLAG_RE = /^-(?:fi|fil|file|filep|filepa|filepat|filepath|fp)$/i;
const START_PROCESS_VALUE_FLAGS = new Set([
  "-argumentlist",
  "-args",
  "-workingdirectory",
  "-wd",
  "-verb",
  "-windowstyle",
  "-credential",
  "-redirectstandardoutput",
  "-redirectstandarderror",
  "-redirectstandardinput",
  "-environment",
  "/d",
  "/node",
  "/affinity",
]);
const BASE64_DECODE_RE = /\b(?:base64|frombase64\w*|buffer\.from|b64decode|atob)\b/i;
const hasBase64EvalPayload = (text: string): boolean =>
  EVAL_PRIMITIVE_RE.test(text) && BASE64_DECODE_RE.test(text);
const ZIP_MOVE_SHORT_FLAG_RE = /^-[A-Za-z0-9]*m[A-Za-z0-9]*$/;
const SCRIPT_FILE_EXT_RE =
  /\.(?:ps1|psm1|sh|bash|zsh|py|js|mjs|cjs|ts|mts|cts|rb|pl|php|vbs|bat|cmd)$/i;
const CALL_CONCAT_RE = /['"]\+|\+['"]/;
const CALL_OPAQUE_RE = /[$`%*?[]/;

const TAR_VERBS = new Set(["tar", "gtar", "bsdtar"]);
const SEVENZ_VERBS = new Set(["7z", "7za", "7zz", "7zr"]);

const DIRECT_DELETE_VERBS = new Set([
  "rm",
  "unlink",
  "rmdir",
  "shred",
  "srm",
  "wipe",
  "bcwipe",
  "scrub",
  "del",
  "erase",
  "rd",
  "remove-item",
  "ri",
  "rimraf",
]);

const CMD_DELETE_BUILTINS = new Set(["del", "erase", "rd", "rmdir"]);

const POWERSHELL_DELETE_VERBS = new Set(["remove-item", "ri", "rm", "del", "erase", "rd", "rmdir"]);

const SAFE_TRASH_VERBS = new Set(["trash", "trash-put", "rmtrash", "files_trash"]);

const NESTED_POSIX_SHELLS = new Set(["bash", "sh", "zsh", "dash", "ash", "ksh", "fish"]);
const POWERSHELL_BINARIES = new Set(["powershell", "pwsh"]);
const JS_INTERPRETERS = new Set(["node", "bun", "deno"]);
const PYTHON_BINARIES_RE = /^(?:pythonw?|pyw?)(?:\d+(?:\.\d+)*)?$/;

const WRAPPER_VERBS = new Set([
  "sudo",
  "doas",
  "command",
  "builtin",
  "nohup",
  "time",
  "env",
  "nice",
  "ionice",
]);

const PS_VALUE_FLAGS = new Set([
  "-erroraction",
  "-ea",
  "-warningaction",
  "-wa",
  "-informationaction",
  "-ia",
  "-outvariable",
  "-ov",
  "-errorvariable",
  "-ev",
  "-warningvariable",
  "-wv",
  "-informationvariable",
  "-iv",
  "-stream",
  "-credential",
]);

const PS_SAFE_SWITCH_FLAGS = new Set([
  "-force",
  "-recurse",
  "-confirm",
  "-whatif",
  "-wi",
  "-verbose",
  "-debug",
]);

const CONTROL_FLOW_KEYWORDS = new Set([
  "if",
  "then",
  "elif",
  "else",
  "fi",
  "for",
  "while",
  "until",
  "do",
  "done",
  "case",
  "esac",
  "select",
  "function",
  "foreach",
  "switch",
  "try",
  "catch",
  "finally",
  "trap",
  "!",
]);

const SHRED_VALUE_FLAGS = new Set(["-n", "--iterations", "-s", "--size", "--random-source"]);

const DELETE_SYNTAX_BACKSTOP_RE = new RegExp(
  [
    String.raw`(?<![A-Za-z0-9_-])(?:rm|rmdir|unlink|shred|srm|wipe|bcwipe|scrub|del|erase|rd|remove-item|ri|rimraf)(?![A-Za-z0-9_-])`,
    String.raw`(?:\.|::)\s*delete\w*\s*\(`,
    String.raw`\[(?:System\.)?IO\.(?:File|Directory)\]::Delete\w*\b`,
    String.raw`(?<![A-Za-z0-9_-])(?:--delete(?:-[a-z-]+)?|--del|-delete|--remove-files|[-/]sdel)(?![A-Za-z0-9_-])`,
    String.raw`\bzip\s+(?:[^\s;|&]+\s+)*(?:--move|-[A-Za-z0-9]*m[A-Za-z0-9]*)(?![A-Za-z0-9_-])`,
    String.raw`\|\s*(?:iex|invoke-expression)(?![A-Za-z0-9_-])`,
    String.raw`(?:^|[\s'"(])\/\/?(?:mir|purge|mov|move)(?=$|[\s;'")])`,
    String.raw`\bremove_(?:tree|dir|entry)(?:_secure)?\b`,
    String.raw`\bFileUtils\.(?:remove\w*|rmdir|rm_\w+)\b`,
    String.raw`\bwmic\b[^|;&\n]*\bdelete\b`,
    String.raw`-methodname\s*[:\s]\s*['"]?delete\b`,
    String.raw`\bremove-(?:ciminstance|wmiobject)\b`,
    String.raw`\bgit\s+(?:(?:-[Cc]\s+\S+|--(?:git-dir|work-tree|namespace)\s+\S+|-\S+)\s+)*(?:rm|clean)\b`,
    String.raw`\bworktree\s+remove\b`,
    String.raw`\bfs\.(?:rm|rmSync|unlink|unlinkSync|rmdir|rmdirSync)\b`,
    String.raw`\bDeno\.(?:remove|removeSync|unlink|unlinkSync)\b`,
    String.raw`(?<![A-Za-z0-9_-])(?:rmSync|unlinkSync|rmdirSync)(?![A-Za-z0-9_-])`,
    String.raw`\bpromises\.(?:rm|unlink|rmdir)\b`,
    String.raw`\bSHFileOperationW?\b`,
    String.raw`\bos\.(?:remove|unlink|rmdir|removedirs|system|popen)\b`,
    String.raw`\bshutil\.rmtree\b`,
    String.raw`\brmtree\b`,
    String.raw`\bsubprocess\b`,
    String.raw`\bFileUtils\.rm(?:_r|_rf)?\b`,
    String.raw`\brm_rf\b`,
    String.raw`\bFile\.delete\b`,
  ].join("|"),
  "i",
);

const hasDeleteSyntax = (text: string): boolean => DELETE_SYNTAX_BACKSTOP_RE.test(text);

const JS_DELETE_RE =
  /\b(?:fs\.)?(?:rm|rmSync|unlink|unlinkSync|rmdir|rmdirSync)\b|\bDeno\.(?:remove|removeSync|unlink|unlinkSync)\b|\bpromises\.(?:rm|unlink|rmdir)\b|\brimraf\b|\bSHFileOperationW?\b/i;

const PYTHON_DELETE_RE =
  /\b(?:os\.(?:remove|unlink|rmdir|removedirs|system|popen)|shutil\.rmtree|rmtree|subprocess)\b|\.(?:unlink|rmdir)\s*\(/i;

const SCRIPT_DELETE_RE =
  /\b(?:unlink|rmdir|rmtree|rm_rf|remove_(?:tree|dir|entry)(?:_secure)?|FileUtils\.(?:rm\w*|remove\w*)|File\.delete)\b|\.delete\s*\(/i;

const normalizeVerb = (token: string): string => {
  const withoutPsModule = token.includes("\\") ? token.slice(token.lastIndexOf("\\") + 1) : token;
  const slashIndex = Math.max(withoutPsModule.lastIndexOf("/"), withoutPsModule.lastIndexOf("\\"));
  const base = (slashIndex >= 0 ? withoutPsModule.slice(slashIndex + 1) : withoutPsModule)
    .replace(/[. ]+$/, "")
    .toLowerCase();
  return base.replace(/\.(?:exe|cmd|bat|com|ps1)$/, "");
};

function hasUnbalancedQuotes(text: string): boolean {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < text.length && (text[i + 1] === '"' || text[i + 1] === "\\")) {
        i += 1;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    }
  }
  return quote !== null;
}

/** Extracts `$(...)`, `<(...)`, `>(...)`, and backtick command substitutions outside single quotes. */
function extractCommandSubstitutions(command: string): {
  readonly substitutions: ReadonlyArray<string>;
  readonly unbalanced: boolean;
} {
  const substitutions: Array<string> = [];
  let quote: "'" | '"' | null = null;
  let unbalanced = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (
        ch === "\\" &&
        i + 1 < command.length &&
        (command[i + 1] === '"' || command[i + 1] === "\\")
      ) {
        i += 1;
        continue;
      }
      if (ch === '"') {
        quote = null;
        continue;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }

    if ((ch === "$" || ch === "<" || ch === ">") && command[i + 1] === "(") {
      let depth = 1;
      let innerQuote: "'" | '"' | null = null;
      let j = i + 2;
      for (; j < command.length && depth > 0; j += 1) {
        const inner = command[j]!;
        if (innerQuote === "'") {
          if (inner === "'") innerQuote = null;
          continue;
        }
        if (innerQuote === '"') {
          if (inner === "\\" && j + 1 < command.length) {
            j += 1;
            continue;
          }
          if (inner === '"') innerQuote = null;
          continue;
        }
        if (inner === "'" || inner === '"') {
          innerQuote = inner;
        } else if (inner === "(") {
          depth += 1;
        } else if (inner === ")") {
          depth -= 1;
        }
      }
      if (depth !== 0) {
        unbalanced = true;
        substitutions.push(command.slice(i + 2));
        break;
      }
      substitutions.push(command.slice(i + 2, j - 1));
      i = j - 1;
      continue;
    }

    if (ch === "`") {
      let j = i + 1;
      for (; j < command.length; j += 1) {
        if (command[j] === "\\" && j + 1 < command.length) {
          j += 1;
          continue;
        }
        if (command[j] === "`") break;
      }
      if (j >= command.length) {
        unbalanced = true;
        substitutions.push(command.slice(i + 1));
        break;
      }
      substitutions.push(command.slice(i + 1, j));
      i = j;
    }
  }

  return { substitutions, unbalanced };
}

function splitCommandSteps(command: string): ReadonlyArray<CommandStep> {
  const steps: Array<CommandStep> = [];
  let quote: "'" | '"' | null = null;
  let parenDepth = 0;
  let start = 0;
  let nextReceivedPipe = false;

  const pushStep = (end: number, pipeForNext: boolean) => {
    const raw = command.slice(start, end).trim();
    if (raw.length > 0) {
      steps.push({ raw, receivedPipe: nextReceivedPipe });
    }
    nextReceivedPipe = pipeForNext;
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (
        ch === "\\" &&
        i + 1 < command.length &&
        (command[i + 1] === '"' || command[i + 1] === "\\")
      ) {
        i += 1;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
      continue;
    }
    if (parenDepth > 0) continue;

    if (ch === ";" || ch === "\n" || ch === "\r") {
      pushStep(i, false);
      start = i + 1;
      continue;
    }
    if (ch === "&" && command[i + 1] === "&") {
      pushStep(i, false);
      i += 1;
      start = i + 1;
      continue;
    }
    if (ch === "|" && command[i + 1] === "|") {
      pushStep(i, false);
      i += 1;
      start = i + 1;
      continue;
    }
    if (ch === "|") {
      pushStep(i, true);
      start = i + 1;
      continue;
    }
    if (ch === "&") {
      // Do not split on redirections (`2>&1`, `>&2`, `&>`), or PowerShell call operator `& cmd`.
      const prev = i > 0 ? command[i - 1] : "";
      const next = command[i + 1] ?? "";
      const beforeInStep = command.slice(start, i).trim();
      if (prev === ">" || next === ">" || beforeInStep.length === 0) {
        continue;
      }
      pushStep(i, false);
      start = i + 1;
    }
  }

  pushStep(command.length, false);
  return steps;
}

function tokenizeStep(step: string): ReadonlyArray<Token> {
  const tokens: Array<Token> = [];
  let i = 0;

  while (i < step.length) {
    while (i < step.length && /\s/.test(step[i]!)) i += 1;
    if (i >= step.length) break;

    const start = i;
    let value = "";
    let quoted: Token["quoted"] = "none";
    let sawSingle = false;
    let sawDouble = false;

    while (i < step.length) {
      const ch = step[i]!;
      if (/\s/.test(ch)) break;
      if (ch === "'") {
        sawSingle = true;
        i += 1;
        while (i < step.length && step[i] !== "'") {
          value += step[i]!;
          i += 1;
        }
        if (i < step.length && step[i] === "'") i += 1;
        continue;
      }
      if (ch === '"') {
        sawDouble = true;
        i += 1;
        while (i < step.length && step[i] !== '"') {
          if (
            step[i] === "\\" &&
            i + 1 < step.length &&
            (step[i + 1] === '"' || step[i + 1] === "\\")
          ) {
            value += step[i + 1]!;
            i += 2;
            continue;
          }
          value += step[i]!;
          i += 1;
        }
        if (i < step.length && step[i] === '"') i += 1;
        continue;
      }
      value += ch;
      i += 1;
    }

    if (sawSingle && !sawDouble) quoted = "single";
    else if (sawDouble) quoted = "double";

    tokens.push({ raw: step.slice(start, i), value, quoted });
  }

  return tokens;
}

function stepHasOpaqueSyntax(step: string): string | null {
  if (hasUnbalancedQuotes(step)) return "unbalanced quotes";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < step.length; i += 1) {
    const ch = step[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < step.length && (step[i + 1] === '"' || step[i + 1] === "\\")) {
        i += 1;
        continue;
      }
      if (ch === '"') {
        quote = null;
        continue;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }

    if (ch === "$" && step[i + 1] === "(") return "command substitution $(...)";
    if (ch === "$" && step[i + 1] === "{") return "variable expansion ${...}";
    if (ch === "`") return "backtick substitution";
    if (quote === null && ch === "<" && step[i + 1] === "<") return "heredoc redirection";
  }
  if (CMD_ENV_VAR_RE.test(step)) return "environment variable expansion %VAR%";
  return null;
}

function stepHasCompoundOrGroupingSyntax(step: string): boolean {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < step.length; i += 1) {
    const ch = step[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < step.length && (step[i + 1] === '"' || step[i + 1] === "\\")) {
        i += 1;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (
      ch === "(" ||
      ch === ")" ||
      ch === "{" ||
      ch === "}" ||
      ch === ";" ||
      ch === "\n" ||
      ch === "\r" ||
      ch === "|"
    ) {
      return true;
    }
  }
  return false;
}

function stripLeadingWrappers(tokens: ReadonlyArray<Token>): ReadonlyArray<Token> {
  let index = 0;
  while (index < tokens.length) {
    const tok = tokens[index]!;
    if (tok.quoted === "none" && (tok.value === "&" || tok.value === ".")) {
      index += 1;
      continue;
    }
    if (tok.quoted === "none" && ENV_ASSIGNMENT_RE.test(tok.value)) {
      index += 1;
      continue;
    }
    const verb = normalizeVerb(tok.value);
    if (WRAPPER_VERBS.has(verb)) {
      let probe = index + 1;
      let changesDir = false;
      while (probe < tokens.length && tokens[probe]!.value.startsWith("-")) {
        const flag = tokens[probe]!.value;
        if (
          (verb === "env" &&
            (flag === "-C" ||
              flag.startsWith("-C") ||
              flag === "--chdir" ||
              flag.startsWith("--chdir="))) ||
          (verb === "sudo" &&
            (flag === "-D" ||
              flag.startsWith("-D") ||
              flag === "--chdir" ||
              flag.startsWith("--chdir=") ||
              flag === "-R" ||
              flag.startsWith("-R") ||
              flag === "--chroot" ||
              flag.startsWith("--chroot=")))
        ) {
          changesDir = true;
          break;
        }
        probe += 1;
        if (
          (verb === "sudo" && (flag === "-u" || flag === "-g" || flag === "-C")) ||
          (verb === "env" && flag === "-u") ||
          (verb === "nice" && flag === "-n") ||
          (verb === "ionice" && (flag === "-c" || flag === "-n"))
        ) {
          probe += 1;
        }
      }
      if (changesDir) {
        return tokens.slice(index);
      }
      index = probe;
      continue;
    }
    if (verb === "timeout") {
      index += 1;
      while (index < tokens.length && tokens[index]!.value.startsWith("-")) {
        index += 1;
      }
      if (index < tokens.length) index += 1;
      continue;
    }
    // Unwrap package runners only when invoking rimraf directly.
    if (verb === "npx" || verb === "pnpx" || verb === "bunx") {
      let probe = index + 1;
      while (probe < tokens.length && tokens[probe]!.value.startsWith("-")) probe += 1;
      if (probe < tokens.length && normalizeVerb(tokens[probe]!.value) === "rimraf") {
        return tokens.slice(probe);
      }
      break;
    }
    if (
      (verb === "pnpm" || verb === "yarn") &&
      index + 2 < tokens.length &&
      tokens[index + 1]!.value.toLowerCase() === "dlx" &&
      normalizeVerb(tokens[index + 2]!.value) === "rimraf"
    ) {
      return tokens.slice(index + 2);
    }
    break;
  }
  return tokens.slice(index);
}

function isWhatIfEnabled(tokens: ReadonlyArray<Token>): boolean {
  return tokens.some((tok) => {
    const lower = tok.value.toLowerCase();
    return lower === "-whatif" || lower === "-wi" || lower === "-whatif:$true";
  });
}

type ParsedDeleteOperands =
  | { readonly kind: "ok"; readonly operands: ReadonlyArray<string> }
  | { readonly kind: "deny"; readonly reason: string; readonly offender: string };

function parseDeleteOperands(
  verb: string,
  args: ReadonlyArray<Token>,
  stepRaw: string,
): ParsedDeleteOperands {
  const operands: Array<string> = [];
  const isCmdBuiltin = CMD_DELETE_BUILTINS.has(verb);
  const isPowerShellVerb = POWERSHELL_DELETE_VERBS.has(verb);
  const isShred = verb === "shred";
  let endOfFlags = false;

  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!;
    const value = tok.value;

    if (endOfFlags) {
      operands.push(value);
      continue;
    }
    if (tok.quoted === "none" && value === "--") {
      endOfFlags = true;
      continue;
    }

    if (isPowerShellVerb && tok.quoted === "none") {
      const lower = value.toLowerCase();
      const colonIndex = lower.indexOf(":");
      const flagHead = colonIndex > 0 ? lower.slice(0, colonIndex) : lower;
      if (PS_PATH_FLAG_RE.test(flagHead)) {
        if (colonIndex > 0) {
          operands.push(value.slice(colonIndex + 1));
        } else if (i + 1 < args.length) {
          operands.push(args[i + 1]!.value);
          i += 1;
        } else {
          return {
            kind: "deny",
            reason: `PowerShell flag "${value}" has no path value`,
            offender: stepRaw,
          };
        }
        continue;
      }
      if (PS_FILTER_FLAG_RE.test(flagHead)) {
        const filterValue = colonIndex > 0 ? value.slice(colonIndex + 1) : args[i + 1]?.value;
        if (colonIndex < 0 && i + 1 < args.length) {
          i += 1;
        }
        if (
          filterValue === undefined ||
          filterValue.length === 0 ||
          PS_FILTER_WILDCARD_RE.test(filterValue)
        ) {
          return {
            kind: "deny",
            reason: `PowerShell filter flag "${value}" contains wildcards or opaque syntax`,
            offender: filterValue ?? value,
          };
        }
        continue;
      }
      if (PS_VALUE_FLAGS.has(flagHead)) {
        if (colonIndex < 0 && i + 1 < args.length) {
          i += 1;
        }
        continue;
      }
      if (colonIndex > 0 && value.startsWith("-") && !PS_SAFE_SWITCH_FLAGS.has(flagHead)) {
        return {
          kind: "deny",
          reason: `Unrecognized PowerShell parameterized flag "${value}" in delete command`,
          offender: value,
        };
      }
    }

    if (isCmdBuiltin && tok.quoted === "none" && CMD_SWITCH_RE.test(value)) {
      continue;
    }

    if (isShred && tok.quoted === "none" && SHRED_VALUE_FLAGS.has(value.toLowerCase())) {
      i += 1;
      continue;
    }

    if (tok.quoted === "none" && value.startsWith("-") && value.length > 1) {
      continue;
    }

    operands.push(value);
  }

  return { kind: "ok", operands };
}

function extractScriptArg(
  args: ReadonlyArray<Token>,
  valueFlags: ReadonlySet<string>,
  options?: {
    readonly allowPlusFlags?: boolean;
    readonly allowSlashFlags?: boolean;
    readonly skipSubcommandRun?: boolean;
    readonly abortFlags?: ReadonlySet<string>;
  },
): string | undefined {
  let endOfFlags = false;
  let skippedRun = false;
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!;
    if (!endOfFlags && tok.quoted === "none") {
      if (tok.value === "--") {
        endOfFlags = true;
        continue;
      }
      if (options?.abortFlags?.has(tok.value)) {
        return undefined;
      }
      const isFlag =
        (tok.value.startsWith("-") && tok.value.length > 1) ||
        (options?.allowPlusFlags === true && tok.value.startsWith("+") && tok.value.length > 1) ||
        (options?.allowSlashFlags === true && tok.value.startsWith("/") && tok.value.length > 1);
      if (isFlag) {
        const lower = tok.value.toLowerCase();
        if (!lower.includes("=") && !lower.includes(":") && valueFlags.has(lower)) {
          i += 1;
        }
        continue;
      }
    }
    if (
      options?.skipSubcommandRun === true &&
      !skippedRun &&
      tok.quoted === "none" &&
      tok.value.toLowerCase() === "run"
    ) {
      skippedRun = true;
      continue;
    }
    return tok.value;
  }
  return undefined;
}

const POSIX_SHELL_VALUE_FLAGS = new Set(["-o", "+o"]);
const JS_VALUE_FLAGS = new Set([
  "-r",
  "--require",
  "--import",
  "--loader",
  "-c",
  "--conditions",
  "--env-file",
  "--env-file-if-exists",
  "--inspect-port",
  "--max-old-space-size",
  "--config",
  "--import-map",
]);
const PYTHON_VALUE_FLAGS = new Set(["-w", "-x", "--check-hash-based-pycs"]);
const PYTHON_ABORT_FLAGS = new Set(["-m", "-c"]);
const SCRIPT_LANG_VALUE_FLAGS = new Set(["-i", "-m", "-c", "-d"]);
const POWERSHELL_VALUE_FLAGS = new Set([
  "-executionpolicy",
  "-ep",
  "-windowstyle",
  "-w",
  "-inputformat",
  "-if",
  "-outputformat",
  "-of",
  "-workingdirectory",
  "-wd",
  "-configurationname",
  "-settingsfile",
]);

function stepCreatesLink(verb: string, args: ReadonlyArray<Token>, trimmed: string): boolean {
  if (verb === "ln" || verb === "mklink") return true;
  if (verb === "cmd" && /\bmklink\b/i.test(trimmed)) return true;
  if ((verb === "new-item" || verb === "ni") && PS_LINK_ITEM_TYPE_RE.test(trimmed)) return true;
  if (
    verb === "fsutil" &&
    args[0]?.value.toLowerCase() === "hardlink" &&
    args[1]?.value.toLowerCase() === "create"
  ) {
    return true;
  }
  return false;
}

function stepAssignsGitEnvVar(
  rawTokens: ReadonlyArray<Token>,
  unwrapped: ReadonlyArray<Token>,
): boolean {
  const leadingTokens = rawTokens.slice(0, rawTokens.length - unwrapped.length);
  if (leadingTokens.some((tok) => GIT_TREE_ENV_RE.test(tok.value))) {
    return true;
  }
  const head = unwrapped[0];
  if (head === undefined) return false;
  if (
    PS_GIT_ENV_VAR_RE.test(head.value) &&
    (head.value.includes("=") || unwrapped[1]?.value === "=")
  ) {
    return true;
  }
  const verb = normalizeVerb(head.value);
  const args = unwrapped.slice(1);
  if (ENV_ASSIGN_BUILTINS.has(verb)) {
    return args.some((tok) => GIT_TREE_ENV_RE.test(tok.value));
  }
  if (verb === "set-item" || verb === "si" || verb === "new-item" || verb === "ni") {
    return args.some((tok) => PS_ENV_DRIVE_GIT_RE.test(tok.value));
  }
  return false;
}

function parseRedirections(args: ReadonlyArray<Token>): {
  readonly cleanedArgs: ReadonlyArray<Token>;
  readonly hasStdinRedirect: boolean;
} {
  const cleanedArgs: Array<Token> = [];
  let hasStdinRedirect = false;
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!;
    if (tok.quoted === "none") {
      if (/^(?:0?<|<<|<<<)/.test(tok.value)) {
        hasStdinRedirect = true;
        if (/^(?:0?<|<<|<<<)$/.test(tok.value) && i + 1 < args.length) {
          i += 1;
        }
        continue;
      }
      if (/^(?:\d*|&)>>?(?:&\d+)?/.test(tok.value)) {
        if (/^(?:\d*|&)>>?$/.test(tok.value) && i + 1 < args.length) {
          i += 1;
        }
        continue;
      }
    }
    cleanedArgs.push(tok);
  }
  return { cleanedArgs, hasStdinRedirect };
}

function isPlainStringLiteral(tok: Token): boolean {
  if (tok.quoted === "single") {
    return (
      tok.raw.length >= 2 &&
      tok.raw.startsWith("'") &&
      tok.raw.endsWith("'") &&
      tok.raw.indexOf("'", 1) === tok.raw.length - 1
    );
  }
  if (tok.quoted === "double") {
    if (tok.raw.length < 2 || !tok.raw.startsWith('"') || !tok.raw.endsWith('"')) {
      return false;
    }
    for (let i = 1; i < tok.raw.length - 1; i += 1) {
      if (tok.raw[i] === "\\" && i + 1 < tok.raw.length - 1) {
        i += 1;
        continue;
      }
      if (tok.raw[i] === '"') return false;
    }
    return !/[$`%]/.test(tok.value);
  }
  return false;
}

/** Validates every script-file token inside an inline payload (`-c`, `-Command`, `iex '...'`). */
function validateScriptsInPayload(
  text: string,
  stepRaw: string,
  validateScriptPath: (scriptPath: string, stepRaw: string) => DeleteGuardResult | null,
): DeleteGuardResult | null {
  for (const tok of tokenizeStep(text)) {
    const candidate = tok.value
      .replace(/^\(+/, "")
      .replace(/^[&.]+(?=[^.\\/])/, "")
      .replace(/[;|&)]+$/, "");
    if (!SCRIPT_FILE_EXT_RE.test(candidate)) continue;
    const verdict = validateScriptPath(candidate, stepRaw);
    if (verdict !== null) return verdict;
  }
  return null;
}

function classifyNestedInterpreter(
  verb: string,
  args: ReadonlyArray<Token>,
  stepRaw: string,
  receivedPipe: boolean,
  validateScriptPath: (scriptPath: string, stepRaw: string) => DeleteGuardResult | null,
): DeleteGuardResult | null {
  if (POWERSHELL_BINARIES.has(verb)) {
    const { cleanedArgs, hasStdinRedirect } = parseRedirections(args);
    for (const tok of cleanedArgs) {
      if (tok.quoted === "none" && isPowerShellEncodedCommandFlag(tok.value)) {
        return {
          kind: "deny",
          reason: "PowerShell -EncodedCommand is opaque and blocked by the delete guard",
          offender: stepRaw,
        };
      }
      if (tok.quoted === "none" && isPowerShellFileFlag(tok.value)) {
        return {
          kind: "deny",
          reason: "PowerShell -File script execution is opaque and blocked by the delete guard",
          offender: stepRaw,
        };
      }
    }
    const restText = cleanedArgs.map((tok) => tok.value).join(" ");
    const commandFlagIndex = cleanedArgs.findIndex(
      (tok) => tok.quoted === "none" && PS_COMMAND_FLAG_RE.test(tok.value),
    );
    const hasCommandFlag = commandFlagIndex >= 0;
    if (hasCommandFlag || cleanedArgs.length > 0) {
      if (
        hasDeleteSyntax(restText) ||
        PIPE_TO_IEX_RE.test(restText) ||
        NESTED_IEX_EXPR_RE.test(restText) ||
        hasBase64EvalPayload(restText) ||
        (hasCommandFlag && /[$`%]/.test(restText))
      ) {
        return {
          kind: "deny",
          reason: "Nested PowerShell command carrying a delete or opaque eval is blocked",
          offender: stepRaw,
        };
      }
    }
    if (hasCommandFlag) {
      const cmdArg = cleanedArgs[commandFlagIndex + 1]?.value;
      if ((receivedPipe || hasStdinRedirect) && (cmdArg === undefined || cmdArg === "-")) {
        return {
          kind: "deny",
          reason: `Piped or redirected script into "${verb}" is opaque and blocked by the delete guard`,
          offender: stepRaw,
        };
      }
      const payloadVerdict = validateScriptsInPayload(
        cleanedArgs
          .slice(commandFlagIndex + 1)
          .map((tok) => tok.value)
          .join(" "),
        stepRaw,
        validateScriptPath,
      );
      if (payloadVerdict !== null) return payloadVerdict;
    } else {
      const scriptArg = extractScriptArg(cleanedArgs, POWERSHELL_VALUE_FLAGS, {
        allowSlashFlags: true,
      });
      if ((receivedPipe || hasStdinRedirect) && (scriptArg === undefined || scriptArg === "-")) {
        return {
          kind: "deny",
          reason: `Piped or redirected script into "${verb}" is opaque and blocked by the delete guard`,
          offender: stepRaw,
        };
      }
      if (scriptArg !== undefined && SCRIPT_FILE_EXT_RE.test(scriptArg)) {
        const scriptVerdict = validateScriptPath(scriptArg, stepRaw);
        if (scriptVerdict !== null) return scriptVerdict;
      }
    }
    return { kind: "none" };
  }

  if (NESTED_POSIX_SHELLS.has(verb)) {
    const { cleanedArgs, hasStdinRedirect } = parseRedirections(args);
    let hasDashC = false;
    let hasDashS = false;
    for (const tok of cleanedArgs) {
      if (
        tok.quoted === "none" &&
        tok.value.startsWith("-") &&
        !tok.value.startsWith("--") &&
        tok.value.includes("c")
      ) {
        hasDashC = true;
        break;
      }
      if (tok.quoted === "none" && tok.value === "--command") {
        hasDashC = true;
        break;
      }
      if (
        tok.quoted === "none" &&
        tok.value.startsWith("-") &&
        !tok.value.startsWith("--") &&
        tok.value.includes("s")
      ) {
        hasDashS = true;
      }
    }
    if (hasDashC) {
      const restText = cleanedArgs.map((tok) => tok.value).join(" ");
      if (
        hasDeleteSyntax(restText) ||
        PIPE_TO_IEX_RE.test(restText) ||
        hasBase64EvalPayload(restText) ||
        /[$`%]/.test(restText)
      ) {
        return {
          kind: "deny",
          reason: `Nested shell invocation (${verb} -c) carrying a delete or opaque eval is blocked`,
          offender: stepRaw,
        };
      }
      const payloadVerdict = validateScriptsInPayload(restText, stepRaw, validateScriptPath);
      if (payloadVerdict !== null) return payloadVerdict;
    } else {
      const scriptArg = extractScriptArg(cleanedArgs, POSIX_SHELL_VALUE_FLAGS, {
        allowPlusFlags: true,
      });
      if (
        (receivedPipe || hasStdinRedirect) &&
        (scriptArg === undefined || scriptArg === "-" || hasDashS)
      ) {
        return {
          kind: "deny",
          reason: `Piped or redirected script into "${verb}" is opaque and blocked by the delete guard`,
          offender: stepRaw,
        };
      }
      if (scriptArg !== undefined) {
        const scriptVerdict = validateScriptPath(scriptArg, stepRaw);
        if (scriptVerdict !== null) return scriptVerdict;
      }
    }
    return { kind: "none" };
  }

  if (verb === "cmd") {
    const slashCIndex = args.findIndex(
      (tok) => tok.quoted === "none" && /^(?:\/\/?|-)[ck]$/i.test(tok.value),
    );
    if (
      (slashCIndex < 0 || slashCIndex === args.length - 1) &&
      (receivedPipe || parseRedirections(args).hasStdinRedirect)
    ) {
      return {
        kind: "deny",
        reason: 'Piped or redirected script into "cmd" is opaque and blocked by the delete guard',
        offender: stepRaw,
      };
    }
    if (slashCIndex >= 0) {
      const payloadVerdict = validateScriptsInPayload(
        args
          .slice(slashCIndex + 1)
          .map((tok) => tok.value)
          .join(" "),
        stepRaw,
        validateScriptPath,
      );
      if (payloadVerdict !== null) return payloadVerdict;
      const restText = args.map((tok) => tok.value).join(" ");
      if (
        hasDeleteSyntax(restText) ||
        PIPE_TO_IEX_RE.test(restText) ||
        hasBase64EvalPayload(restText) ||
        CMD_ENV_VAR_RE.test(restText)
      ) {
        return {
          kind: "deny",
          reason: "Nested cmd /c carrying a delete is blocked",
          offender: stepRaw,
        };
      }
      let targetArgs = args.slice(slashCIndex + 1);
      if (targetArgs[0]?.value.toLowerCase() === "call") {
        targetArgs = targetArgs.slice(1);
      }
      const firstTarget = targetArgs[0];
      if (firstTarget !== undefined) {
        if (SCRIPT_FILE_EXT_RE.test(firstTarget.value)) {
          const scriptVerdict = validateScriptPath(firstTarget.value, stepRaw);
          if (scriptVerdict !== null) return scriptVerdict;
        } else if (firstTarget.quoted !== "none") {
          let innerTokens = tokenizeStep(firstTarget.value);
          if (innerTokens[0]?.value.toLowerCase() === "call") {
            innerTokens = innerTokens.slice(1);
          }
          const innerFirst = innerTokens[0];
          if (innerFirst !== undefined && SCRIPT_FILE_EXT_RE.test(innerFirst.value)) {
            const scriptVerdict = validateScriptPath(innerFirst.value, stepRaw);
            if (scriptVerdict !== null) return scriptVerdict;
          }
        }
      }
    }
    return { kind: "none" };
  }

  if (verb === "call") {
    const target = args[0]?.value;
    if (target !== undefined && SCRIPT_FILE_EXT_RE.test(target)) {
      const scriptVerdict = validateScriptPath(target, stepRaw);
      if (scriptVerdict !== null) return scriptVerdict;
    }
    return { kind: "none" };
  }

  if (verb === "start-process" || verb === "start" || verb === "saps") {
    let explicitFilePath: string | undefined;
    let hasWorkingDirOverride = false;
    const positional: Array<Token> = [];
    for (let i = 0; i < args.length; i += 1) {
      const tok = args[i]!;
      if (tok.quoted === "none" && (tok.value.startsWith("-") || tok.value.startsWith("/"))) {
        const lower = tok.value.toLowerCase();
        const colonIndex = lower.indexOf(":");
        const flagHead = colonIndex > 0 ? lower.slice(0, colonIndex) : lower;
        if (START_PROCESS_FILEPATH_FLAG_RE.test(flagHead)) {
          explicitFilePath = colonIndex > 0 ? tok.value.slice(colonIndex + 1) : args[i + 1]?.value;
          if (colonIndex < 0 && i + 1 < args.length) i += 1;
          continue;
        }
        if (flagHead === "-workingdirectory" || flagHead === "-wd" || flagHead === "/d") {
          hasWorkingDirOverride = true;
          if (colonIndex < 0 && i + 1 < args.length) i += 1;
          continue;
        }
        if (colonIndex < 0 && START_PROCESS_VALUE_FLAGS.has(flagHead) && i + 1 < args.length) {
          i += 1;
        }
        continue;
      }
      positional.push(tok);
    }

    const candidates: Array<string> = [];
    if (explicitFilePath !== undefined) {
      candidates.push(explicitFilePath);
    } else if (positional.length > 0) {
      candidates.push(positional[0]!.value);
      if (
        verb === "start" &&
        positional.length > 1 &&
        positional[0]!.quoted !== "none" &&
        !SCRIPT_FILE_EXT_RE.test(positional[0]!.value)
      ) {
        candidates.push(positional[1]!.value);
      }
    }

    for (const target of candidates) {
      if (SCRIPT_FILE_EXT_RE.test(target)) {
        if (hasWorkingDirOverride) {
          return {
            kind: "deny",
            reason: `Launcher "${verb}" with working directory override and script "${target}" is blocked`,
            offender: stepRaw,
          };
        }
        const scriptVerdict = validateScriptPath(target, stepRaw);
        if (scriptVerdict !== null) return scriptVerdict;
      }
    }
    return { kind: "none" };
  }

  if (JS_INTERPRETERS.has(verb)) {
    const { cleanedArgs, hasStdinRedirect } = parseRedirections(args);
    const hasEval = cleanedArgs.some(
      (tok) =>
        tok.quoted === "none" &&
        (tok.value === "-e" ||
          tok.value === "--eval" ||
          tok.value === "-p" ||
          tok.value === "--print" ||
          tok.value === "eval"),
    );
    if (hasEval) {
      const restText = cleanedArgs.map((tok) => tok.value).join(" ");
      if (
        JS_DELETE_RE.test(restText) ||
        hasDeleteSyntax(restText) ||
        hasBase64EvalPayload(restText)
      ) {
        return {
          kind: "deny",
          reason: `Inline ${verb} script carrying a filesystem delete or opaque eval is blocked`,
          offender: stepRaw,
        };
      }
    } else {
      const scriptArg = extractScriptArg(cleanedArgs, JS_VALUE_FLAGS, {
        skipSubcommandRun: verb === "bun" || verb === "deno",
      });
      if ((receivedPipe || hasStdinRedirect) && (scriptArg === undefined || scriptArg === "-")) {
        return {
          kind: "deny",
          reason: `Piped or redirected script into "${verb}" is opaque and blocked by the delete guard`,
          offender: stepRaw,
        };
      }
      if (scriptArg !== undefined) {
        const scriptVerdict = validateScriptPath(scriptArg, stepRaw);
        if (scriptVerdict !== null) return scriptVerdict;
      }
    }
    return { kind: "none" };
  }

  if (PYTHON_BINARIES_RE.test(verb)) {
    const { cleanedArgs, hasStdinRedirect } = parseRedirections(args);
    const hasDashC = cleanedArgs.some((tok) => tok.quoted === "none" && tok.value === "-c");
    if (hasDashC) {
      const restText = cleanedArgs.map((tok) => tok.value).join(" ");
      if (
        PYTHON_DELETE_RE.test(restText) ||
        hasDeleteSyntax(restText) ||
        hasBase64EvalPayload(restText)
      ) {
        return {
          kind: "deny",
          reason: "Inline Python script carrying a filesystem delete or opaque eval is blocked",
          offender: stepRaw,
        };
      }
    } else {
      const hasDashM = cleanedArgs.some(
        (tok) => tok.quoted === "none" && (tok.value === "-m" || tok.value.startsWith("-m")),
      );
      const scriptArg = extractScriptArg(cleanedArgs, PYTHON_VALUE_FLAGS, {
        abortFlags: PYTHON_ABORT_FLAGS,
      });
      if (
        !hasDashM &&
        (receivedPipe || hasStdinRedirect) &&
        (scriptArg === undefined || scriptArg === "-")
      ) {
        return {
          kind: "deny",
          reason: `Piped or redirected script into "${verb}" is opaque and blocked by the delete guard`,
          offender: stepRaw,
        };
      }
      if (scriptArg !== undefined) {
        const scriptVerdict = validateScriptPath(scriptArg, stepRaw);
        if (scriptVerdict !== null) return scriptVerdict;
      }
    }
    return { kind: "none" };
  }

  if (verb === "perl" || verb === "ruby" || verb === "php") {
    const { cleanedArgs, hasStdinRedirect } = parseRedirections(args);
    const hasInline = cleanedArgs.some(
      (tok) =>
        tok.quoted === "none" && (tok.value === "-e" || tok.value === "-E" || tok.value === "-r"),
    );
    if (hasInline) {
      const restText = cleanedArgs.map((tok) => tok.value).join(" ");
      if (
        SCRIPT_DELETE_RE.test(restText) ||
        hasDeleteSyntax(restText) ||
        hasBase64EvalPayload(restText)
      ) {
        return {
          kind: "deny",
          reason: `Inline ${verb} script carrying a filesystem delete or opaque eval is blocked`,
          offender: stepRaw,
        };
      }
    } else {
      const scriptArg = extractScriptArg(cleanedArgs, SCRIPT_LANG_VALUE_FLAGS);
      if ((receivedPipe || hasStdinRedirect) && (scriptArg === undefined || scriptArg === "-")) {
        return {
          kind: "deny",
          reason: `Piped or redirected script into "${verb}" is opaque and blocked by the delete guard`,
          offender: stepRaw,
        };
      }
      if (scriptArg !== undefined) {
        const scriptVerdict = validateScriptPath(scriptArg, stepRaw);
        if (scriptVerdict !== null) return scriptVerdict;
      }
    }
    return { kind: "none" };
  }

  if (verb === "source") {
    const scriptArg = args[0]?.value;
    if (scriptArg !== undefined) {
      const scriptVerdict = validateScriptPath(scriptArg, stepRaw);
      if (scriptVerdict !== null) return scriptVerdict;
    }
    return { kind: "none" };
  }

  if (verb === "iex" || verb === "invoke-expression") {
    if (receivedPipe) {
      return {
        kind: "deny",
        reason: `Piping into "${verb}" is opaque and blocked by the delete guard`,
        offender: stepRaw,
      };
    }
    if (args.length !== 1 || !isPlainStringLiteral(args[0]!)) {
      return {
        kind: "deny",
        reason: `Dynamic ${verb} with non-literal argument is opaque and blocked by the delete guard`,
        offender: stepRaw,
      };
    }
    const literalText = args[0]!.value;
    if (
      hasDeleteSyntax(literalText) ||
      PIPE_TO_IEX_RE.test(literalText) ||
      hasBase64EvalPayload(stepRaw)
    ) {
      return {
        kind: "deny",
        reason: `Dynamic ${verb} carrying a delete, expansion, or base64 eval is blocked`,
        offender: stepRaw,
      };
    }
    return validateScriptsInPayload(literalText, stepRaw, validateScriptPath) ?? { kind: "none" };
  }

  if (verb === "eval") {
    const restText = args.map((tok) => tok.value).join(" ");
    if (hasDeleteSyntax(restText) || hasBase64EvalPayload(stepRaw) || /[$`%]/.test(restText)) {
      return {
        kind: "deny",
        reason: `Dynamic ${verb} carrying a delete, expansion, or base64 eval is blocked`,
        offender: stepRaw,
      };
    }
    return validateScriptsInPayload(restText, stepRaw, validateScriptPath) ?? { kind: "none" };
  }

  if (SCRIPT_HOST_VERBS.has(verb)) {
    // Windows Script Host and mshta run any script or URL they are given, whatever its extension.
    const target = args.find((tok) => !(tok.quoted === "none" && /^[/-]/.test(tok.value)));
    if (target !== undefined) {
      const scriptVerdict = validateScriptPath(target.value, stepRaw);
      if (scriptVerdict !== null) return scriptVerdict;
    }
    return { kind: "none" };
  }

  if (verb === "invoke-command" || verb === "icm") {
    for (let i = 0; i < args.length; i += 1) {
      const tok = args[i]!;
      if (tok.quoted !== "none" || !tok.value.startsWith("-")) continue;
      const lower = tok.value.toLowerCase();
      const colonIndex = lower.indexOf(":");
      const flagHead = colonIndex > 0 ? lower.slice(0, colonIndex) : lower;
      if (flagHead.length >= 2 && "-filepath".startsWith(flagHead)) {
        const target = colonIndex > 0 ? tok.value.slice(colonIndex + 1) : args[i + 1]?.value;
        if (target === undefined) {
          return {
            kind: "deny",
            reason: `${verb} -FilePath has no literal target`,
            offender: stepRaw,
          };
        }
        const scriptVerdict = validateScriptPath(target, stepRaw);
        if (scriptVerdict !== null) return scriptVerdict;
      }
    }
    return { kind: "none" };
  }

  if (verb === "import-module" || verb === "ipmo") {
    for (const tok of args) {
      if (tok.quoted === "none" && tok.value.startsWith("-")) continue;
      if (/[\\/]/.test(tok.value) || /\.(?:psm1|psd1|ps1|dll)$/i.test(tok.value)) {
        const scriptVerdict = validateScriptPath(tok.value, stepRaw);
        if (scriptVerdict !== null) return scriptVerdict;
      }
    }
    return { kind: "none" };
  }

  if (verb === "xargs") {
    for (let i = 0; i < args.length; i += 1) {
      const tok = args[i]!;
      if (tok.quoted === "none" && tok.value.startsWith("-")) {
        if (
          tok.value === "-a" ||
          tok.value === "--arg-file" ||
          tok.value === "-E" ||
          tok.value === "-I" ||
          tok.value === "-n" ||
          tok.value === "-P" ||
          tok.value === "-L" ||
          tok.value === "-d" ||
          tok.value === "-s"
        ) {
          i += 1;
        }
        continue;
      }
      const targetVerb = normalizeVerb(tok.value);
      if (/[\\/]/.test(tok.value) || SCRIPT_FILE_EXT_RE.test(tok.value)) {
        const scriptVerdict = validateScriptPath(tok.value, stepRaw);
        if (scriptVerdict !== null) return scriptVerdict;
      }
      if (
        DIRECT_DELETE_VERBS.has(targetVerb) ||
        NESTED_POSIX_SHELLS.has(targetVerb) ||
        POWERSHELL_BINARIES.has(targetVerb) ||
        targetVerb === "cmd"
      ) {
        return {
          kind: "deny",
          reason: `xargs invoking "${targetVerb}" is blocked by the delete guard`,
          offender: stepRaw,
        };
      }
      break;
    }
    if (hasDeleteSyntax(stepRaw)) {
      return {
        kind: "deny",
        reason: "xargs carrying delete syntax is blocked by the delete guard",
        offender: stepRaw,
      };
    }
    return { kind: "none" };
  }

  if (verb === "find") {
    for (let i = 0; i < args.length; i += 1) {
      const lower = args[i]!.value.toLowerCase();
      if (lower === "-delete") {
        return {
          kind: "deny",
          reason: "find -delete is blocked by the delete guard",
          offender: stepRaw,
        };
      }
      if (
        (lower === "-exec" || lower === "-execdir" || lower === "-ok" || lower === "-okdir") &&
        i + 1 < args.length
      ) {
        const execTarget = args[i + 1]!.value;
        if (/[\\/]/.test(execTarget) || SCRIPT_FILE_EXT_RE.test(execTarget)) {
          const scriptVerdict = validateScriptPath(execTarget, stepRaw);
          if (scriptVerdict !== null) return scriptVerdict;
        }
        const execVerb = normalizeVerb(execTarget);
        if (
          DIRECT_DELETE_VERBS.has(execVerb) ||
          NESTED_POSIX_SHELLS.has(execVerb) ||
          POWERSHELL_BINARIES.has(execVerb) ||
          execVerb === "cmd"
        ) {
          return {
            kind: "deny",
            reason: `find ${lower} ${execVerb} is blocked by the delete guard`,
            offender: stepRaw,
          };
        }
      }
    }
    return { kind: "none" };
  }

  return null;
}

export function classifyDeleteCommand(input: DeleteGuardInput): DeleteGuardResult {
  try {
    return classifyDeleteCommandUnguarded(input);
  } catch {
    // A parser failure (e.g. stack overflow on deep nesting) must never let a command through.
    return {
      kind: "deny",
      reason: "the delete guard could not parse this command",
      offender: input.command,
    };
  }
}

function classifyDeleteCommandUnguarded(input: DeleteGuardInput): DeleteGuardResult {
  const command = input.command.trim();
  if (command.length === 0) return { kind: "none" };

  const isWin32 = input.platform === "win32";
  const powerShellSyntax = input.shell === undefined ? isWin32 : input.shell === "powershell";
  const pathImpl = isWin32 ? NodePath.win32 : NodePath.posix;
  const effectPath = isWin32 ? WIN32_PATH : POSIX_PATH;

  const isAbsoluteForPlatform = (candidate: string): boolean =>
    isWin32 ? WIN32_DRIVE_ABSOLUTE_RE.test(candidate) : candidate.startsWith("/");

  const withinRoot = (candidate: string, root: string): boolean =>
    isWin32
      ? isWithinRoot(effectPath, candidate.toLowerCase(), root.toLowerCase())
      : isWithinRoot(effectPath, candidate, root);

  const isFsRoot = (resolved: string): boolean =>
    isWin32
      ? pathImpl.dirname(resolved).toLowerCase() === resolved.toLowerCase()
      : pathImpl.dirname(resolved) === resolved;

  const resolvedRoots = input.roots
    .filter((root) => root.trim().length > 0 && isAbsoluteForPlatform(root))
    .map((root) => pathImpl.resolve(root))
    .filter((root) => !isFsRoot(root));
  const threadRoot = resolvedRoots[0];

  const rawHome = input.homeDir ?? NodeOS.homedir();
  const resolvedHome =
    rawHome.trim().length > 0 && isAbsoluteForPlatform(rawHome) ? pathImpl.resolve(rawHome) : null;

  const resolveRealPathWithAncestors = (
    candidate: string,
  ):
    | { readonly kind: "resolved"; readonly path: string }
    | { readonly kind: "invalid"; readonly raw: string }
    | null => {
    if (input.realPath === undefined) return null;
    let current = candidate;
    const trailingSegments: Array<string> = [];
    for (;;) {
      let resolved: string | undefined;
      try {
        resolved = input.realPath(current);
      } catch {
        resolved = undefined;
      }
      if (resolved !== undefined && resolved.trim().length > 0) {
        const stripped =
          isWin32 && /^\\\\\?\\[a-zA-Z]:[/\\]/.test(resolved) ? resolved.slice(4) : resolved;
        if (!isAbsoluteForPlatform(stripped)) {
          return { kind: "invalid", raw: resolved };
        }
        const normalized = pathImpl.resolve(stripped);
        if (trailingSegments.length === 0) {
          return { kind: "resolved", path: normalized };
        }
        return {
          kind: "resolved",
          path: pathImpl.resolve(normalized, ...trailingSegments.reverse()),
        };
      }
      const parent = pathImpl.dirname(current);
      if (parent === current) return null;
      const base = pathImpl.basename(current);
      if (base.length > 0) trailingSegments.push(base);
      current = parent;
    }
  };

  const effectiveRealRoots =
    input.realPath === undefined
      ? resolvedRoots
      : resolvedRoots.map((root) => {
          const resolved = resolveRealPathWithAncestors(root);
          return resolved?.kind === "resolved" && !isFsRoot(resolved.path) ? resolved.path : root;
        });

  const effectiveRealHome = (() => {
    if (resolvedHome === null) return null;
    if (input.realPath === undefined) return resolvedHome;
    const resolved = resolveRealPathWithAncestors(resolvedHome);
    return resolved?.kind === "resolved" && !isFsRoot(resolved.path) ? resolved.path : resolvedHome;
  })();

  // Fail closed on command substitutions `$(...)` / backticks carrying deletes.
  const { substitutions, unbalanced: subUnbalanced } = extractCommandSubstitutions(command);
  if (subUnbalanced && hasDeleteSyntax(command)) {
    return {
      kind: "deny",
      reason: "Unbalanced command substitution containing delete syntax",
      offender: command,
    };
  }
  for (const sub of substitutions) {
    if (hasDeleteSyntax(sub)) {
      return {
        kind: "deny",
        reason: "Command substitution containing a delete operation is blocked",
        offender: sub.trim() || command,
      };
    }
    const nestedVerdict = classifyDeleteCommand({
      ...input,
      command: sub,
    });
    if (nestedVerdict.kind === "deny") {
      return nestedVerdict;
    }
    if (nestedVerdict.kind === "allow") {
      return {
        kind: "deny",
        reason: "Command substitution containing a delete operation is blocked",
        offender: sub.trim() || command,
      };
    }
  }

  // Fail closed when quotes are unbalanced anywhere in a command mentioning delete syntax.
  if (hasUnbalancedQuotes(command) && hasDeleteSyntax(command)) {
    return {
      kind: "deny",
      reason: "Unbalanced quotes in command containing delete syntax",
      offender: command,
    };
  }

  const normalizedHookCwd =
    input.hookCwd.trim().length > 0 && isAbsoluteForPlatform(input.hookCwd)
      ? pathImpl.resolve(input.hookCwd)
      : null;

  let currentCwd: string | null | "tainted" = normalizedHookCwd;
  let sawAllowedDelete = false;
  let sawVerifiedSafeDelete = false;
  let sawLinkCreation = false;
  let sawGitEnvOverride = false;
  let sawDeletingGitCommand = false;
  let hasUnparsedCompoundStep = false;

  const validateScriptPath = (scriptPath: string, stepRaw: string): DeleteGuardResult | null => {
    if (scriptPath.length === 0 || scriptPath === "-") return null;
    if (
      FORBIDDEN_OPERAND_SYNTAX_RE.test(scriptPath) ||
      PS_DRIVE_PREFIX_RE.test(scriptPath) ||
      OPAQUE_OPERAND_RE.test(scriptPath) ||
      WIN32_DRIVE_RELATIVE_RE.test(scriptPath) ||
      isNetworkPath(scriptPath) ||
      (isWin32 && scriptPath.startsWith("/"))
    ) {
      return {
        kind: "deny",
        reason: `Script path "${scriptPath}" is opaque or outside workspace roots`,
        offender: stepRaw,
      };
    }
    if (resolvedRoots.length === 0) {
      return {
        kind: "deny",
        reason: "No workspace roots are configured for this thread",
        offender: stepRaw,
      };
    }

    let candidates: ReadonlyArray<string>;
    if (isAbsoluteForPlatform(scriptPath)) {
      candidates = [pathImpl.resolve(scriptPath)];
    } else {
      if (currentCwd === "tainted") {
        return {
          kind: "deny",
          reason: `Relative script path "${scriptPath}" follows a dynamic directory change`,
          offender: stepRaw,
        };
      }
      const bases = [currentCwd, normalizedHookCwd, threadRoot].filter(
        (base): base is string => base !== null && base !== undefined,
      );
      if (bases.length === 0) {
        return {
          kind: "deny",
          reason: `Cannot resolve relative script path "${scriptPath}" without a working directory`,
          offender: stepRaw,
        };
      }
      candidates = bases.map((base) => pathImpl.resolve(base, scriptPath));
    }

    for (const candidate of candidates) {
      if (!resolvedRoots.some((root) => withinRoot(candidate, root))) {
        return {
          kind: "deny",
          reason: `Script "${scriptPath}" resolves to "${candidate}" outside workspace roots`,
          offender: stepRaw,
        };
      }
      if (input.realPath !== undefined) {
        const realResolved = resolveRealPathWithAncestors(candidate);
        if (realResolved?.kind === "invalid") {
          return {
            kind: "deny",
            reason: `Could not verify real path "${realResolved.raw}" for script "${scriptPath}"`,
            offender: stepRaw,
          };
        }
        if (
          realResolved?.kind === "resolved" &&
          !effectiveRealRoots.some((root) => withinRoot(realResolved.path, root))
        ) {
          return {
            kind: "deny",
            reason: `Script "${scriptPath}" resolves via symlink/junction to "${realResolved.path}" outside workspace roots`,
            offender: stepRaw,
          };
        }
      }
    }

    return null;
  };

  const validateDeleteOperand = (
    operand: string,
    stepRaw: string,
    allowRootExact = false,
    overrideBase?: string,
  ): DeleteGuardResult | null => {
    if (operand.length === 0) {
      return {
        kind: "deny",
        reason: "Empty delete target operand",
        offender: stepRaw,
      };
    }
    if (FORBIDDEN_OPERAND_SYNTAX_RE.test(operand)) {
      return {
        kind: "deny",
        reason: `Delete target "${operand}" contains unsupported array, expression, or provider syntax`,
        offender: operand,
      };
    }
    if (PS_DRIVE_PREFIX_RE.test(operand)) {
      return {
        kind: "deny",
        reason: `Delete target "${operand}" uses a non-filesystem or drive-relative prefix`,
        offender: operand,
      };
    }
    if (OPAQUE_OPERAND_RE.test(operand)) {
      return {
        kind: "deny",
        reason: `Delete target "${operand}" contains shell expansion, home shorthand, or wildcard characters`,
        offender: operand,
      };
    }
    if (WIN32_DRIVE_RELATIVE_RE.test(operand)) {
      return {
        kind: "deny",
        reason: `Drive-relative delete target "${operand}" is ambiguous and blocked`,
        offender: operand,
      };
    }
    if (isNetworkPath(operand)) {
      return {
        kind: "deny",
        reason: `Network/UNC delete target "${operand}" is outside the workspace`,
        offender: operand,
      };
    }
    if (isWin32 && operand.startsWith("/")) {
      return {
        kind: "deny",
        reason: `POSIX-style path "${operand}" on Windows is outside workspace roots`,
        offender: operand,
      };
    }
    if (resolvedRoots.length === 0) {
      return {
        kind: "deny",
        reason: "No workspace roots are configured for this thread",
        offender: operand,
      };
    }

    let candidates: ReadonlyArray<string>;
    if (isAbsoluteForPlatform(operand)) {
      candidates = [pathImpl.resolve(operand)];
    } else if (overrideBase !== undefined) {
      candidates = [pathImpl.resolve(overrideBase, operand)];
    } else {
      if (currentCwd === "tainted") {
        return {
          kind: "deny",
          reason: `Relative delete target "${operand}" follows a dynamic directory change`,
          offender: operand,
        };
      }
      const bases = [currentCwd, normalizedHookCwd, threadRoot].filter(
        (base): base is string => base !== null && base !== undefined,
      );
      if (bases.length === 0) {
        return {
          kind: "deny",
          reason: `Cannot resolve relative delete target "${operand}" without a working directory`,
          offender: operand,
        };
      }
      candidates = bases.map((base) => pathImpl.resolve(base, operand));
    }

    for (const candidate of candidates) {
      if (isFsRoot(candidate)) {
        return {
          kind: "deny",
          reason: `Refusing to delete filesystem or drive root "${candidate}"`,
          offender: operand,
        };
      }
      if (resolvedHome !== null && withinRoot(resolvedHome, candidate)) {
        return {
          kind: "deny",
          reason: `Refusing to delete user home directory or its ancestor "${candidate}"`,
          offender: operand,
        };
      }
      if (!allowRootExact && resolvedRoots.some((root) => withinRoot(root, candidate))) {
        return {
          kind: "deny",
          reason: `Refusing to delete workspace root or its ancestor "${candidate}"`,
          offender: operand,
        };
      }
      if (!resolvedRoots.some((root) => withinRoot(candidate, root))) {
        return {
          kind: "deny",
          reason: `Delete target "${operand}" resolves to "${candidate}" outside workspace roots`,
          offender: operand,
        };
      }

      if (input.realPath !== undefined) {
        const realResolved = resolveRealPathWithAncestors(candidate);
        if (realResolved === null) {
          return {
            kind: "deny",
            reason: `Could not verify the real path for delete target "${operand}"`,
            offender: operand,
          };
        }
        if (realResolved.kind === "invalid") {
          return {
            kind: "deny",
            reason: `Could not verify real path "${realResolved.raw}" for delete target "${operand}"`,
            offender: operand,
          };
        }
        const realCandidate = realResolved.path;
        if (isFsRoot(realCandidate)) {
          return {
            kind: "deny",
            reason: `Delete target "${operand}" resolves via symlink/junction to filesystem root "${realCandidate}"`,
            offender: operand,
          };
        }
        if (effectiveRealHome !== null && withinRoot(effectiveRealHome, realCandidate)) {
          return {
            kind: "deny",
            reason: `Delete target "${operand}" resolves via symlink/junction to user home or its ancestor "${realCandidate}"`,
            offender: operand,
          };
        }
        if (!allowRootExact && effectiveRealRoots.some((root) => withinRoot(root, realCandidate))) {
          return {
            kind: "deny",
            reason: `Delete target "${operand}" resolves via symlink/junction to workspace root or its ancestor "${realCandidate}"`,
            offender: operand,
          };
        }
        if (!effectiveRealRoots.some((root) => withinRoot(realCandidate, root))) {
          return {
            kind: "deny",
            reason: `Delete target "${operand}" resolves via symlink/junction to "${realCandidate}" outside workspace roots`,
            offender: operand,
          };
        }
      }
    }

    return null;
  };

  for (const step of splitCommandSteps(command)) {
    const trimmed = step.raw.trim();
    if (trimmed.length === 0) continue;

    if (DOTNET_DELETE_RE.test(trimmed) || METHOD_DELETE_RE.test(trimmed)) {
      return {
        kind: "deny",
        reason: "Object or .NET Delete() method call is opaque and blocked",
        offender: trimmed,
      };
    }

    const rawTokens = tokenizeStep(trimmed);
    if (rawTokens.length === 0) continue;

    // PowerShell / POSIX call & dot-source operators (`& expr`, `. expr`, `&(...)`, `.(...)`).
    const firstTok = rawTokens[0]!;
    const attachedCallOp =
      firstTok.raw.length > 1 &&
      ((firstTok.raw.startsWith("&") && firstTok.raw[1] !== "&") ||
        (firstTok.raw.startsWith(".") && /[({$'"]/.test(firstTok.raw[1]!)))
        ? {
            op: firstTok.raw[0]!,
            targetRaw: firstTok.raw.slice(1),
            targetValue: firstTok.value.slice(1),
            nextTok: rawTokens[1],
          }
        : null;
    if (
      attachedCallOp !== null ||
      (firstTok.quoted === "none" && (firstTok.value === "&" || firstTok.value === "."))
    ) {
      const op = attachedCallOp !== null ? attachedCallOp.op : firstTok.value;
      const targetRaw = attachedCallOp !== null ? attachedCallOp.targetRaw : rawTokens[1]?.raw;
      const targetValue =
        attachedCallOp !== null ? attachedCallOp.targetValue : rawTokens[1]?.value;
      const afterTarget = attachedCallOp !== null ? attachedCallOp.nextTok : rawTokens[2];
      if (targetRaw === undefined || targetValue === undefined) {
        return {
          kind: "deny",
          reason: `Call operator "${op}" has no target`,
          offender: trimmed,
        };
      }
      if (targetValue !== "{") {
        const isDynamicTarget =
          targetRaw.includes("(") ||
          targetRaw.includes(")") ||
          CALL_CONCAT_RE.test(targetRaw) ||
          CALL_OPAQUE_RE.test(targetRaw) ||
          (afterTarget?.quoted === "none" && afterTarget.value === "+");
        if (isDynamicTarget) {
          return {
            kind: "deny",
            reason: `Dynamic invocation via "${op}" is opaque and blocked by the delete guard`,
            offender: trimmed,
          };
        }
        if (op === "." || SCRIPT_FILE_EXT_RE.test(targetValue)) {
          const scriptVerdict = validateScriptPath(targetValue, trimmed);
          if (scriptVerdict !== null) return scriptVerdict;
        }
      }
    }

    // Disguised or dynamic command names (e.g. `r\m`, `\r\m`, `r$()m`, `${x:-rm}`).
    const unwrappedPreview = stripLeadingWrappers(rawTokens);
    if (stepAssignsGitEnvVar(rawTokens, unwrappedPreview)) {
      sawGitEnvOverride = true;
    }
    const cmdTok = unwrappedPreview[0];
    if (cmdTok !== undefined) {
      // `$x = 1`, `$x=1`, `$env:CI="1"`: a delete on the right-hand side still hits the backstop.
      const isPowerShellVarAssign =
        powerShellSyntax &&
        ((unwrappedPreview.length >= 2 &&
          unwrappedPreview[1]!.quoted === "none" &&
          unwrappedPreview[1]!.value === "=" &&
          /^\$[A-Za-z_][A-Za-z0-9_:]*$/.test(cmdTok.value)) ||
          /^\$[A-Za-z_][A-Za-z0-9_:]*=/.test(cmdTok.value));
      if (!isPowerShellVarAssign) {
        // A backslash inside quotes is literal in Git Bash (`"C:\Program Files\...\node.exe"`).
        if (!powerShellSyntax && cmdTok.quoted === "none" && cmdTok.raw.includes("\\", 1)) {
          return {
            kind: "deny",
            reason: `Disguised command name "${cmdTok.raw}" containing backslash escape is opaque and blocked`,
            offender: trimmed,
          };
        }
        if (cmdTok.raw.includes("$") || cmdTok.raw.includes("`")) {
          return {
            kind: "deny",
            reason: `Disguised or dynamic command name "${cmdTok.raw}" is opaque and blocked`,
            offender: trimmed,
          };
        }
      }
    }

    // PowerShell pipeline `... | ForEach-Object { ... }`, `... | foreach { ... }`, or `... | % { ... }`.
    const firstLower = rawTokens[0]!.value.toLowerCase();
    if (
      step.receivedPipe &&
      (firstLower === "%" || firstLower === "foreach-object" || firstLower === "foreach") &&
      hasDeleteSyntax(trimmed)
    ) {
      return {
        kind: "deny",
        reason: "Piped ForEach-Object carrying a delete is blocked",
        offender: trimmed,
      };
    }

    if (stepHasCompoundOrGroupingSyntax(trimmed) || CONTROL_FLOW_KEYWORDS.has(firstLower)) {
      const compoundVerb = cmdTok !== undefined ? normalizeVerb(cmdTok.value) : "";
      if (
        compoundVerb === "iex" ||
        compoundVerb === "invoke-expression" ||
        (cmdTok !== undefined && /^(?:iex|invoke-expression)\(/i.test(cmdTok.raw))
      ) {
        return {
          kind: "deny",
          reason:
            "Dynamic iex/Invoke-Expression with non-literal argument is opaque and blocked by the delete guard",
          offender: trimmed,
        };
      }
      if (
        PROCESS_SUBSTITUTION_RE.test(trimmed) &&
        cmdTok !== undefined &&
        (cmdTok.value === "." ||
          compoundVerb === "source" ||
          compoundVerb === "cmd" ||
          NESTED_POSIX_SHELLS.has(compoundVerb) ||
          POWERSHELL_BINARIES.has(compoundVerb) ||
          JS_INTERPRETERS.has(compoundVerb) ||
          PYTHON_BINARIES_RE.test(compoundVerb) ||
          compoundVerb === "perl" ||
          compoundVerb === "ruby" ||
          compoundVerb === "php")
      ) {
        return {
          kind: "deny",
          reason: `Process substitution fed to "${cmdTok.value}" is opaque and blocked by the delete guard`,
          offender: trimmed,
        };
      }
      if (compoundVerb === "find" || compoundVerb === "xargs") {
        // `{}` placeholders read as grouping syntax; the -exec / xargs target still needs a check.
        const launcherVerdict = classifyNestedInterpreter(
          compoundVerb,
          unwrappedPreview.slice(1),
          trimmed,
          step.receivedPipe,
          validateScriptPath,
        );
        if (launcherVerdict?.kind === "deny") return launcherVerdict;
      }
      hasUnparsedCompoundStep = true;
      currentCwd = "tainted";
      if (LINK_CREATION_BACKSTOP_RE.test(trimmed) || PS_LINK_ITEM_TYPE_RE.test(trimmed)) {
        sawLinkCreation = true;
      }
      if (GIT_ENV_ASSIGN_BACKSTOP_RE.test(trimmed)) {
        sawGitEnvOverride = true;
      }
      if (hasDeleteSyntax(trimmed) || hasBase64EvalPayload(trimmed)) {
        return {
          kind: "deny",
          reason: "could not verify delete target inside workspace",
          offender: trimmed,
        };
      }
      continue;
    }

    const tokens = unwrappedPreview;
    if (tokens.length === 0) continue;

    const verb = normalizeVerb(tokens[0]!.value);
    const args = tokens.slice(1);
    let positivelyClassified = false;

    if (stepCreatesLink(verb, args, trimmed)) {
      sawLinkCreation = true;
    }

    // Track working directory changes across chained commands (e.g. `cd /tmp && rm -rf x`).
    if (
      verb === "cd" ||
      verb === "chdir" ||
      verb === "pushd" ||
      verb === "set-location" ||
      verb === "push-location" ||
      verb === "sl"
    ) {
      let targetArg: string | undefined;
      let ambiguous = false;
      for (let i = 0; i < args.length; i += 1) {
        const tok = args[i]!;
        if (tok.quoted === "none" && tok.value.startsWith("-")) {
          const lower = tok.value.toLowerCase();
          const colonIndex = lower.indexOf(":");
          const flagHead = colonIndex > 0 ? lower.slice(0, colonIndex) : lower;
          if (PS_PATH_FLAG_RE.test(flagHead)) {
            const val = colonIndex > 0 ? tok.value.slice(colonIndex + 1) : args[i + 1]?.value;
            if (colonIndex < 0) i += 1;
            if (val === undefined || targetArg !== undefined) {
              ambiguous = true;
              break;
            }
            targetArg = val;
            continue;
          }
          if (lower === "-l" || lower === "-p" || lower === "-e" || lower === "-passthru") {
            continue;
          }
          ambiguous = true;
          break;
        }
        if (targetArg !== undefined) {
          ambiguous = true;
          break;
        }
        targetArg = tok.value;
      }
      if (ambiguous) {
        currentCwd = "tainted";
      } else if (targetArg === undefined) {
        currentCwd = resolvedHome ?? "tainted";
      } else if (
        targetArg === "-" ||
        OPAQUE_OPERAND_RE.test(targetArg) ||
        WIN32_DRIVE_RELATIVE_RE.test(targetArg) ||
        PS_DRIVE_PREFIX_RE.test(targetArg) ||
        isNetworkPath(targetArg) ||
        (isWin32 && targetArg.startsWith("/"))
      ) {
        currentCwd = "tainted";
      } else if (isAbsoluteForPlatform(targetArg)) {
        currentCwd = pathImpl.resolve(targetArg);
      } else if (currentCwd === "tainted") {
        currentCwd = "tainted";
      } else {
        const base = currentCwd ?? normalizedHookCwd ?? threadRoot;
        currentCwd = base === undefined ? "tainted" : pathImpl.resolve(base, targetArg);
      }
      positivelyClassified = true;
    } else if (verb === "popd" || verb === "pop-location") {
      currentCwd = "tainted";
      positivelyClassified = true;
    } else if (
      SAFE_TRASH_VERBS.has(verb) ||
      (verb === "gio" && args[0]?.value.toLowerCase() === "trash")
    ) {
      if (stepHasOpaqueSyntax(trimmed) === null) {
        positivelyClassified = true;
        sawVerifiedSafeDelete = true;
      }
    } else if (verb === "rsync") {
      if (args.some((tok) => tok.quoted === "none" && RSYNC_DELETE_FLAG_RE.test(tok.value))) {
        return {
          kind: "deny",
          reason: "rsync --delete is blocked by the delete guard",
          offender: trimmed,
        };
      }
    } else if (verb === "robocopy") {
      if (args.some((tok) => tok.quoted === "none" && ROBOCOPY_DELETE_SWITCH_RE.test(tok.value))) {
        return {
          kind: "deny",
          reason: "robocopy /MIR or /PURGE is blocked by the delete guard",
          offender: trimmed,
        };
      }
    } else if (TAR_VERBS.has(verb)) {
      if (args.some((tok) => tok.quoted === "none" && /^--remove-files$/i.test(tok.value))) {
        return {
          kind: "deny",
          reason: "tar --remove-files is blocked by the delete guard",
          offender: trimmed,
        };
      }
    } else if (verb === "zip") {
      for (const tok of args) {
        if (tok.quoted === "none" && tok.value === "--") break;
        if (
          tok.quoted === "none" &&
          (tok.value === "--move" || ZIP_MOVE_SHORT_FLAG_RE.test(tok.value))
        ) {
          return {
            kind: "deny",
            reason: "zip -m/--move is blocked by the delete guard",
            offender: trimmed,
          };
        }
      }
    } else if (SEVENZ_VERBS.has(verb)) {
      if (args.some((tok) => tok.quoted === "none" && /^[-/]sdel$/i.test(tok.value))) {
        return {
          kind: "deny",
          reason: "7z -sdel is blocked by the delete guard",
          offender: trimmed,
        };
      }
    } else {
      // Nested interpreters & indirection.
      const nested = classifyNestedInterpreter(
        verb,
        args,
        trimmed,
        step.receivedPipe,
        validateScriptPath,
      );
      if (nested !== null) {
        if (nested.kind === "deny") return nested;
      } else if (verb === "git") {
        const leadingTokens = rawTokens.slice(0, rawTokens.length - tokens.length);
        let hasUnsafeGitTreeOverride = leadingTokens.some(
          (tok) => tok.quoted === "none" && GIT_TREE_ENV_RE.test(tok.value),
        );
        const gitDirOverrides: Array<string> = [];
        let hasInlineGitAlias = false;
        let subIndex = 0;
        while (subIndex < args.length) {
          const arg = args[subIndex]!.value;
          if (arg === "-C" && subIndex + 1 < args.length) {
            gitDirOverrides.push(args[subIndex + 1]!.value);
            subIndex += 2;
            continue;
          }
          if (arg.startsWith("-C") && arg.length > 2) {
            gitDirOverrides.push(arg.slice(2));
            subIndex += 1;
            continue;
          }
          if ((arg === "--git-dir" || arg === "--work-tree") && subIndex + 1 < args.length) {
            hasUnsafeGitTreeOverride = true;
            subIndex += 2;
            continue;
          }
          if (arg.startsWith("--git-dir=") || arg.startsWith("--work-tree=")) {
            hasUnsafeGitTreeOverride = true;
            subIndex += 1;
            continue;
          }
          if (arg === "-c" && subIndex + 1 < args.length) {
            if (/^alias./i.test(args[subIndex + 1]!.value)) hasInlineGitAlias = true;
            if (GIT_CORE_WORKTREE_CONFIG_RE.test(args[subIndex + 1]!.value)) {
              hasUnsafeGitTreeOverride = true;
            }
            subIndex += 2;
            continue;
          }
          if (arg.startsWith("-c") && arg.length > 2) {
            if (/^alias./i.test(arg.slice(2))) hasInlineGitAlias = true;
            if (GIT_CORE_WORKTREE_CONFIG_RE.test(arg.slice(2))) {
              hasUnsafeGitTreeOverride = true;
            }
            subIndex += 1;
            continue;
          }
          if (arg.startsWith("--config-env=")) {
            if (GIT_CORE_WORKTREE_CONFIG_RE.test(arg.slice("--config-env=".length))) {
              hasUnsafeGitTreeOverride = true;
            }
            subIndex += 1;
            continue;
          }
          if (arg === "--namespace" && subIndex + 1 < args.length) {
            subIndex += 2;
            continue;
          }
          if (arg.startsWith("-")) {
            subIndex += 1;
            continue;
          }
          break;
        }
        const subcommand = args[subIndex]?.value.toLowerCase();
        if (hasInlineGitAlias) {
          return {
            kind: "deny",
            reason: "git -c alias.* is opaque and blocked by the delete guard",
            offender: trimmed,
          };
        }
        // A work-tree override plus a subcommand git might resolve through a persisted alias.
        if (
          (hasUnsafeGitTreeOverride || sawGitEnvOverride) &&
          (subcommand === undefined || !GIT_READ_ONLY_SUBCOMMANDS.has(subcommand))
        ) {
          return {
            kind: "deny",
            reason: "git work-tree or git-dir override is blocked outside read-only git commands",
            offender: trimmed,
          };
        }
        const resolveGitBase = ():
          | { readonly kind: "ok"; readonly base: string | undefined }
          | { readonly kind: "deny"; readonly result: DeleteGuardResult } => {
          if (gitDirOverrides.length === 0) return { kind: "ok", base: undefined };
          let resolvedBase: string | undefined;
          for (const dir of gitDirOverrides) {
            const check = validateDeleteOperand(dir, trimmed, true, resolvedBase);
            if (check !== null) return { kind: "deny", result: check };
            if (isAbsoluteForPlatform(dir)) {
              resolvedBase = pathImpl.resolve(dir);
            } else {
              const parentBase =
                resolvedBase ??
                (currentCwd === "tainted" ? undefined : currentCwd) ??
                normalizedHookCwd ??
                threadRoot;
              if (parentBase === undefined) {
                return {
                  kind: "deny",
                  result: {
                    kind: "deny",
                    reason: `Cannot resolve git -C "${dir}" without a working directory`,
                    offender: trimmed,
                  },
                };
              }
              resolvedBase = pathImpl.resolve(parentBase, dir);
            }
          }
          return { kind: "ok", base: resolvedBase };
        };
        // core.worktree persisted in the repo config can point git at any folder, so ask git.
        const verifyGitWorkTree = (base: string | undefined): DeleteGuardResult | null => {
          if (input.gitWorkTree === undefined) return null;
          const cwd =
            base ?? (currentCwd === "tainted" ? undefined : currentCwd) ?? normalizedHookCwd;
          const workTree = cwd === null || cwd === undefined ? undefined : input.gitWorkTree(cwd);
          if (workTree === undefined || workTree.trim().length === 0) {
            return {
              kind: "deny",
              reason: "could not verify which work tree git would delete from",
              offender: trimmed,
            };
          }
          const direct = validateDeleteOperand(workTree.trim(), trimmed, true);
          if (direct === null) return null;
          // A workspace inside a larger repo: git clean/rm only touch the cwd subtree and the
          // literal targets already checked above (pathspec magic like `:/` is denied).
          const tree = isAbsoluteForPlatform(workTree.trim())
            ? pathImpl.resolve(workTree.trim())
            : null;
          if (
            tree !== null &&
            resolvedRoots.some((root) => withinRoot(root, tree)) &&
            resolvedRoots.some((root) => withinRoot(cwd!, root))
          ) {
            return null;
          }
          return direct;
        };
        const denyPathspecMagic = (specs: ReadonlyArray<string>): DeleteGuardResult | null => {
          const magic = specs.find((spec) => spec.startsWith(":"));
          return magic === undefined
            ? null
            : {
                kind: "deny",
                reason: `git pathspec magic "${magic}" can reach outside the current directory`,
                offender: trimmed,
              };
        };

        if (subcommand === "config") {
          if (args.slice(subIndex + 1).some((tok) => /worktree/i.test(tok.value))) {
            sawGitEnvOverride = true;
          }
        } else if (subcommand === "worktree") {
          const wtSub = args
            .slice(subIndex + 1)
            .find((tok) => !tok.value.startsWith("-"))
            ?.value.toLowerCase();
          if (wtSub === "remove") {
            return {
              kind: "deny",
              reason: "git worktree remove is blocked by the delete guard",
              offender: trimmed,
            };
          }
        } else if (subcommand === "clean") {
          const cleanArgs = args.slice(subIndex + 1);
          let dryRun = false;
          let endOfFlags = false;
          const pathspecs: Array<string> = [];
          for (let i = 0; i < cleanArgs.length; i += 1) {
            const tok = cleanArgs[i]!;
            if (endOfFlags) {
              pathspecs.push(tok.value);
              continue;
            }
            if (tok.quoted === "none" && tok.value === "--") {
              endOfFlags = true;
              continue;
            }
            if (tok.quoted === "none" && tok.value.startsWith("--")) {
              if (tok.value === "--dry-run") dryRun = true;
              if (
                tok.value === "--pathspec-from-file" ||
                tok.value.startsWith("--pathspec-from-file=")
              ) {
                return {
                  kind: "deny",
                  reason: "git clean --pathspec-from-file is opaque and blocked",
                  offender: trimmed,
                };
              }
              // `--exclude <pattern>` takes a value; `--exclude=<pattern>` does not.
              if (tok.value === "--exclude") i += 1;
              continue;
            }
            if (tok.quoted === "none" && tok.value.startsWith("-") && tok.value.length > 1) {
              const cluster = tok.value.slice(1);
              const excludeAt = cluster.indexOf("e");
              const flags = excludeAt >= 0 ? cluster.slice(0, excludeAt) : cluster;
              if (flags.includes("n")) dryRun = true;
              // `-e <pattern>` (or `-xde <pattern>`) consumes the next token; `-e<pattern>` does not.
              if (excludeAt === cluster.length - 1) i += 1;
              continue;
            }
            pathspecs.push(tok.value);
          }
          const opaque = stepHasOpaqueSyntax(trimmed);
          if (opaque !== null) {
            return {
              kind: "deny",
              reason: `git clean step contains ${opaque}`,
              offender: trimmed,
            };
          }
          if (dryRun) {
            positivelyClassified = true;
            sawVerifiedSafeDelete = true;
          } else {
            sawDeletingGitCommand = true;
            if (hasUnsafeGitTreeOverride || sawGitEnvOverride) {
              return {
                kind: "deny",
                reason: "git work-tree or git-dir override is blocked on deleting git commands",
                offender: trimmed,
              };
            }
            const gitBase = resolveGitBase();
            if (gitBase.kind === "deny") return gitBase.result;
            const targetCheck = validateDeleteOperand(".", trimmed, true, gitBase.base);
            if (targetCheck !== null) return targetCheck;
            const cleanMagic = denyPathspecMagic(pathspecs);
            if (cleanMagic !== null) return cleanMagic;
            for (const spec of pathspecs) {
              const specCheck = validateDeleteOperand(spec, trimmed, true, gitBase.base);
              if (specCheck !== null) return specCheck;
            }
            const workTreeCheck = verifyGitWorkTree(gitBase.base);
            if (workTreeCheck !== null) return workTreeCheck;
            sawAllowedDelete = true;
            positivelyClassified = true;
          }
        } else if (subcommand === "rm") {
          const opaque = stepHasOpaqueSyntax(trimmed);
          if (opaque !== null) {
            return {
              kind: "deny",
              reason: `git rm step contains ${opaque}`,
              offender: trimmed,
            };
          }
          const rmArgs = args.slice(subIndex + 1);
          // `--cached` only drops paths from the index; it never touches files on disk.
          const endOfRmFlags = rmArgs.findIndex(
            (tok) => tok.quoted === "none" && tok.value === "--",
          );
          let dryRun = (endOfRmFlags < 0 ? rmArgs : rmArgs.slice(0, endOfRmFlags)).some(
            (tok) => tok.quoted === "none" && tok.value === "--cached",
          );
          let endOfFlags = false;
          const operands: Array<string> = [];
          for (const tok of rmArgs) {
            if (endOfFlags) {
              operands.push(tok.value);
              continue;
            }
            if (tok.quoted === "none" && tok.value === "--") {
              endOfFlags = true;
              continue;
            }
            if (tok.quoted === "none" && tok.value.startsWith("--")) {
              if (tok.value === "--dry-run") {
                dryRun = true;
                continue;
              }
              if (
                tok.value === "--pathspec-from-file" ||
                tok.value.startsWith("--pathspec-from-file=")
              ) {
                return {
                  kind: "deny",
                  reason: "git rm --pathspec-from-file is opaque and blocked",
                  offender: trimmed,
                };
              }
              continue;
            }
            if (tok.quoted === "none" && tok.value.startsWith("-") && tok.value.length > 1) {
              if (tok.value.includes("n")) dryRun = true;
              continue;
            }
            operands.push(tok.value);
          }
          if (dryRun) {
            positivelyClassified = true;
            sawVerifiedSafeDelete = true;
          } else {
            sawDeletingGitCommand = true;
            if (hasUnsafeGitTreeOverride || sawGitEnvOverride) {
              return {
                kind: "deny",
                reason: "git work-tree or git-dir override is blocked on deleting git commands",
                offender: trimmed,
              };
            }
            if (operands.length === 0) {
              return {
                kind: "deny",
                reason: "git rm has no explicit literal target operand",
                offender: trimmed,
              };
            }
            const gitBase = resolveGitBase();
            if (gitBase.kind === "deny") return gitBase.result;
            const rmMagic = denyPathspecMagic(operands);
            if (rmMagic !== null) return rmMagic;
            for (const operand of operands) {
              const verdict = validateDeleteOperand(operand, trimmed, false, gitBase.base);
              if (verdict !== null) return verdict;
            }
            const workTreeCheck = verifyGitWorkTree(gitBase.base);
            if (workTreeCheck !== null) return workTreeCheck;
            sawAllowedDelete = true;
            positivelyClassified = true;
          }
        }
      } else if (DIRECT_DELETE_VERBS.has(verb)) {
        const opaque = stepHasOpaqueSyntax(trimmed);
        if (opaque !== null) {
          return {
            kind: "deny",
            reason: `Delete command "${verb}" contains ${opaque}`,
            offender: trimmed,
          };
        }
        if (POWERSHELL_DELETE_VERBS.has(verb) && isWhatIfEnabled(args)) {
          positivelyClassified = true;
          sawVerifiedSafeDelete = true;
        } else {
          if (step.receivedPipe && POWERSHELL_DELETE_VERBS.has(verb)) {
            return {
              kind: "deny",
              reason: `Piped input to "${verb}" is opaque and blocked`,
              offender: trimmed,
            };
          }
          const parsed = parseDeleteOperands(verb, args, trimmed);
          if (parsed.kind === "deny") return parsed;
          if (parsed.operands.length === 0) {
            return {
              kind: "deny",
              reason: `Delete command "${verb}" has no explicit literal target operand`,
              offender: trimmed,
            };
          }
          for (const operand of parsed.operands) {
            const verdict = validateDeleteOperand(operand, trimmed);
            if (verdict !== null) return verdict;
          }
          sawAllowedDelete = true;
          positivelyClassified = true;
        }
      } else if (SCRIPT_FILE_EXT_RE.test(tokens[0]!.value)) {
        const scriptVerdict = validateScriptPath(tokens[0]!.value, trimmed);
        if (scriptVerdict !== null) return scriptVerdict;
      }
    }

    if (!positivelyClassified) {
      if (CD_MENTION_RE.test(trimmed)) {
        currentCwd = "tainted";
      }
      if (hasDeleteSyntax(trimmed)) {
        return {
          kind: "deny",
          reason: "could not verify delete target inside workspace",
          offender: trimmed,
        };
      }
    }
  }

  if (sawLinkCreation && sawAllowedDelete) {
    return {
      kind: "deny",
      reason: "Command creates a link and deletes in the same command",
      offender: command,
    };
  }

  if (sawDeletingGitCommand && (sawGitEnvOverride || GIT_WORKTREE_CONFIG_TEXT_RE.test(command))) {
    return {
      kind: "deny",
      reason: "git environment variable override is blocked on deleting git commands",
      offender: command,
    };
  }

  if (hasDeleteSyntax(command)) {
    if (hasUnparsedCompoundStep || (!sawAllowedDelete && !sawVerifiedSafeDelete)) {
      return {
        kind: "deny",
        reason: "could not verify delete target inside workspace",
        offender: command,
      };
    }
  }

  return sawAllowedDelete ? { kind: "allow" } : { kind: "none" };
}
