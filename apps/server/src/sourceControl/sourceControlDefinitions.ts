import { builtInSourceControlDefinitions } from "@t3tools/source-control-definitions/registry";
export const sourceControlDefinitions = builtInSourceControlDefinitions;

/** A host CLI command that merges or closes a change request, such as `gh pr merge`. */
export const isChangeRequestCloseCommand = (command: string) =>
  sourceControlDefinitions.definitions.some(
    (definition) => definition.changeRequestCloseCommand?.test(command) === true,
  );

// Tokenizes separators, redirections, and quotes together so punctuation and newlines inside
// option values stay intact while unquoted separators end the command and redirections skip targets.
const SHELL_TOKEN =
  /(\\\r?\n)|(&>>|&>|(?:\d+)?(?:>>|>&|<&|<<-|<<<|<<|<>|>\||>|<))|([;&|\n])|\$'((?:\\[\s\S]|[^'\\])*)'?|"((?:\\[\s\S]|[^"\\])*)"?|'([^']*)'?|((?:\\(?!\r?\n)[\s\S]|[^\s"'\\;&|<>$]|\$(?!'))+)/gu;
const SCRIPT_PIECE = /"((?:\\[\s\S]|[^"\\])*)"|'([^']*)'/gu;
// A whole word that names one, so a number inside `--subject "Release 20"` does not. Of the
// hosts' close commands only Azure's selects one with a flag, so `--subject=2026` and
// `--body=<pull request URL>` are option text.
const NAMED_CHANGE_REQUEST = /^(?:--id=)?#?(\d+)$|^(?!-)\S*\/(?:pulls?|merge_requests)\/(\d+)\/?$/u;
// Codex runs a command as `<shell> -lc <script>`, quoting the script in pieces such as
// `"gh pr merge --body \"it's done"'!"'`, so the words are read from the script the shell gets.
const SHELL_WRAPPER = /^(\S+) -l?c ((?:"(?:\\[\s\S]|[^"\\])*"|'[^']*')+)$/u;
const SHELL_BINARY = /^(?:.*[/\\])?(?:sh|bash|zsh|dash|ash|ksh|mksh|fish)(?:\.exe)?$/u;
const ENV_BINARY = /^(?:.*[/\\])?env(?:\.exe)?$/u;
const ENV_ASSIGNMENT = /^[A-Za-z_]\w*=/u;
const SHELL_VALUE_OPTIONS = new Set(["-o", "+o", "--rcfile", "--init-file"]);

/** True when `prefix` ends with a shell wrapper (`bash --norc -c`, `command bash -c >log`, etc.) ready for its script word. */
function isShellWrapperPrefix(prefix: string): boolean {
  let words: string[] = [];
  let word: string | undefined;
  let end = -1;
  let skipRedirectTarget = false;
  const flush = () => {
    if (word === undefined) return;
    const current = word;
    word = undefined;
    if (skipRedirectTarget) {
      skipRedirectTarget = false;
      return;
    }
    words.push(current);
  };
  const tokenRe = new RegExp(SHELL_TOKEN.source, SHELL_TOKEN.flags);
  let token: RegExpExecArray | null;
  while ((token = tokenRe.exec(prefix)) !== null) {
    const {
      0: fragment,
      1: lineContinuation,
      2: redirection,
      3: separator,
      4: ansiSingle,
      5: double,
      6: single,
      7: bare,
      index,
    } = token;
    if (lineContinuation !== undefined) {
      if (index === end) end = index + fragment.length;
      continue;
    }
    if (redirection !== undefined) {
      flush();
      skipRedirectTarget = true;
      end = -1;
      continue;
    }
    if (separator !== undefined) {
      flush();
      words = [];
      skipRedirectTarget = false;
      end = -1;
      continue;
    }
    const continues = index === end;
    if (!continues) {
      flush();
      if (bare !== undefined && bare.startsWith("#")) {
        const newline = prefix.indexOf("\n", index + 1);
        if (newline === -1) return false;
        tokenRe.lastIndex = newline + 1;
        words = [];
        skipRedirectTarget = false;
        end = -1;
        continue;
      }
      word = "";
    }
    end = index + fragment.length;
    if (ansiSingle !== undefined) word += ansiSingle.replace(/\\(['\\])/gu, "$1");
    else if (double !== undefined) word += double.replace(/\\([\\"$`])/gu, "$1");
    else if (single !== undefined) word += single;
    else if (bare !== undefined) word += bare.replace(/\\([\s\S])/gu, "$1");
  }
  flush();
  if (skipRedirectTarget) return false;
  let idx = 0;
  while (idx < words.length) {
    const w = words[idx]!;
    if (ENV_ASSIGNMENT.test(w)) {
      idx++;
    } else if (ENV_BINARY.test(w)) {
      idx++;
      while (idx < words.length) {
        const arg = words[idx]!;
        if (arg === "-u" || arg === "--unset" || arg === "-C" || arg === "--chdir") {
          idx += 2;
        } else if (arg === "--") {
          idx++;
          break;
        } else if (arg.startsWith("-") || ENV_ASSIGNMENT.test(arg)) {
          idx++;
        } else {
          break;
        }
      }
    } else if (w === "command") {
      idx++;
      while (idx < words.length) {
        const arg = words[idx]!;
        if (arg === "-v" || arg === "-V") return false;
        if (arg === "--") {
          idx++;
          break;
        }
        if (arg.startsWith("-")) idx++;
        else break;
      }
    } else if (w === "exec") {
      idx++;
      while (idx < words.length) {
        const arg = words[idx]!;
        if (arg === "-a") {
          idx += 2;
        } else if (arg === "--") {
          idx++;
          break;
        } else if (arg.startsWith("-")) {
          idx++;
        } else {
          break;
        }
      }
    } else {
      break;
    }
  }
  if (idx >= words.length || !SHELL_BINARY.test(words[idx]!)) return false;
  idx++;
  let hasCFlag = false;
  let endOfOptions = false;
  for (; idx < words.length; idx++) {
    const arg = words[idx]!;
    if (endOfOptions) return false;
    if (arg === "--") {
      endOfOptions = true;
      continue;
    }
    if (SHELL_VALUE_OPTIONS.has(arg)) {
      if (idx + 1 >= words.length) return false;
      idx++;
      continue;
    }
    if (/^-[a-zA-Z]*c[a-zA-Z]*$/u.test(arg)) {
      hasCFlag = true;
      continue;
    }
    if (arg.startsWith("-") || arg.startsWith("+")) continue;
    return false;
  }
  return hasCFlag;
}

// Long options whose next word is option text rather than the change request target (`--id` excluded).
const COMMON_VALUE_OPTIONS = new Set([
  "--body",
  "--body-file",
  "--subject",
  "--title",
  "--comment",
  "--message",
  "--squash-message",
  "--merge-commit-message",
  "--description",
  "--match-head-commit",
  "--author-email",
  "--sha",
  "--status",
  "--repo",
  "--repository",
  "--project",
  "--org",
  "--organization",
  "--source-branch",
  "--target-branch",
  "--merge-strategy",
]);

function isValueOption(flag: string, hostKind: string, matchedCommand: string): boolean {
  if (COMMON_VALUE_OPTIONS.has(flag)) return true;
  if (hostKind === "github") {
    // In `gh pr merge`, `-m`/`-r`/`-s`/`-d` are booleans; `-c` belongs to `gh pr close`.
    if (/\bclose\b/u.test(matchedCommand)) return flag === "-c" || flag === "-R";
    return flag === "-A" || flag === "-b" || flag === "-F" || flag === "-t" || flag === "-R";
  }
  if (hostKind === "gitlab") return flag === "-m" || flag === "-R";
  if (hostKind === "azure-devops") return flag === "-p" || flag === "-r";
  if (hostKind === "forgejo")
    return flag === "-m" || flag === "-t" || flag === "-b" || flag === "-r" || flag === "-R";
  return flag === "-R";
}

function readQuotedPiece(command: string, start: number, quote: '"' | "'" | "$'") {
  const closing = quote === '"' ? '"' : "'";
  const escapes = quote === '"' || quote === "$'";
  let pos = start;
  while (pos < command.length) {
    const ch = command[pos];
    if (escapes && ch === "\\") {
      pos += 2;
      continue;
    }
    if (ch === closing) break;
    pos++;
  }
  const raw = command.slice(start, pos);
  const text =
    quote === '"'
      ? raw.replace(/\\([\\"$`])/gu, "$1")
      : quote === "$'"
        ? raw.replace(/\\(['\\])/gu, "$1")
        : raw;
  return { text, next: pos < command.length ? pos + 1 : pos };
}

function readScriptWord(command: string, wordStart: number, targetOffset: number) {
  let before = "";
  let after = "";
  let pos = wordStart;
  const append = (rawStart: number, rawEnd: number, quote: '"' | "'" | "$'" | null) => {
    const decode = (slice: string) =>
      quote === '"'
        ? slice.replace(/\\([\\"$`])/gu, "$1")
        : quote === "$'"
          ? slice.replace(/\\(['\\])/gu, "$1")
          : slice;
    if (rawEnd <= targetOffset) {
      before += decode(command.slice(rawStart, rawEnd));
    } else if (rawStart >= targetOffset) {
      after += decode(command.slice(rawStart, rawEnd));
    } else {
      before += decode(command.slice(rawStart, targetOffset));
      after += decode(command.slice(targetOffset, rawEnd));
    }
  };
  while (pos < command.length) {
    const ch = command[pos]!;
    if (ch === '"' || ch === "'") {
      const piece = readQuotedPiece(command, pos + 1, ch);
      const rawEnd =
        piece.next > pos + 1 && command[piece.next - 1] === ch ? piece.next - 1 : piece.next;
      append(pos + 1, rawEnd, ch);
      pos = piece.next;
    } else if (ch === "$" && command[pos + 1] === "'") {
      const piece = readQuotedPiece(command, pos + 2, "$'");
      const rawEnd =
        piece.next > pos + 2 && command[piece.next - 1] === "'" ? piece.next - 1 : piece.next;
      append(pos + 2, rawEnd, "$'");
      pos = piece.next;
    } else if (ch === "\\" && pos + 1 < command.length) {
      append(pos + 1, pos + 2, null);
      pos += 2;
    } else if (/[\s;&|#<>]/u.test(ch)) {
      break;
    } else {
      append(pos, pos + 1, null);
      pos++;
    }
  }
  return { before, after };
}

function readHeredocDelimiter(command: string, start: number) {
  let pos = start;
  while (pos < command.length && (command[pos] === " " || command[pos] === "\t")) pos++;
  let delim = "";
  while (pos < command.length) {
    const ch = command[pos]!;
    if (ch === '"' || ch === "'") {
      const piece = readQuotedPiece(command, pos + 1, ch);
      delim += piece.text;
      pos = piece.next;
    } else if (ch === "\\" && pos + 1 < command.length) {
      delim += command[pos + 1]!;
      pos += 2;
    } else if (/[\s;&|#<>]/u.test(ch)) {
      break;
    } else {
      delim += ch;
      pos++;
    }
  }
  return { delim, next: pos };
}

function sliceCommandSubstitution(command: string, start: number): string {
  let depth = 1;
  let quote: '"' | "'" | "$'" | null = null;
  let pos = start;
  while (pos < command.length) {
    const ch = command[pos]!;
    if (quote === null) {
      if (ch === "\\") {
        pos += 2;
        continue;
      }
      if (ch === "$" && command[pos + 1] === "'") {
        quote = "$'";
        pos += 2;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "(") {
        depth++;
      } else if (ch === ")") {
        depth--;
        if (depth === 0) break;
      }
    } else if (quote === '"') {
      if (ch === "\\") {
        pos += 2;
        continue;
      }
      if (ch === '"') quote = null;
    } else if (quote === "$'") {
      if (ch === "\\") {
        pos += 2;
        continue;
      }
      if (ch === "'") quote = null;
    } else if (ch === "'") {
      quote = null;
    }
    pos++;
  }
  return command.slice(start, pos);
}

function sliceBacktickSubstitution(
  command: string,
  start: number,
  insideDoubleQuote: boolean,
): string {
  let pos = start;
  while (pos < command.length) {
    const ch = command[pos]!;
    if (ch === "\\") {
      pos += 2;
      continue;
    }
    if (ch === "`") break;
    pos++;
  }
  const raw = command.slice(start, pos);
  return insideDoubleQuote ? raw.replace(/\\([\\$`"])/gu, "$1") : raw.replace(/\\([\\$`])/gu, "$1");
}

/**
 * Slices `command` from a matched close command, rejecting matches inside comments, heredoc
 * bodies, or ordinary quoted arguments, while unwrapping shell wrappers and `$()` / backtick
 * command substitutions.
 */
function sliceMatchedCommand(command: string, start: number): string | null {
  type Frame =
    | { readonly kind: '"' | "'" | "$'"; readonly wordStart: number; readonly commandStart: number }
    | { readonly kind: "$("; readonly commandStart: number }
    | { readonly kind: "`"; readonly insideDoubleQuote: boolean };
  const stack: Frame[] = [];
  const pendingHeredocs: Array<{ readonly delim: string; readonly stripTabs: boolean }> = [];
  let commandStart = 0;
  let outerWordStart = -1;
  for (let i = 0; i < start; i++) {
    const ch = command[i]!;
    const top = stack.at(-1);
    if (top === undefined || top.kind === "$(") {
      if (ch === "\\") {
        if (outerWordStart === -1) outerWordStart = i;
        i++;
      } else if (ch === "#" && (i === 0 || /[\s;&|(]/u.test(command[i - 1]!))) {
        outerWordStart = -1;
        const newline = command.indexOf("\n", i + 1);
        if (newline === -1 || newline >= start) return null;
        i = newline - 1;
      } else if (ch === "\n") {
        outerWordStart = -1;
        if (pendingHeredocs.length > 0) {
          let bodyPos = i + 1;
          while (pendingHeredocs.length > 0 && bodyPos <= command.length) {
            const hd = pendingHeredocs.shift()!;
            let closed = false;
            while (bodyPos < command.length) {
              const lineEnd = command.indexOf("\n", bodyPos);
              const endIdx = lineEnd === -1 ? command.length : lineEnd;
              const rawLine = command.slice(bodyPos, endIdx).replace(/\r$/u, "");
              const line = hd.stripTabs ? rawLine.replace(/^\t+/u, "") : rawLine;
              bodyPos = lineEnd === -1 ? command.length : lineEnd + 1;
              if (line === hd.delim) {
                closed = true;
                break;
              }
            }
            if (!closed) bodyPos = command.length;
          }
          if (start < bodyPos) return null;
          i = bodyPos - 1;
        }
      } else if (ch === "<" && command[i + 1] === "<" && command[i + 2] !== "<") {
        outerWordStart = -1;
        const stripTabs = command[i + 2] === "-";
        const { delim, next } = readHeredocDelimiter(command, i + (stripTabs ? 3 : 2));
        if (delim !== "") pendingHeredocs.push({ delim, stripTabs });
        i = next - 1;
      } else if (top?.kind === "$(" && ch === ")") {
        stack.pop();
        const enclosing = stack.findLast((frame) => frame.kind === "$(");
        commandStart = enclosing?.commandStart ?? 0;
        outerWordStart = -1;
      } else if (ch === "$" && command[i + 1] === "(") {
        stack.push({ kind: "$(", commandStart: i + 2 });
        commandStart = i + 2;
        outerWordStart = -1;
        i++;
      } else if (ch === "`") {
        stack.push({ kind: "`", insideDoubleQuote: false });
      } else if (/[\s;&|<>]/u.test(ch)) {
        outerWordStart = -1;
      } else if (ch === "$" && command[i + 1] === "'") {
        if (outerWordStart === -1) outerWordStart = i;
        stack.push({ kind: "$'", wordStart: outerWordStart, commandStart });
        i++;
      } else if (ch === '"' || ch === "'") {
        if (outerWordStart === -1) outerWordStart = i;
        stack.push({ kind: ch, wordStart: outerWordStart, commandStart });
      } else if (outerWordStart === -1) {
        outerWordStart = i;
      }
    } else if (top.kind === '"') {
      if (ch === "\\") {
        i++;
      } else if (ch === "$" && command[i + 1] === "(") {
        stack.push({ kind: "$(", commandStart: i + 2 });
        commandStart = i + 2;
        outerWordStart = -1;
        i++;
      } else if (ch === "`") {
        stack.push({ kind: "`", insideDoubleQuote: true });
      } else if (ch === '"') {
        stack.pop();
      }
    } else if (top.kind === "$'") {
      if (ch === "\\") i++;
      else if (ch === "'") stack.pop();
    } else if (top.kind === "'") {
      if (ch === "'") stack.pop();
    } else if (top.kind === "`") {
      if (ch === "\\") i++;
      else if (ch === "`") stack.pop();
    }
  }
  const top = stack.at(-1);
  if (top === undefined) return command.slice(start);
  if (top.kind === "$(") return sliceCommandSubstitution(command, start);
  if (top.kind === "`") return sliceBacktickSubstitution(command, start, top.insideDoubleQuote);
  const prefix = command.slice(top.commandStart, top.wordStart);
  if (!isShellWrapperPrefix(prefix)) return null;
  const { before, after } = readScriptWord(command, top.wordStart, start);
  const unwrapped = before + after;
  if (unwrapped.length >= command.length) return after;
  return sliceMatchedCommand(unwrapped, before.length);
}

/**
 * The change request numbers a merge or close command names, or "any" when one names none, as a
 * bare `gh pr merge` on the checked-out branch or `gh stack merge` does.
 */
export function changeRequestsClosedBy(input: string): ReadonlySet<number> | "any" {
  const [, shell, script] = SHELL_WRAPPER.exec(input) ?? [];
  const command =
    shell === undefined || script === undefined || !SHELL_BINARY.test(shell)
      ? input
      : Array.from(
          script.matchAll(SCRIPT_PIECE),
          ([, double, single]) => double?.replace(/\\([\\"$`])/gu, "$1") ?? single,
        ).join("");
  const named = new Set<number>();
  let rejected = false;
  for (const { kind, changeRequestCloseCommand: close } of sourceControlDefinitions.definitions) {
    if (close === undefined) continue;
    for (const match of command.matchAll(new RegExp(close.source, `${close.flags}g`))) {
      // From the match's start, since Azure's match runs through `--id` to `--status`.
      const args = sliceMatchedCommand(command, match.index);
      if (args === null) {
        rejected = true;
        continue;
      }
      // Every host's merge and close takes one change request, so any later one is option text.
      let target: string | undefined;
      let word: string | undefined;
      let end = -1;
      let skipOptionValue = false;
      let skipRedirectTarget = false;
      const flushWord = () => {
        if (word === undefined) return false;
        const current = word;
        word = undefined;
        if (skipRedirectTarget) {
          skipRedirectTarget = false;
          return false;
        }
        if (skipOptionValue) {
          skipOptionValue = false;
          return false;
        }
        if (isValueOption(current, kind, match[0])) {
          skipOptionValue = true;
          return false;
        }
        const [, number, url] = NAMED_CHANGE_REQUEST.exec(current) ?? [];
        target = number ?? url;
        return target !== undefined;
      };
      for (const {
        0: fragment,
        1: lineContinuation,
        2: redirection,
        3: separator,
        4: ansiSingle,
        5: double,
        6: single,
        7: bare,
        index,
      } of args.matchAll(SHELL_TOKEN)) {
        if (lineContinuation !== undefined) {
          if (index === end) end = index + fragment.length;
          continue;
        }
        if (redirection !== undefined) {
          if (flushWord()) break;
          skipRedirectTarget = true;
          end = -1;
          continue;
        }
        if (separator !== undefined) {
          flushWord();
          break;
        }
        const continues = index === end;
        if (!continues) {
          if (flushWord()) break;
          // A comment ends the command when unquoted at the start of a word.
          if (bare !== undefined && /^#(?!\d+$)/u.test(bare)) break;
          word = "";
        }
        end = index + fragment.length;
        if (ansiSingle !== undefined) word += ansiSingle.replace(/\\(['\\])/gu, "$1");
        else if (double !== undefined) word += double.replace(/\\([\\"$`])/gu, "$1");
        else if (single !== undefined) word += single;
        else if (bare !== undefined) word += bare.replace(/\\([\s\S])/gu, "$1");
      }
      if (target === undefined) flushWord();
      if (target === undefined) return "any";
      named.add(Number(target));
    }
  }
  return named.size === 0 && !rejected ? "any" : named;
}
