import { builtInSourceControlDefinitions } from "@t3tools/source-control-definitions/registry";
export const sourceControlDefinitions = builtInSourceControlDefinitions;

/** A host CLI command that merges or closes a change request, such as `gh pr merge`. */
export const isChangeRequestCloseCommand = (command: string) =>
  sourceControlDefinitions.definitions.some(
    (definition) => definition.changeRequestCloseCommand?.test(command) === true,
  );

// A quoted piece, redirection operator, or bare shell word fragment. Adjacent word fragments are
// joined into one shell word (so `-b"Fix bug"`, `--id="19"`, and `"Fix for "19` keep their real
// shell argv boundaries), while redirection operators (`2>&1`, `>/tmp/out`, `&>/dev/null`) stay
// outside command arguments so fd digits and redirect paths never spoof PR numbers or eat flags.
const SHELL_TOKEN =
  /"((?:\\[\s\S]|[^"\\])*)"?|'([^']*)'?|((?:(?<=^|\s)\d+)?[<>]&(?:\d+|-))|((?:(?<=^|\s)(?:\d+|&))?(?:>>?|<<?-?))|((?:\\[\s\S]|[^\s"'\\<>])+)/gu;
// A whole word that names one, so a number inside `--subject "Release 20"` does not. Of the
// hosts' close commands only Azure's selects one with a flag, so `--subject=2026` and
// `--body=<pull request URL>` are option text.
const NAMED_CHANGE_REQUEST = /^(?:--id=)?#?(\d+)$|^(?!-)\S*\/(?:pulls?|merge_requests)\/(\d+)\/?$/u;
// Codex runs a command as `<shell> -lc <script>`, quoting the script in pieces such as
// `"gh pr merge --body \"it's done"'!"'`, so the words are read from the script the shell gets.
const SHELL_WRAPPER = /^\S+ -l?c ((?:"(?:\\[\s\S]|[^"\\])*"|'[^']*')+)$/u;

const FALSE_FLAG_VALUE = /^(?:false|0|f|no|n|off)$/iu;
const BOOLEAN_FLAG_VALUE = /^(?:true|false|1|0|t|f|yes|no|y|n|on|off)$/iu;

const GITHUB_VALUE_LONG_FLAGS = new Set([
  "--author-email",
  "--body",
  "--body-file",
  "--match-head-commit",
  "--repo",
  "--subject",
]);
const GITHUB_VALUE_SHORT_FLAGS = new Set(["A", "b", "F", "R", "t"]);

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

const isCommentStart = (text: string, index: number): boolean => {
  if (text[index] !== "#") return false;
  if (index > 0 && !/[\s;&|(\n]/u.test(text[index - 1] ?? "")) return false;
  // `#42` after a command word can be an unquoted PR number; at line/command start it is a comment.
  const atCommandStart = /(?:^|[;&|(\n])[ \t]*$/u.test(text.slice(0, index));
  return atCommandStart || !/^#\d+(?:$|[\s;&|)`\n])/u.test(text.slice(index));
};

/** Returns any unclosed quote and backtick context active at `limit` in `command`. */
const enclosingContext = (
  command: string,
  limit: number,
): { readonly quote: '"' | "'" | null; readonly backtick: boolean } => {
  let quote: '"' | "'" | null = null;
  let backtick = false;
  for (let i = 0; i < limit; i += 1) {
    const ch = command[i];
    if (quote === null) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "`") {
        backtick = !backtick;
      } else if (isCommentStart(command, i)) {
        const newline = command.indexOf("\n", i);
        if (newline === -1) break;
        i = newline;
      }
    } else if (quote === '"') {
      if (ch === "\\") i += 1;
      else if (ch === '"') quote = null;
      else if (ch === "`") backtick = !backtick;
    } else if (ch === "'") {
      quote = null;
    }
  }
  return { quote, backtick };
};

/**
 * Extracts one shell command from `start` up to its separator, comment, enclosing `)`/````, or
 * nested `-lc` quote, returning `endIndex` in `command` so inner argument/comment matches skip.
 */
const commandSegment = (
  command: string,
  start: number,
): { readonly segment: string; readonly endIndex: number } => {
  const { quote: outer, backtick: outerBacktick } = enclosingContext(command, start);
  let rawLimit = command.length;
  if (outer !== null) {
    for (let i = start; i < command.length; i += 1) {
      const ch = command[i];
      if (outer === '"' && ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === outer) {
        rawLimit = i;
        break;
      }
    }
  }

  let text: string;
  let rawOffsets: Array<number> | null = null;
  if (outer === '"') {
    const chars: Array<string> = [];
    rawOffsets = [];
    for (let i = start; i < rawLimit; i += 1) {
      const ch = command[i];
      const next = command[i + 1];
      if (ch === "\\" && i + 1 < rawLimit && next !== undefined && /[\\"$`]/u.test(next)) {
        rawOffsets.push(i);
        chars.push(next);
        i += 1;
      } else if (ch !== undefined) {
        rawOffsets.push(i);
        chars.push(ch);
      }
    }
    text = chars.join("");
  } else {
    text = command.slice(start, rawLimit);
  }
  const rawOffset = (i: number) => (rawOffsets === null ? start + i : (rawOffsets[i] ?? rawLimit));

  let quote: '"' | "'" | null = null;
  let parenDepth = 0;
  let nestedBacktick = false;
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === undefined) continue;
    if (quote === null) {
      if (ch === "\\") {
        if (text[i + 1] === "\n") {
          i += 1;
          continue;
        }
        out += ch;
        if (i + 1 < text.length) {
          out += text[i + 1];
          i += 1;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        out += ch;
        continue;
      }
      if (ch === "`") {
        if (nestedBacktick) {
          nestedBacktick = false;
          out += ch;
          continue;
        }
        if (outerBacktick && parenDepth === 0) {
          return { segment: out, endIndex: rawOffset(i) };
        }
        nestedBacktick = true;
        out += ch;
        continue;
      }
      if (ch === "(") {
        parenDepth += 1;
        out += ch;
        continue;
      }
      if (ch === ")") {
        if (parenDepth === 0) {
          return { segment: out, endIndex: rawOffset(i) };
        }
        parenDepth -= 1;
        out += ch;
        continue;
      }
      if (parenDepth === 0 && !nestedBacktick) {
        if (isCommentStart(text, i)) {
          const newline = text.indexOf("\n", i);
          return {
            segment: out,
            endIndex: newline === -1 ? rawLimit : rawOffset(newline),
          };
        }
        if (ch === ";" || ch === "|" || ch === "\n") {
          return { segment: out, endIndex: rawOffset(i) };
        }
        if (ch === "&") {
          const prev = i > 0 ? text[i - 1] : undefined;
          const next = text[i + 1];
          if (prev !== ">" && prev !== "<" && next !== ">") {
            return { segment: out, endIndex: rawOffset(i) };
          }
        }
      }
      out += ch;
    } else if (quote === '"') {
      if (ch === "\\") {
        if (text[i + 1] === "\n") {
          i += 1;
          continue;
        }
        out += ch;
        if (i + 1 < text.length) {
          out += text[i + 1];
          i += 1;
        }
        continue;
      }
      if (ch === '"') quote = null;
      out += ch;
    } else {
      if (ch === "'") quote = null;
      out += ch;
    }
  }
  return { segment: out, endIndex: rawLimit };
};

const parseShellWords = (args: string): Array<string> => {
  const words: Array<string> = [];
  let current: string | undefined;
  let end = -1;
  let skipNextWord = false;
  const flush = () => {
    if (current === undefined) return;
    if (skipNextWord) {
      skipNextWord = false;
    } else {
      words.push(current);
    }
    current = undefined;
  };
  for (const {
    0: fragment,
    1: double,
    2: single,
    3: fdDup,
    4: fileRedir,
    5: bare,
    index,
  } of args.matchAll(SHELL_TOKEN)) {
    const continues = index === end;
    end = index + fragment.length;
    if (fdDup !== undefined || fileRedir !== undefined) {
      flush();
      if (fileRedir !== undefined) skipNextWord = true;
      continue;
    }
    if (!continues) {
      flush();
    }
    const piece =
      double !== undefined
        ? double.replace(/\\([\\"$`])/gu, "$1")
        : single !== undefined
          ? single
          : (bare?.replace(/\\([\s\S])/gu, "$1") ?? "");
    current = current === undefined ? piece : current + piece;
  }
  flush();
  return words;
};

const longFlagValue = (word: string, name: string): string | true | undefined => {
  if (word === name) return true;
  if (word.startsWith(`${name}=`)) return word.slice(name.length + 1);
  return undefined;
};

const shortClusterConsumesNext = (word: string, valueShortFlags: ReadonlySet<string>): boolean => {
  if (!/^-[A-Za-z]/u.test(word)) return false;
  const body = word.slice(1);
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === undefined || ch === "=") return false;
    if (valueShortFlags.has(ch)) return i === body.length - 1;
  }
  return false;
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

/**
 * The change request numbers a merge or close command ends itself, "any" when an immediate one
 * names none (as a bare `gh pr merge` on the checked-out branch or `gh stack merge` does), or
 * `undefined` when every matched command only changes auto-merge state.
 */
export function changeRequestsClosedBy(input: string): ReadonlySet<number> | "any" | undefined {
  const [, script] = SHELL_WRAPPER.exec(input) ?? [];
  const command =
    script === undefined
      ? input
      : Array.from(
          script.matchAll(SHELL_TOKEN),
          ([, double, single]) => double?.replace(/\\([\\"$`])/gu, "$1") ?? single,
        ).join("");
  const matches: Array<{
    readonly kind: string;
    readonly matchedCommand: string;
    readonly index: number;
  }> = [];
  for (const { kind, changeRequestCloseCommand: close } of sourceControlDefinitions.definitions) {
    if (close === undefined) continue;
    for (const match of command.matchAll(new RegExp(close.source, `${close.flags}g`))) {
      matches.push({ kind, matchedCommand: match[0], index: match.index });
    }
  }
  matches.sort((left, right) => left.index - right.index);

  let matchedImmediate = false;
  let closesAny = false;
  let coveredUntil = -1;
  const named = new Set<number>();
  for (const { kind, matchedCommand, index } of matches) {
    if (index < coveredUntil) continue;
    // From the match's start, since Azure's match runs through `--id` to `--status`.
    const { segment, endIndex } = commandSegment(command, index);
    coveredUntil = Math.max(coveredUntil, endIndex);
    const words = parseShellWords(segment);
    if (isDeferredAutoMerge(kind, matchedCommand, words)) continue;
    matchedImmediate = true;
    // Every host's merge and close takes one change request, so any later one is option text.
    let target: string | undefined;
    for (const word of words) {
      const [, number, url] = NAMED_CHANGE_REQUEST.exec(word) ?? [];
      target = number ?? url;
      if (target !== undefined) break;
    }
    if (target === undefined) {
      closesAny = true;
    } else {
      named.add(Number(target));
    }
  }
  if (!matchedImmediate) return undefined;
  return closesAny ? "any" : named;
}
