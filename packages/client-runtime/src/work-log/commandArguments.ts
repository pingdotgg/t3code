export type CommandWrapper = "env" | "sudo";

export const SHELL_PROGRAMS: ReadonlySet<string> = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ash",
  "ksh",
  "fish",
]);
const FISH_LONG_OPTION_WITH_VALUE =
  /^--(?:init-command|debug(?:-stack-frames|-output)?|profile(?:-startup)?|features)$/;

// Keep the word index and offset so highlighting can map the dequoted script back to its source.
export function shellInvocation(shell: string, tokens: readonly string[], start = 0) {
  let inline = false;
  let stdin = false;
  const script = (index: number, offset = 0) => ({ index, offset, stdin: false });
  const operand = (index: number) =>
    inline
      ? script(index)
      : {
          index: null,
          offset: 0,
          stdin: stdin || tokens[index] === undefined || tokens[index] === "-",
        };
  for (let i = start; i < tokens.length; i++) {
    const option = tokens[i]!;
    if (option === "--" || option === "-") return operand(i + 1);
    if (!/^[-+]/.test(option)) return operand(i);
    if (shell === "fish") {
      if (option === "--command") return script(i + 1);
      if (option.startsWith("--command=")) return script(i, "--command=".length);
      const [, letter, attached] = /^-[hilnNPv]*([cCdDopf])(.*)$/s.exec(option) ?? [];
      if (letter === "c")
        return attached ? script(i, option.length - attached.length) : script(i + 1);
      if ((letter && !attached) || FISH_LONG_OPTION_WITH_VALUE.test(option)) i++;
      continue;
    }
    if (option.startsWith("--")) {
      if (option === "--command") return script(i + (tokens[i + 1] === "--" ? 2 : 1));
      if ((inline || stdin) && (shell === "bash" || shell === "sh" || shell === "dash"))
        return { index: null, offset: 0, stdin: false };
      if (
        option === "--rcfile" ||
        option === "--init-file" ||
        (shell === "zsh" && option === "--emulate")
      )
        i++;
      continue;
    }
    // zsh and ksh can attach an option name to -o. Letters in the name are not flags.
    const attaches = shell === "zsh" || shell === "ksh";
    const flags = attaches ? option.split("o", 1)[0]! : option;
    if (!/^[-+][a-zA-Z]*$/u.test(flags)) continue;
    if (flags.includes("c") && (shell === "zsh" || flags[0] === "-")) inline = true;
    if (flags.includes("s")) stdin = flags[0] === "-";
    i += attaches ? Number(option === flags + "o") : (flags.match(/[oO]/g)?.length ?? 0);
    if (shell === "zsh" && flags.includes("b")) return operand(i + 1);
  }
  return operand(tokens.length);
}

const COMMAND_WRAPPER_OPTIONS_WITH_VALUE: Record<CommandWrapper, ReadonlySet<string>> = {
  env: new Set(["-a", "--argv0", "-C", "--chdir", "-u", "--unset"]),
  sudo: new Set([
    "-C",
    "--close-from",
    "-D",
    "--chdir",
    "-g",
    "--group",
    "-h",
    "--host",
    "-p",
    "--prompt",
    "-R",
    "--chroot",
    "-r",
    "--role",
    "-T",
    "--command-timeout",
    "-t",
    "--type",
    "-u",
    "--user",
  ]),
};

const COMMAND_WRAPPER_FLAGS: Record<CommandWrapper, ReadonlySet<string>> = {
  env: new Set(["-", "-0", "--null", "-i", "--ignore-environment", "--debug", "-v"]),
  sudo: new Set([
    "-A",
    "--askpass",
    "-B",
    "--bell",
    "-b",
    "--background",
    "-E",
    "-H",
    "--set-home",
    "-i",
    "--login",
    "-k",
    "--reset-timestamp",
    "-N",
    "--no-update",
    "-n",
    "--non-interactive",
    "-P",
    "--preserve-groups",
    "-S",
    "--stdin",
    "-s",
    "--shell",
    "--preserve-env",
  ]),
};

const ASSIGNMENTS_ONLY = /^\s*(?:[A-Za-z_]\w*=(?:"[^"\\]*"|'[^'\\]*'|[^\s"'\\])*(?:\s+|$))+$/u;

// An assignment-only split string leaves the executable in the following words.
function splitStringOption(value: string | undefined, width: number) {
  if (!value) return null;
  return ASSIGNMENTS_ONLY.test(value) ? width : value;
}

// Return the number of words consumed, or the command string carried by env -S.
export function wrapperOption(wrapper: CommandWrapper, token: string, next: string | undefined) {
  const values = COMMAND_WRAPPER_OPTIONS_WITH_VALUE[wrapper];
  const flags = COMMAND_WRAPPER_FLAGS[wrapper];
  if (wrapper === "env") {
    if (token === "--split-string") return splitStringOption(next, 2);
    if (token.startsWith("--split-string="))
      return splitStringOption(token.slice("--split-string=".length), 1);
  }
  if (flags.has(token)) return 1;
  if (token.startsWith("--")) {
    if (token.includes("=")) return 1;
    return values.has(token) && next !== undefined ? 2 : null;
  }
  if (token.length < 2) return null;
  for (let i = 1; i < token.length; i++) {
    const flag = `-${token[i]}`;
    if (wrapper === "env" && flag === "-S")
      return i + 1 === token.length
        ? splitStringOption(next, 2)
        : splitStringOption(token.slice(i + 1), 1);
    if (values.has(flag)) return i + 1 < token.length ? 1 : next === undefined ? null : 2;
    if (!flags.has(flag)) return null;
  }
  return 1;
}

export const SHELL_COMMAND_WRAPPERS: ReadonlySet<string> = new Set(["builtin", "command", "exec"]);

// Labels retain redirections in the token array. The shell AST stores them separately.
export function shellWrapperTarget(
  wrapper: string,
  tokens: readonly string[],
  start: number,
  skipRedirections: (from: number) => number | null = (index) => index,
) {
  let lookup = false;
  for (let index = start; index < tokens.length; index++) {
    const next = skipRedirections(index);
    if (next === null) return null;
    index = next;
    const option = tokens[index];
    if (!option || !option.startsWith("-") || option === "-") return lookup ? "lookup" : index;
    if (option === "--") return lookup ? "lookup" : skipRedirections(index + 1);
    if (wrapper === "command") {
      if (!/^-[pvV]+$/u.test(option)) return null;
      if (/[vV]/u.test(option)) lookup = true;
    } else if (wrapper === "exec") {
      if (/^-[cl]*a$/u.test(option)) {
        const arg = skipRedirections(index + 1);
        if (arg === null) return null;
        index = arg;
      } else if (!/^-[cl]+$|^-[cl]*a.+/u.test(option)) return null;
    } else return null;
  }
  return lookup ? "lookup" : null;
}

const TIMEOUT_OPTION =
  /^(?:-(?:[fpv]+|[fpv]*[ks].+)|--(?:foreground|preserve-status|verbose)|--(?:kill-after|signal)=.+)$/u;
// GNU and BSD `/usr/bin/time`; the shell's own `time` takes only `-p`.
const TIME_OPTION =
  /^(?:-(?:[ahlpqv]+|[ahlpqv]*[fo].+)|--(?:append|portability|quiet|verbose)|--(?:format|output)=.+)$/su;
export const SHELL_REDIRECTION_OPERATOR =
  /^((?:(?:\d+|\*|\{[A-Za-z_][A-Za-z0-9_]*\})?(?:<<<|<<-|<<|<>|>>|>\||<&|>&|<|>))|&>>|&>)(.*)$/su;

// util-linux `script [file] -c CMD` (options may follow the file) runs CMD in the
// shell: returned as a string. BSD `script -q file command` returns the command's
// index; requiring an option before the file avoids guessing at `script file`.
function scriptWrappedCommand(tokens: ReadonlyArray<string>, index: number) {
  let fileIndex = 0;
  for (let i = index + 1, token = tokens[i]; token !== undefined; token = tokens[++i]) {
    if (token.startsWith("--command=")) return token.slice("--command=".length);
    if (/^(?:-[adefkpqr]*c|--command)$/u.test(token)) return tokens[i + 1] ?? null;
    const attachedCommand = /^-[adefkpqr]*c(.+)$/su.exec(token);
    if (attachedCommand) return attachedCommand[1]!;
    if (/^(?:-[adefkpqr]+|--(?:append|flush|force|quiet|return))$/u.test(token)) continue;
    if (token.startsWith("-") || SHELL_REDIRECTION_OPERATOR.test(token)) return null;
    if (fileIndex) return fileIndex > index + 1 ? i : null;
    fileIndex = i;
  }
  return null;
}

// macOS has no `timeout`, so agents write `perl -e 'alarm shift; exec @ARGV' 30 CMD`.
const PERL_TIMEOUT = /^\s*alarm[\s(]+(shift|\d+)\)?\s*;\s*exec\s+@ARGV[\s;]*$/u;

// `complete` options stand alone; a `valued` option takes the next token too. `operand` marks a
// wrapper whose first argument is its own, such as the CPU list of `taskset -c 0-3 CMD`.
const OPTION_WRAPPERS: ReadonlyMap<
  string,
  { complete: RegExp; valued: RegExp; operand?: boolean }
> = new Map([
  [
    "stdbuf",
    {
      complete: /^(?:-[ioe].+|--(?:input|output|error)=.+)$/u,
      valued: /^-[ioe]$|^--(?:input|output|error)$/u,
    },
  ],
  ["setsid", { complete: /^(?:-[cfw]+|--(?:ctty|fork|wait))$/u, valued: /^$/u }],
  ["caffeinate", { complete: /^-(?:[dimsu]+|[dimsu]*[tw]\d+)$/u, valued: /^-[dimsu]*[tw]$/u }],
  [
    "ionice",
    {
      complete: /^(?:-t|-t?[cn].+|--ignore|--class(?:data)?=.+)$/u,
      valued: /^(?:-t?[cn]|--class(?:data)?)$/u,
    },
  ],
  [
    "xvfb-run",
    {
      complete:
        /^(?:-[al]+|-[al]*[efnpsw].+|--(?:auto-servernum|listen-tcp)|--(?:auth-file|error-file|server-num|xauth-protocol|server-args|wait)=.*)$/u,
      valued:
        /^(?:-[al]*[efnpsw]|--(?:auth-file|error-file|server-num|xauth-protocol|server-args|wait))$/u,
    },
  ],
  [
    "dbus-run-session",
    {
      complete: /^--(?:config-file|dbus-daemon)=.+$/u,
      valued: /^--(?:config-file|dbus-daemon)$/u,
    },
  ],
  ["doas", { complete: /^-(?:n+|n*[Cu].+)$/u, valued: /^-n*[Cu]$/u }],
  ["taskset", { complete: /^(?:-[ac]+|--(?:all-tasks|cpu-list))$/u, valued: /^$/u, operand: true }],
]);

export function wrappedCommand(
  wrapper: string,
  tokens: ReadonlyArray<string>,
  index: number,
): number | string | null {
  if (wrapper === "bundle") {
    return tokens[index + 1] === "exec" && tokens[index + 2] !== undefined ? index + 2 : null;
  }

  if (wrapper === "nohup") {
    let targetIndex = index + 1;
    if (tokens[targetIndex] === "--") targetIndex += 1;
    const target = tokens[targetIndex];
    return target && !target.startsWith("-") ? targetIndex : null;
  }

  if (wrapper === "nice") {
    let targetIndex = index + 1;
    while (true) {
      const option = tokens[targetIndex];
      if (option === "--") return tokens[targetIndex + 1] ? targetIndex + 1 : null;
      if (!option?.startsWith("-")) return option ? targetIndex : null;
      if (option === "-n" || option === "--adjustment") {
        if (!/^[+-]?\d+$/u.test(tokens[targetIndex + 1] ?? "")) return null;
        targetIndex += 2;
      } else if (/^(?:(?:-n|--adjustment=)[+-]?|--?)\d+$/u.test(option)) targetIndex += 1;
      else return null;
    }
  }

  if (wrapper === "time" || wrapper === "gtime") {
    let targetIndex = index + 1;
    while (true) {
      const option = tokens[targetIndex];
      const redirection = SHELL_REDIRECTION_OPERATOR.exec(option ?? "");
      if (redirection) {
        targetIndex += redirection[2] ? 1 : 2;
        continue;
      }
      if (option === "--") return tokens[targetIndex + 1] ? targetIndex + 1 : null;
      if (!option?.startsWith("-")) return option ? targetIndex : null;
      if (/^(?:-[ahlpqv]*[fo]|--(?:format|output))$/u.test(option)) targetIndex += 2;
      else if (TIME_OPTION.test(option)) targetIndex += 1;
      else return null;
    }
  }

  const options = OPTION_WRAPPERS.get(wrapper);
  if (options) {
    const operands = options.operand ? 1 : 0;
    let targetIndex = index + 1;
    while (true) {
      const option = tokens[targetIndex];
      if (option === "--" || !option?.startsWith("-")) {
        targetIndex += operands + (option === "--" ? 1 : 0);
        return tokens[targetIndex] ? targetIndex : null;
      }
      if (options.valued.test(option)) targetIndex += 2;
      else if (options.complete.test(option)) targetIndex += 1;
      else return null;
    }
  }

  if (wrapper === "script") return scriptWrappedCommand(tokens, index);

  if (wrapper === "perl") {
    const seconds = tokens[index + 1] === "-e" && PERL_TIMEOUT.exec(tokens[index + 2] ?? "")?.[1];
    if (!seconds) return null;
    const target = index + (seconds === "shift" ? 4 : 3);
    return tokens[target] === undefined ? null : target;
  }

  if (wrapper === "arch") {
    let target = index + 1;
    while (tokens[target]?.startsWith("-")) {
      const option = tokens[target++]!;
      if (option === "--") break;
      if (option === "-arch" || option === "-d" || option === "-e") target++;
      else if (!/^-(?:arm64|arm64e|i386|x86_64|c)$/u.test(option)) return null;
    }
    return tokens[target] ? target : null;
  }

  if (wrapper === "timeout" || wrapper === "gtimeout") {
    let targetIndex = index + 1;
    while (true) {
      const option = tokens[targetIndex];
      if (option === "--") {
        targetIndex += 1;
        break;
      }
      if (!option?.startsWith("-")) break;
      if (/^(?:-[fpv]*[ks]|--(?:kill-after|signal))$/u.test(option)) targetIndex += 2;
      else if (TIMEOUT_OPTION.test(option)) targetIndex += 1;
      else return null;
    }
    return /^(?:\d+(?:\.\d*)?|\.\d+)[smhd]?$/u.test(tokens[targetIndex] ?? "") &&
      tokens[targetIndex + 1] !== undefined
      ? targetIndex + 1
      : null;
  }

  return null;
}
