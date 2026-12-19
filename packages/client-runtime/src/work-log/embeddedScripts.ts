import { getFiletypeFromFileName } from "@pierre/diffs/utils/getFiletypeFromFileName";
import {
  parse,
  type Command,
  type DoubleQuotedChild,
  type HereDoc,
  type Word,
  type WordPart,
} from "unbash";
import { isPowerShellValueOption, powerShellParameter } from "./commandLabel.ts";
import type { SyntaxToken } from "./syntaxTokens.ts";

export { keyedLines, wordsOf, type SyntaxToken } from "./syntaxTokens.ts";

/** starts[i]..ends[i] spans the original spelling of text[i], including escapes. */
export interface EmbeddedScript {
  readonly language: string;
  readonly text: string;
  readonly starts: ReadonlyArray<number>;
  readonly ends: ReadonlyArray<number>;
}

type TokenLines = ReadonlyArray<ReadonlyArray<SyntaxToken>>;

interface MappedText {
  readonly text: string;
  readonly starts: ReadonlyArray<number>;
  readonly ends: ReadonlyArray<number>;
}

interface Interpreter {
  readonly language: string;
  readonly inline: (flag: string) => boolean;
  readonly optionalInline?: ReadonlySet<string>;
  readonly shortFlags?: RegExp;
  readonly valueOptions?: Pick<ReadonlySet<string>, "has">;
  readonly scriptFileOptions?: Pick<ReadonlySet<string>, "has">;
  /** A script file named `-` is read from stdin. */
  readonly stdinScriptFile?: boolean;
  readonly stdin: "always" | "without-script-file" | "never";
  readonly positionalScript?: number;
  readonly repeatable?: boolean;
  readonly subcommand?: string;
  /** PowerShell matches parameters case-insensitively; the lists above are lowercase. */
  readonly ignoreCase?: boolean;
}

const MAX_DEPTH = 4;

const flagIn =
  (...flags: string[]) =>
  (flag: string) =>
    flags.includes(flag);

const SHELL: Interpreter = {
  language: "shellscript",
  inline: (flag) => /^-[a-zA-Z]*c[a-zA-Z]*$/u.test(flag),
  valueOptions: new Set(["-o", "-O", "--rcfile", "--init-file"]),
  stdin: "without-script-file",
};

const PYTHON: Interpreter = {
  language: "python",
  // Bundles like -uc and -IBc; -W and -X take a value, so a c after them is that value.
  inline: flagIn("-c"),
  shortFlags: /^-(?!-)[bBdEiIOPqRsStuvx]*/u,
  valueOptions: new Set(["-W", "-X", "--check-hash-based-pycs"]),
  scriptFileOptions: new Set(["-m"]),
  stdin: "without-script-file",
};

const SQL_SHELL = {
  language: "sql",
  valueOptions: new Set([
    "-d",
    "-h",
    "-u",
    "-U",
    "--dbname",
    "--host",
    "--user",
    "--username",
    "-separator",
    "-newline",
    "-nullvalue",
    "-init",
  ]),
  stdin: "always",
  repeatable: true,
} satisfies Omit<Interpreter, "inline">;

const INTERPRETERS: Record<string, Interpreter> = {
  sh: SHELL,
  bash: SHELL,
  zsh: SHELL,
  dash: SHELL,
  ash: SHELL,
  ksh: SHELL,
  fish: {
    language: "fish",
    inline: flagIn("-c", "--command"),
    // Bundles like -lc and -ic; a c after a value option such as -C or -d is that option's value.
    shortFlags: /^-(?!-)[hilnNPv]*/u,
    valueOptions: new Set([
      "-C",
      "--init-command",
      "-d",
      "--debug",
      "-D",
      "--debug-stack-frames",
      "-o",
      "--debug-output",
      "-p",
      "--profile",
      "--profile-startup",
      "-f",
      "--features",
    ]),
    stdin: "without-script-file",
  },
  node: {
    language: "javascript",
    inline: flagIn("-e", "--eval", "-pe"),
    optionalInline: new Set(["-p", "--print"]),
    valueOptions: new Set([
      "-r",
      "--require",
      "--import",
      "--loader",
      "-C",
      "--conditions",
      "--input-type",
      "--env-file",
      "--env-file-if-exists",
      "--experimental-loader",
      "--title",
      "--inspect-port",
      "--dns-result-order",
      "--heapsnapshot-signal",
      "--icu-data-dir",
      "--test-name-pattern",
      "--test-reporter",
      "--trace-event-file-pattern",
      "--v8-pool-size",
      "--disable-warning",
      "--unhandled-rejections",
      "--redirect-warnings",
    ]),
    stdin: "without-script-file",
  },
  bun: {
    language: "typescript",
    inline: flagIn("-e", "--eval", "-p", "--print"),
    // `--inspect` and its variants take their optional URL only as `--inspect=url`.
    valueOptions: new Set([
      "-r",
      "--preload",
      "--require",
      "--import",
      "-c",
      "--config",
      "--cwd",
      "--env-file",
      "--conditions",
      "--port",
      "--install",
      "--shell",
      "--title",
      "--fetch-preconnect",
      "--max-http-header-size",
      "--dns-result-order",
      "--unhandled-rejections",
      "--console-depth",
      "--user-agent",
      "--elide-lines",
      "--cpu-prof-name",
      "--cpu-prof-dir",
      "--cpu-prof-interval",
      "--heap-prof-name",
      "--heap-prof-dir",
      "--cron-title",
      "--cron-period",
      "-d",
      "--define",
      "-l",
      "--loader",
      "--tsconfig-override",
      "--main-fields",
      "--extension-order",
      "--drop",
      "--feature",
      "--jsx-factory",
      "--jsx-fragment",
      "--jsx-import-source",
      "--jsx-runtime",
    ]),
    stdin: "never",
  },
  deno: {
    language: "typescript",
    inline: () => false,
    // `--env-file` takes its optional path only as `--env-file=path`.
    valueOptions: new Set(["-c", "--config", "--import-map", "--ext"]),
    stdin: "never",
    subcommand: "eval",
  },
  ruby: {
    language: "ruby",
    // Bundles like -ne and -lane; -i, -I, -r, -C and -E take a value, so an e after them is that value.
    inline: flagIn("-e"),
    shortFlags: /^-(?!-)(?:[acdlnpsSUvwy]|0[0-7]{0,3}|W[0-7]?|K[\x20-\x7e]?)*/u,
    valueOptions: new Set([
      "-r",
      "-I",
      "-C",
      "-E",
      "--encoding",
      "--external-encoding",
      "--internal-encoding",
      "--enable",
      "--disable",
    ]),
    stdin: "without-script-file",
    repeatable: true,
  },
  perl: {
    language: "perl",
    // Bundles like -pe and -0777ne; in -pie or -Me the e is the value of -i or -M.
    inline: flagIn("-e", "-E"),
    shortFlags: /^-(?!-)(?:[acdfgnpsStTuUwWX]|0[0-7]{0,3}|l0?[0-7]{0,3})*/u,
    // -M and -m take their module only attached (`-Mstrict`).
    valueOptions: new Set(["-I"]),
    stdin: "without-script-file",
    repeatable: true,
  },
  osascript: {
    language: "applescript",
    inline: flagIn("-e"),
    valueOptions: new Set(["-l", "-s"]),
    stdin: "without-script-file",
    repeatable: true,
  },
  pwsh: {
    language: "powershell",
    inline: (flag) => powerShellParameter(flag) === "command",
    valueOptions: { has: isPowerShellValueOption },
    scriptFileOptions: {
      has: (flag) => {
        const parameter = powerShellParameter(flag);
        return parameter === "file" || parameter === "encodedcommand";
      },
    },
    stdin: "never",
    ignoreCase: true,
  },
  psql: {
    ...SQL_SHELL,
    inline: flagIn("-c", "--command"),
    // Bundles like -Atc and -Xtf; a c or f after -d, -h, -U and the like is that option's value.
    shortFlags: /^-(?!-)[aAbeEHlnqsStwWxXz01]*/u,
    scriptFileOptions: new Set(["-f", "--file"]),
    stdinScriptFile: true,
  },
  mysql: {
    ...SQL_SHELL,
    inline: flagIn("-e", "--execute"),
    // Bundles like -Ne and -sNe; an e after -D, -h, -u and the like is that option's value.
    shortFlags: /^-(?!-)[AbBcCEfGHinNoqrstUvVwWX]*/u,
  },
  sqlite3: { ...SQL_SHELL, inline: flagIn("-cmd"), positionalScript: 1 },
  duckdb: {
    ...SQL_SHELL,
    inline: flagIn("-c", "-cmd", "-s"),
    scriptFileOptions: new Set(["-f"]),
    positionalScript: 1,
  },
};
INTERPRETERS.powershell = INTERPRETERS.pwsh!;
INTERPRETERS.mariadb = INTERPRETERS.mysql!;

const JXA: Interpreter = { ...INTERPRETERS.osascript!, language: "javascript" };

/** `osascript -l JavaScript` runs JXA; the last `-l` option wins, and the name is case-sensitive. */
function isJxa(args: ReadonlyArray<Word>): boolean {
  let language = "AppleScript";
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index]!.value;
    if (value === "-l") language = args[++index]?.value ?? language;
    else if (value.startsWith("-l")) language = value.slice(2);
    else if (value === "-e" || value === "-s") index += 1;
    else if (!value.startsWith("-") || value === "-" || value === "--") break;
  }
  return language === "JavaScript";
}

const PROGRAM_WRAPPERS: Record<string, ReadonlySet<string>> = {
  env: new Set(["-a", "--argv0", "-u", "--unset", "-C", "--chdir"]),
  sudo: new Set([
    "-u",
    "--user",
    "-g",
    "--group",
    "-C",
    "--close-from",
    "-D",
    "--chdir",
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
    "-R",
    "--chroot",
  ]),
  nice: new Set(["-n", "--adjustment"]),
  nohup: new Set(),
  exec: new Set(["-a"]),
  command: new Set(),
  builtin: new Set(),
  timeout: new Set(["-k", "--kill-after", "-s", "--signal"]),
  arch: new Set(["-arch", "-d", "-e"]),
};
PROGRAM_WRAPPERS.gtimeout = PROGRAM_WRAPPERS.timeout!;

const DELIMITER_LANGUAGES: Record<string, string> = {
  py: "python",
  python: "python",
  js: "javascript",
  javascript: "javascript",
  ts: "typescript",
  typescript: "typescript",
  sql: "sql",
  json: "json",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  sh: "shellscript",
  bash: "shellscript",
  shell: "shellscript",
  rb: "ruby",
  ruby: "ruby",
  html: "html",
  css: "css",
  md: "markdown",
  markdown: "markdown",
  xml: "xml",
  diff: "diff",
  patch: "diff",
};

/** Returns nothing for commands that do not parse cleanly. */
export function embeddedScripts(command: string): EmbeddedScript[] {
  if (!command.includes("\r\n")) return scriptsIn({ text: command }, 0);
  // unbash reads \r as part of a word, so parse CRLF as LF; each LF spans its CRLF.
  const starts: number[] = [];
  const ends: number[] = [];
  for (let index = 0; index < command.length; index += 1) {
    if (command[index] === "\r" && command[index + 1] === "\n") continue;
    starts.push(command[index] === "\n" && command[index - 1] === "\r" ? index - 1 : index);
    ends.push(index + 1);
  }
  return scriptsIn({ text: command.replaceAll("\r\n", "\n"), starts, ends }, 0);
}

function scriptsIn(
  source: MappedText | { readonly text: string },
  depth: number,
): EmbeddedScript[] {
  const script = parse(source.text);
  if (script.errors?.length) return [];
  const found: EmbeddedScript[] = [];
  forEachCommand(script.commands, (command) => {
    for (const { language, mapped } of commandScripts(command, source.text)) {
      if (mapped.text.trim() === "") continue;
      const embedded: EmbeddedScript = {
        language,
        text: mapped.text,
        starts:
          "starts" in source ? mapped.starts.map((start) => source.starts[start]!) : mapped.starts,
        ends: "ends" in source ? mapped.ends.map((end) => source.ends[end - 1]!) : mapped.ends,
      };
      found.push(embedded);
      if (language === "shellscript" && depth + 1 < MAX_DEPTH) {
        found.push(...scriptsIn(embedded, depth + 1));
      }
    }
  });
  return found;
}

function isNode(value: unknown): value is { readonly type: string } {
  return typeof value === "object" && value !== null && "type" in value;
}

function forEachCommand(
  node: unknown,
  visit: (command: Command) => void,
  seen = new WeakSet<object>(),
): void {
  if (Array.isArray(node)) {
    for (const child of node) forEachCommand(child, visit, seen);
    return;
  }
  if (!isNode(node) || seen.has(node)) return;
  seen.add(node);
  switch (node.type) {
    case "Command":
      visit(node as Command);
      break;
    case "CommandExpansion":
    case "ProcessSubstitution":
    case "ArithmeticCommandExpansion": {
      const { script } = node as Extract<WordPart, { type: "CommandExpansion" }>;
      if (script && !script.errors?.length && script.source === undefined) {
        forEachCommand(script.commands, visit, seen);
      }
      return;
    }
  }
  // unbash builds children like Word.parts and Assignment.value in lazy getters, which
  // Object.values skips; its node classes list them all in toJSON.
  const { toJSON } = node as { toJSON?: () => object };
  for (const value of Object.values(toJSON ? toJSON.call(node) : node)) {
    if (typeof value === "object") forEachCommand(value, visit, seen);
  }
}

function programName(word: Word): string {
  // Bash reads `C:\Python312\python.exe` unquoted as escapes; Windows meant a path.
  const path = /\\/u.test(word.text) ? word.text.replace(/^["']|["']$/gu, "") : word.value;
  return (path.split(/[\\/]/u).at(-1) ?? "").toLowerCase().replace(/\.exe$/u, "");
}

function interpreterFor(name: string): Interpreter | undefined {
  if (/^python(?:\d+(?:\.\d+)?)?$|^pypy3?$|^py$/u.test(name)) return PYTHON;
  return Object.hasOwn(INTERPRETERS, name) ? INTERPRETERS[name] : undefined;
}

function programIndex(words: ReadonlyArray<Word>): number {
  let index = 0;
  while (index < words.length) {
    const name = programName(words[index]!);
    if (!Object.hasOwn(PROGRAM_WRAPPERS, name)) return index;
    const valueOptions = PROGRAM_WRAPPERS[name]!;
    const isTimeout = name === "timeout" || name === "gtimeout";
    index += 1;
    let optionsEnded = false;
    while (index < words.length) {
      const value = words[index]!.value;
      const isOption = !optionsEnded && value.startsWith("-");
      if (isOption && value === "--") optionsEnded = true;
      // `env -- FOO=1 cmd` still takes assignments after the options end.
      if (isOption || /^[A-Za-z_]\w*=/u.test(value)) {
        const takesValue =
          isOption &&
          (valueOptions.has(value) ||
            (isTimeout && /^-[fpv]*[ks]$/u.test(value)) ||
            (name === "env" && /^-[i0v]+[auC]$/u.test(value)) ||
            (name === "sudo" && /^-[ABEHKNPSVbiklnsv]+[ugCDprtTR]$/u.test(value)));
        index += takesValue ? 2 : 1;
      } else {
        break;
      }
    }
    if (isTimeout) index += 1;
  }
  return index;
}

function commandScripts(
  command: Command,
  source: string,
): Array<{ language: string; mapped: MappedText }> {
  if (!command.name) return [];
  const words = [command.name, ...command.args.filter((arg): arg is Word => arg.type === "Word")];
  const index = programIndex(words);
  const program = words[index];
  if (!program) return [];
  const name = programName(program);
  const args = words.slice(index + 1);
  const interpreter = name === "osascript" && isJxa(args) ? JXA : interpreterFor(name);
  const scripts: Array<{ language: string; mapped: MappedText }> = [];

  let readsStdinScript = false;
  if (interpreter) {
    const found = interpreterArgs(interpreter, args, name);
    for (const script of found.scripts) {
      const mapped = wordText(script.word, source);
      if (!mapped) continue;
      scripts.push({ language: interpreter.language, mapped: sliceMapped(mapped, script.start) });
    }
    readsStdinScript =
      interpreter.stdin !== "never" &&
      (found.useStdin || (found.scripts.length === 0 && !found.scriptFromFile));
  }

  const stdinLanguage = readsStdinScript ? interpreter?.language : undefined;
  const writtenLanguage = writtenFileLanguage(name, command, args);
  for (const redirect of command.redirects) {
    const toStdin = isDescriptor(redirect.descriptor, 0);
    if (redirect.type === "HereString" && toStdin && stdinLanguage && redirect.target) {
      const mapped = wordText(redirect.target, source);
      if (mapped) scripts.push({ language: stdinLanguage, mapped });
    }
    if (redirect.type === "HereDoc") {
      const language =
        (toStdin ? (stdinLanguage ?? writtenLanguage) : undefined) ?? delimiterLanguage(redirect);
      if (language) scripts.push({ language, mapped: hereDocText(redirect, source) });
    }
  }
  return scripts;
}

function isDescriptor(descriptor: HereDoc["descriptor"], fd: number): boolean {
  return (
    descriptor === undefined || (descriptor.type === "FileDescriptor" && descriptor.value === fd)
  );
}

interface ScriptArgument {
  readonly word: Word;
  readonly start: number;
}

function interpreterArgs(
  interpreter: Interpreter,
  args: ReadonlyArray<Word>,
  program: string,
): { scripts: ScriptArgument[]; scriptFromFile: boolean; useStdin?: boolean } {
  const positionals: Word[] = [];
  const scripts: ScriptArgument[] = [];
  const whole = (word: Word): ScriptArgument => ({ word, start: 0 });
  let optionsEnded = false;
  let scriptFromFile = false;
  let shellInline = false;
  let useStdin = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    const flag = interpreter.ignoreCase ? arg.value.toLowerCase() : arg.value;
    if (!optionsEnded && (flag === "--" || (shellInline && flag === "-"))) {
      optionsEnded = true;
      continue;
    }
    if (
      !optionsEnded &&
      (flag.startsWith("-") || (interpreter === SHELL && flag.startsWith("+"))) &&
      flag !== "-"
    ) {
      let [name = flag, value] = flag.startsWith("--") ? flag.split(/=(.*)/su) : [flag];
      const at = interpreter.shortFlags?.exec(flag)?.[0].length;
      if (at && at < flag.length) [name, value] = [`-${flag[at]}`, flag.slice(at + 1) || undefined];
      if (interpreter.scriptFileOptions?.has(name)) {
        if (!interpreter.repeatable) return { scripts, scriptFromFile: true };
        const file = value ?? args[index + 1]?.value;
        if (file === undefined) return { scripts, scriptFromFile: true };
        if (interpreter.stdinScriptFile && file === "-") useStdin = true;
        // SQL shells run `-f` files and `-c` statements alike, in order.
        scriptFromFile = true;
        if (value === undefined) index += 1;
        continue;
      }
      if (interpreter === SHELL) {
        // bash, dash, and sh accept `--long` options only before `-c` or `-s`.
        if ((shellInline || useStdin) && name.startsWith("--") && LONG_OPTIONS_FIRST.has(program)) {
          return { scripts, scriptFromFile: true };
        }
        // zsh and ksh attach `-o` names (`-oshwordsplit`).
        const opts = program === "zsh" || program === "ksh" ? flag.split("o", 1)[0]! : flag;
        // `-c` makes the first operand the script, so more options may follow it; zsh accepts `+c` too.
        if (
          program === "zsh" ? /^[+-][a-zA-Z]*c[a-zA-Z]*$/u.test(opts) : interpreter.inline(opts)
        ) {
          shellInline = true;
        }
        // `-s` reads the script from stdin even with operands.
        if (/^[+-][a-zA-Z]*s[a-zA-Z]*$/u.test(opts)) useStdin = opts[0] === "-";
        if (value === undefined) index += shellOptionValues(program, flag);
        // zsh `-b`/`+b` ends option processing after this bundle.
        if (program === "zsh" && /^[+-][a-zA-Z]*b[a-zA-Z]*$/u.test(opts)) optionsEnded = true;
        continue;
      }
      const optionalInline = interpreter.optionalInline?.has(name);
      if (optionalInline || interpreter.inline(name)) {
        const next = args[index + 1];
        if (optionalInline && value === undefined && (!next || next.value.startsWith("-"))) {
          continue;
        }
        if (value !== undefined) scripts.push({ word: arg, start: flag.length - value.length });
        else if (next) scripts.push(whole(next));
        else return { scripts, scriptFromFile: true };
        if (!interpreter.repeatable) return { scripts, scriptFromFile };
        if (value === undefined) index += 1;
        continue;
      }
      if (value === undefined && interpreter.valueOptions?.has(name)) index += 1;
      continue;
    }
    if (shellInline) return { scripts: [whole(arg)], scriptFromFile: false };
    positionals.push(arg);
    if (interpreter.stdin !== "always" && !interpreter.subcommand) break;
  }
  if (shellInline) return { scripts, scriptFromFile: true };

  if (interpreter.subcommand) {
    if (positionals[0]?.value !== interpreter.subcommand) return { scripts, scriptFromFile: true };
    return { scripts: positionals.slice(1, 2).map(whole), scriptFromFile: false };
  }
  if (interpreter.positionalScript !== undefined) {
    scripts.push(...positionals.slice(interpreter.positionalScript).map(whole));
  }
  // SQL shells take databases as positional arguments, not script files.
  if (interpreter.stdin === "always" || useStdin) return { scripts, scriptFromFile, useStdin };
  const first = positionals[0];
  return { scripts, scriptFromFile: first !== undefined && first.value !== "-" };
}

const LONG_OPTIONS_FIRST = new Set(["bash", "dash", "sh"]);

/** How many following words a shell option consumes as values. */
function shellOptionValues(program: string, flag: string): number {
  if (flag.startsWith("--")) {
    // zsh reads the emulation mode from the word after `--emulate`.
    if (program === "zsh") return flag === "--emulate" ? 1 : 0;
    return (program === "bash" || program === "sh") && SHELL.valueOptions?.has(flag) ? 1 : 0;
  }
  // zsh and ksh take an `-o` value attached (`-oextendedglob`); other shells read one word per o or O in a bundle (`-oe pipefail`).
  if (program === "zsh" || program === "ksh") {
    return /^[-+][a-zA-Z]+$/u.test(flag) && flag.indexOf("o") === flag.length - 1 ? 1 : 0;
  }
  return /^[-+][a-zA-Z]+$/u.test(flag) ? (flag.match(/[oO]/gu)?.length ?? 0) : 0;
}

function sliceMapped(mapped: MappedText, start: number): MappedText {
  if (start === 0) return mapped;
  return {
    text: mapped.text.slice(start),
    starts: mapped.starts.slice(start),
    ends: mapped.ends.slice(start),
  };
}

function writtenFileLanguage(
  name: string,
  command: Command,
  args: ReadonlyArray<Word>,
): string | undefined {
  let path: string | undefined;
  if (name === "cat") {
    for (const redirect of command.redirects) {
      if (
        redirect.type === "Redirect" &&
        [">", ">>", ">|", "&>", "&>>"].includes(redirect.operator) &&
        isDescriptor(redirect.descriptor, 1)
      ) {
        path = redirect.target?.value;
      }
    }
  } else if (name === "tee") {
    path = args.find((arg) => !arg.value.startsWith("-"))?.value;
  }
  if (!path) return undefined;
  const language = getFiletypeFromFileName(path);
  return language === "text" ? undefined : language;
}

function delimiterLanguage(hereDoc: HereDoc): string | undefined {
  const name = hereDoc.delimiter?.value.toLowerCase();
  return name && Object.hasOwn(DELIMITER_LANGUAGES, name) ? DELIMITER_LANGUAGES[name] : undefined;
}

function hereDocText(hereDoc: HereDoc, source: string): MappedText {
  const { pos, end } = hereDoc.body;
  const starts = Array.from({ length: end - pos }, (_, index) => pos + index);
  return {
    text: source.slice(pos, end),
    starts,
    ends: starts.map((start) => start + 1),
  };
}

// Preserve literal expansions; return undefined for unmappable spellings.
function wordText(word: Word, source: string): MappedText | undefined {
  const builder = new MappedTextBuilder();
  const parts: ReadonlyArray<WordPart> = word.parts ?? [
    { type: "Literal", pos: word.pos, end: word.end, text: word.text, value: word.value },
  ];
  for (const part of parts) {
    switch (part.type) {
      case "Literal":
        if (!builder.addEscaped(part, false)) return undefined;
        break;
      case "SingleQuoted":
        builder.addRaw(part.value, part.pos + 1);
        break;
      case "DoubleQuoted":
      case "LocaleString":
        for (const child of part.parts) {
          if (!builder.addDoubleQuotedChild(child)) return undefined;
        }
        break;
      case "AnsiCQuoted":
        if (!builder.addAnsiCQuoted(part)) return undefined;
        break;
      default:
        builder.addRaw(source.slice(part.pos, part.end), part.pos);
    }
  }
  return builder.build();
}

class MappedTextBuilder {
  private text = "";
  private readonly starts: number[] = [];
  private readonly ends: number[] = [];

  addRaw(text: string, pos: number) {
    for (let index = 0; index < text.length; index += 1) this.push(text[index]!, pos + index, 1);
  }

  addAnsiCQuoted(part: { pos: number; text: string; value: string }) {
    const text = part.text.slice(2, -1);
    const pos = part.pos + 2;
    if (text === part.value) {
      this.addRaw(text, pos);
      return true;
    }
    const before = this.text.length;
    for (let index = 0; index < text.length; index += 1) {
      if (text[index] === "\\") {
        const escape = "abeEfnrtv\\'\"?".indexOf(text[index + 1] ?? "\0");
        if (escape === -1) return false;
        this.push("\x07\b\x1b\x1b\f\n\r\t\v\\'\"?"[escape]!, pos + index, 2);
        index += 1;
      } else {
        this.push(text[index]!, pos + index, 1);
      }
    }
    return this.text.slice(before) === part.value;
  }

  addDoubleQuotedChild(child: DoubleQuotedChild): boolean {
    if (child.type === "Literal") return this.addEscaped(child, true);
    this.addRaw(child.text, child.pos);
    return true;
  }

  addEscaped(literal: { pos: number; text: string; value: string }, doubleQuoted: boolean) {
    const before = this.text.length;
    const { text, pos } = literal;
    for (let index = 0; index < text.length; index += 1) {
      const next = text[index + 1];
      if (
        text[index] === "\\" &&
        next !== undefined &&
        (!doubleQuoted || '$`"\\\n'.includes(next))
      ) {
        // A backslash-newline joins lines and spells nothing.
        if (next !== "\n") this.push(next, pos + index, 2);
        index += 1;
      } else {
        this.push(text[index]!, pos + index, 1);
      }
    }
    return this.text.slice(before) === literal.value;
  }

  build(): MappedText {
    return { text: this.text, starts: this.starts, ends: this.ends };
  }

  private push(character: string, start: number, length: number) {
    this.text += character;
    this.starts.push(start);
    this.ends.push(start + length);
  }
}

export function withEmbeddedScripts(
  code: string,
  lines: TokenLines,
  embedded: ReadonlyArray<EmbeddedScript>,
  tokenize: (text: string, language: string) => TokenLines,
): TokenLines {
  if (embedded.length === 0) return lines;
  const styles = Array.from<SyntaxToken | undefined>({ length: code.length });
  for (const token of lines.flat()) {
    styles.fill(token, token.offset, token.offset + token.content.length);
  }
  for (const script of embedded) {
    let scriptLines: TokenLines;
    try {
      scriptLines = tokenize(script.text, script.language);
    } catch {
      continue;
    }
    for (const token of scriptLines.flat()) {
      if (token.content === "") continue;
      const last = token.offset + token.content.length - 1;
      styles.fill(token, script.starts[token.offset], script.ends[last]);
    }
  }
  return restyledLines(code, styles);
}

function restyledLines(
  code: string,
  styles: ReadonlyArray<SyntaxToken | undefined>,
): SyntaxToken[][] {
  const lines: SyntaxToken[][] = [];
  let start = 0;
  for (const lineBreak of [...code.matchAll(/\r?\n/gu), undefined]) {
    const end = lineBreak?.index ?? code.length;
    const tokens: SyntaxToken[] = [];
    for (let index = start; index < end;) {
      const style = styles[index];
      let next = index + 1;
      while (
        next < end &&
        styles[next]?.color === style?.color &&
        styles[next]?.fontStyle === style?.fontStyle
      ) {
        next += 1;
      }
      tokens.push({
        content: code.slice(index, next),
        offset: index,
        ...(style?.color ? { color: style.color } : {}),
        ...(style?.fontStyle ? { fontStyle: style.fontStyle } : {}),
      });
      index = next;
    }
    lines.push(tokens);
    if (lineBreak) start = lineBreak.index + lineBreak[0].length;
  }
  return lines;
}
