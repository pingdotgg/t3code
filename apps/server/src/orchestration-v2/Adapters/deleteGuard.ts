// @effect-diagnostics nodeBuiltinImport:off -- pure path classification needs explicit win32/posix semantics independent of host OS.
import { isNetworkPath } from "@t3tools/shared/path";
import type * as Path from "effect/Path";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { isWithinRoot } from "../../workspace/KnownWorkspaces.ts";

export interface DeleteGuardInput {
  readonly command: string;
  readonly hookCwd: string;
  readonly roots: ReadonlyArray<string>;
  readonly platform: NodeJS.Platform;
  readonly homeDir?: string;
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

const WIN32_PATH = NodePath.win32 as unknown as Path.Path;
const POSIX_PATH = NodePath.posix as unknown as Path.Path;

const WIN32_DRIVE_ABSOLUTE_RE = /^[a-zA-Z]:[/\\]/;
const WIN32_DRIVE_RELATIVE_RE = /^[a-zA-Z]:(?![/\\])/;
const OPAQUE_OPERAND_RE = /[$%*?[~`]/;
const CMD_ENV_VAR_RE = /%[^%\s]+%/;
const DOTNET_DELETE_RE = /\[(?:System\.)?IO\.(?:File|Directory)\]::Delete\b/i;
const isPowerShellEncodedCommandFlag = (value: string): boolean => {
  if (!value.startsWith("-") && !value.startsWith("/")) return false;
  const flag = value.slice(1).toLowerCase();
  return flag === "ec" || (flag.length >= 1 && "encodedcommand".startsWith(flag));
};
const PS_COMMAND_FLAG_RE = /^[-/](?:c|cmd|command)$/i;
const CMD_SWITCH_RE = /^\/(?:[sqfp]|a(?::[+-]?[rhsailo]+)?)$/i;
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

const DIRECT_DELETE_VERBS = new Set([
  "rm",
  "unlink",
  "rmdir",
  "shred",
  "srm",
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
  "-filter",
  "-include",
  "-exclude",
]);

const PS_PATH_FLAGS = new Set(["-path", "-literalpath", "-lp", "-pspath"]);

const SHRED_VALUE_FLAGS = new Set(["-n", "--iterations", "-s", "--size", "--random-source"]);

const NESTED_DELETE_TEXT_RE =
  /(?:^|[\s;&|(`'"=])(?:rm|unlink|rmdir|shred|srm|del|erase|rd|remove-item|ri|rimraf)(?:$|\s|['";&|)])|\bgit\s+(?:-[^\s]+\s+)*clean\b|\[(?:System\.)?IO\.(?:File|Directory)\]::Delete\b|\b(?:fs\.)?(?:rm|rmSync|unlink|unlinkSync|rmdir|rmdirSync)\b|\bpromises\.(?:rm|unlink|rmdir)\b|\bshutil\.rmtree\b|\bos\.(?:remove|unlink|rmdir|removedirs)\b|\bfind\b[^;&|]*\s(?:-delete|-exec(?:dir)?\s+(?:rm|unlink|rmdir|shred|del|rd))\b/i;

const JS_DELETE_RE =
  /\b(?:fs\.)?(?:rm|rmSync|unlink|unlinkSync|rmdir|rmdirSync)\b|\bpromises\.(?:rm|unlink|rmdir)\b|\brimraf\b|\bSHFileOperationW?\b/i;

const PYTHON_DELETE_RE =
  /\b(?:os\.(?:remove|unlink|rmdir|removedirs)|shutil\.rmtree|rmtree)\b|\.(?:unlink|rmdir)\s*\(/i;

const SCRIPT_DELETE_RE = /\b(?:unlink|rmdir|rmtree|rm_rf|FileUtils\.rm(?:_r|_rf)?)\b/i;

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
      index += 1;
      while (index < tokens.length && tokens[index]!.value.startsWith("-")) {
        // Skip flag; for env/sudo/nice/ionice flags that take values, skip next token too.
        const flag = tokens[index]!.value;
        index += 1;
        if (
          (verb === "sudo" && (flag === "-u" || flag === "-g" || flag === "-C")) ||
          (verb === "env" && (flag === "-u" || flag === "-C")) ||
          (verb === "nice" && flag === "-n") ||
          (verb === "ionice" && (flag === "-c" || flag === "-n"))
        ) {
          index += 1;
        }
      }
      continue;
    }
    if (verb === "timeout") {
      index += 1;
      while (index < tokens.length && tokens[index]!.value.startsWith("-")) {
        index += 1;
      }
      // Skip duration argument.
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

function parseDeleteOperands(verb: string, args: ReadonlyArray<Token>): ReadonlyArray<string> {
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

    // PowerShell `-Path` / `-LiteralPath` take one or more path values.
    if (isPowerShellVerb && tok.quoted === "none") {
      const lower = value.toLowerCase();
      const colonIndex = lower.indexOf(":");
      const flagHead = colonIndex > 0 ? lower.slice(0, colonIndex) : lower;
      if (PS_PATH_FLAGS.has(flagHead)) {
        if (colonIndex > 0) {
          operands.push(value.slice(colonIndex + 1));
        } else if (i + 1 < args.length) {
          operands.push(args[i + 1]!.value);
          i += 1;
        }
        continue;
      }
      if (PS_VALUE_FLAGS.has(flagHead)) {
        if (colonIndex < 0 && i + 1 < args.length) {
          i += 1;
        }
        continue;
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

  return operands;
}

function classifyNestedInterpreter(
  verb: string,
  args: ReadonlyArray<Token>,
  stepRaw: string,
): DeleteGuardResult | null {
  if (POWERSHELL_BINARIES.has(verb)) {
    for (const tok of args) {
      if (tok.quoted === "none" && isPowerShellEncodedCommandFlag(tok.value)) {
        return {
          kind: "deny",
          reason: "PowerShell -EncodedCommand is opaque and blocked by the delete guard",
          offender: stepRaw,
        };
      }
    }
    const restText = args.map((tok) => tok.value).join(" ");
    const hasCommandFlag = args.some(
      (tok) => tok.quoted === "none" && PS_COMMAND_FLAG_RE.test(tok.value),
    );
    if (hasCommandFlag || args.length > 0) {
      if (
        NESTED_DELETE_TEXT_RE.test(restText) ||
        DOTNET_DELETE_RE.test(restText) ||
        (hasCommandFlag && /[$`%]/.test(restText))
      ) {
        return {
          kind: "deny",
          reason: "Nested PowerShell command carrying a delete operation is blocked",
          offender: stepRaw,
        };
      }
    }
    return { kind: "none" };
  }

  if (NESTED_POSIX_SHELLS.has(verb)) {
    let hasDashC = false;
    for (const tok of args) {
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
    }
    if (hasDashC) {
      const restText = args.map((tok) => tok.value).join(" ");
      if (NESTED_DELETE_TEXT_RE.test(restText) || /[$`%]/.test(restText)) {
        return {
          kind: "deny",
          reason: `Nested shell invocation (${verb} -c) carrying a delete is blocked`,
          offender: stepRaw,
        };
      }
    }
    return { kind: "none" };
  }

  if (verb === "cmd") {
    const hasSlashC = args.some((tok) => tok.quoted === "none" && /^[/-][ck]$/i.test(tok.value));
    if (hasSlashC) {
      const restText = args.map((tok) => tok.value).join(" ");
      if (NESTED_DELETE_TEXT_RE.test(restText) || CMD_ENV_VAR_RE.test(restText)) {
        return {
          kind: "deny",
          reason: "Nested cmd /c carrying a delete is blocked",
          offender: stepRaw,
        };
      }
    }
    return { kind: "none" };
  }

  if (JS_INTERPRETERS.has(verb)) {
    const hasEval = args.some(
      (tok) =>
        tok.quoted === "none" &&
        (tok.value === "-e" ||
          tok.value === "--eval" ||
          tok.value === "-p" ||
          tok.value === "--print" ||
          tok.value === "eval"),
    );
    if (hasEval) {
      const restText = args.map((tok) => tok.value).join(" ");
      if (JS_DELETE_RE.test(restText)) {
        return {
          kind: "deny",
          reason: `Inline ${verb} script carrying a filesystem delete is blocked`,
          offender: stepRaw,
        };
      }
    }
    return { kind: "none" };
  }

  if (PYTHON_BINARIES_RE.test(verb)) {
    const hasDashC = args.some((tok) => tok.quoted === "none" && tok.value === "-c");
    if (hasDashC) {
      const restText = args.map((tok) => tok.value).join(" ");
      if (PYTHON_DELETE_RE.test(restText)) {
        return {
          kind: "deny",
          reason: "Inline Python script carrying a filesystem delete is blocked",
          offender: stepRaw,
        };
      }
    }
    return { kind: "none" };
  }

  if (verb === "perl" || verb === "ruby" || verb === "php") {
    const hasInline = args.some(
      (tok) =>
        tok.quoted === "none" && (tok.value === "-e" || tok.value === "-E" || tok.value === "-r"),
    );
    if (hasInline) {
      const restText = args.map((tok) => tok.value).join(" ");
      if (SCRIPT_DELETE_RE.test(restText)) {
        return {
          kind: "deny",
          reason: `Inline ${verb} script carrying a filesystem delete is blocked`,
          offender: stepRaw,
        };
      }
    }
    return { kind: "none" };
  }

  if (verb === "eval" || verb === "iex" || verb === "invoke-expression") {
    const restText = args.map((tok) => tok.value).join(" ");
    if (NESTED_DELETE_TEXT_RE.test(restText) || /[$`%]/.test(restText)) {
      return {
        kind: "deny",
        reason: `Dynamic ${verb} carrying a delete or expansion is blocked`,
        offender: stepRaw,
      };
    }
    return { kind: "none" };
  }

  if (verb === "xargs") {
    for (let i = 0; i < args.length; i += 1) {
      const tok = args[i]!;
      if (tok.quoted === "none" && tok.value.startsWith("-")) {
        if (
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
        const execVerb = normalizeVerb(args[i + 1]!.value);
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
  const command = input.command.trim();
  if (command.length === 0) return { kind: "none" };

  const isWin32 = input.platform === "win32";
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

  // Fail closed on command substitutions `$(...)` / backticks carrying deletes.
  const { substitutions, unbalanced: subUnbalanced } = extractCommandSubstitutions(command);
  if (subUnbalanced && (NESTED_DELETE_TEXT_RE.test(command) || DOTNET_DELETE_RE.test(command))) {
    return {
      kind: "deny",
      reason: "Unbalanced command substitution containing delete syntax",
      offender: command,
    };
  }
  for (const sub of substitutions) {
    if (NESTED_DELETE_TEXT_RE.test(sub) || DOTNET_DELETE_RE.test(sub)) {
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
  if (
    hasUnbalancedQuotes(command) &&
    (NESTED_DELETE_TEXT_RE.test(command) || DOTNET_DELETE_RE.test(command))
  ) {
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

  const validateDeleteOperand = (
    operand: string,
    stepRaw: string,
    allowRootExact = false,
  ): DeleteGuardResult | null => {
    if (operand.length === 0) {
      return {
        kind: "deny",
        reason: "Empty delete target operand",
        offender: stepRaw,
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
    }

    return null;
  };

  for (const step of splitCommandSteps(command)) {
    // Strip wrapping subshell parens/braces like `(cd /tmp && rm x)` if present at step boundaries.
    const trimmed = step.raw
      .replace(/^[({]\s*/, "")
      .replace(/\s*[)}]$/, "")
      .trim();
    if (trimmed.length === 0) continue;

    if (DOTNET_DELETE_RE.test(trimmed)) {
      return {
        kind: "deny",
        reason: ".NET File/Directory::Delete call is opaque and blocked",
        offender: trimmed,
      };
    }

    const rawTokens = tokenizeStep(trimmed);
    if (rawTokens.length === 0) continue;

    // PowerShell pipeline `... | ForEach-Object { Remove-Item $_ }` or `... | % { rm $_ }`.
    if (
      step.receivedPipe &&
      (rawTokens[0]!.value === "%" || rawTokens[0]!.value.toLowerCase() === "foreach-object") &&
      (NESTED_DELETE_TEXT_RE.test(trimmed) || DOTNET_DELETE_RE.test(trimmed))
    ) {
      return {
        kind: "deny",
        reason: "Piped ForEach-Object carrying a delete is blocked",
        offender: trimmed,
      };
    }

    const tokens = stripLeadingWrappers(rawTokens);
    if (tokens.length === 0) continue;

    const verb = normalizeVerb(tokens[0]!.value);
    const args = tokens.slice(1);

    // Track working directory changes across chained commands (e.g. `cd /tmp && rm -rf x`).
    if (
      verb === "cd" ||
      verb === "chdir" ||
      verb === "pushd" ||
      verb === "set-location" ||
      verb === "sl"
    ) {
      const targetArg = args.find((tok) => !tok.value.startsWith("-"))?.value;
      if (targetArg === undefined) {
        currentCwd = resolvedHome ?? "tainted";
      } else if (
        targetArg === "-" ||
        OPAQUE_OPERAND_RE.test(targetArg) ||
        WIN32_DRIVE_RELATIVE_RE.test(targetArg) ||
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
      continue;
    }
    if (verb === "popd") {
      currentCwd = "tainted";
      continue;
    }

    // Explicit non-delete trash commands.
    if (SAFE_TRASH_VERBS.has(verb)) {
      continue;
    }
    if (verb === "gio" && args[0]?.value.toLowerCase() === "trash") {
      continue;
    }

    // Nested interpreters & indirection.
    const nested = classifyNestedInterpreter(verb, args, trimmed);
    if (nested !== null) {
      if (nested.kind === "deny") return nested;
      continue;
    }

    // `git clean -f*` (respecting `-C <dir>` and `-n`/`--dry-run`).
    if (verb === "git") {
      let gitDirOverride: string | undefined;
      let subIndex = 0;
      while (subIndex < args.length) {
        const arg = args[subIndex]!.value;
        if (arg === "-C" && subIndex + 1 < args.length) {
          gitDirOverride = args[subIndex + 1]!.value;
          subIndex += 2;
          continue;
        }
        if (arg.startsWith("-C") && arg.length > 2) {
          gitDirOverride = arg.slice(2);
          subIndex += 1;
          continue;
        }
        if (
          (arg === "-c" || arg === "--git-dir" || arg === "--work-tree" || arg === "--namespace") &&
          subIndex + 1 < args.length
        ) {
          subIndex += 2;
          continue;
        }
        if (arg.startsWith("-")) {
          subIndex += 1;
          continue;
        }
        break;
      }
      if (args[subIndex]?.value.toLowerCase() === "clean") {
        const cleanArgs = args.slice(subIndex + 1);
        let forced = false;
        let dryRun = false;
        let endOfFlags = false;
        const pathspecs: Array<string> = [];
        for (const tok of cleanArgs) {
          if (endOfFlags) {
            pathspecs.push(tok.value);
            continue;
          }
          if (tok.quoted === "none" && tok.value === "--") {
            endOfFlags = true;
            continue;
          }
          if (tok.quoted === "none" && tok.value.startsWith("--")) {
            if (tok.value === "--force") forced = true;
            if (tok.value === "--dry-run") dryRun = true;
            continue;
          }
          if (tok.quoted === "none" && tok.value.startsWith("-") && tok.value.length > 1) {
            if (tok.value.includes("f")) forced = true;
            if (tok.value.includes("n")) dryRun = true;
            continue;
          }
          pathspecs.push(tok.value);
        }
        if (forced && !dryRun) {
          const opaque = stepHasOpaqueSyntax(trimmed);
          if (opaque !== null) {
            return {
              kind: "deny",
              reason: `git clean step contains ${opaque}`,
              offender: trimmed,
            };
          }
          const targetCheck = validateDeleteOperand(gitDirOverride ?? ".", trimmed, true);
          if (targetCheck !== null) return targetCheck;
          for (const spec of pathspecs) {
            const specCheck = validateDeleteOperand(spec, trimmed, true);
            if (specCheck !== null) return specCheck;
          }
          sawAllowedDelete = true;
        }
      }
      continue;
    }

    // Direct delete verbs.
    if (DIRECT_DELETE_VERBS.has(verb)) {
      const opaque = stepHasOpaqueSyntax(trimmed);
      if (opaque !== null) {
        return {
          kind: "deny",
          reason: `Delete command "${verb}" contains ${opaque}`,
          offender: trimmed,
        };
      }
      if (POWERSHELL_DELETE_VERBS.has(verb) && isWhatIfEnabled(args)) {
        continue;
      }
      const operands = parseDeleteOperands(verb, args);
      if (operands.length === 0) {
        return {
          kind: "deny",
          reason: `Delete command "${verb}" has no explicit literal target operand`,
          offender: trimmed,
        };
      }
      for (const operand of operands) {
        const verdict = validateDeleteOperand(operand, trimmed);
        if (verdict !== null) return verdict;
      }
      sawAllowedDelete = true;
    }
  }

  return sawAllowedDelete ? { kind: "allow" } : { kind: "none" };
}
