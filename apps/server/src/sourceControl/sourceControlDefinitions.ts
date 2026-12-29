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
const SHELL_WRAPPER = /^\S+ -l?c ((?:"(?:\\[\s\S]|[^"\\])*"|'[^']*')+)$/u;
// Options whose next word is option text rather than the change request target (`--id` excluded).
const VALUE_OPTIONS = new Set([
  "-b",
  "--body",
  "-F",
  "--body-file",
  "-t",
  "--subject",
  "--title",
  "-c",
  "--comment",
  "-m",
  "--message",
  "--squash-message",
  "--merge-commit-message",
  "--description",
  "--match-head-commit",
  "--author-email",
  "--sha",
  "--status",
  "-R",
  "--repo",
  "--repository",
  "-p",
  "--project",
  "--org",
  "--organization",
  "--source-branch",
  "--target-branch",
  "--merge-strategy",
]);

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

/**
 * Slices `command` from a matched close command. When the match sits inside an outer quoted
 * wrapper (such as `cd x && /bin/zsh -lc "gh pr merge ..." > log`), unwraps the entire
 * concatenated script word so adjacent pieces stay intact and later commands cannot bleed in.
 */
function sliceMatchedCommand(command: string, start: number): string {
  let quote: '"' | "'" | "$'" | null = null;
  for (let i = 0; i < start; i++) {
    const ch = command[i];
    if (quote === null) {
      if (ch === "\\") {
        i++;
      } else if (ch === "#" && (i === 0 || /[\s;&|]/u.test(command[i - 1]!))) {
        const newline = command.indexOf("\n", i + 1);
        if (newline === -1) break;
        i = newline;
      } else if (ch === "$" && command[i + 1] === "'") {
        quote = "$'";
        i++;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      }
    } else if (quote === '"') {
      if (ch === "\\") i++;
      else if (ch === '"') quote = null;
    } else if (quote === "$'") {
      if (ch === "\\") i++;
      else if (ch === "'") quote = null;
    } else if (ch === "'") {
      quote = null;
    }
  }
  if (quote === null) return command.slice(start);
  let { text: inner, next: pos } = readQuotedPiece(command, start, quote);
  while (pos < command.length) {
    const ch = command[pos]!;
    if (ch === '"' || ch === "'") {
      const piece = readQuotedPiece(command, pos + 1, ch);
      inner += piece.text;
      pos = piece.next;
    } else if (ch === "$" && command[pos + 1] === "'") {
      const piece = readQuotedPiece(command, pos + 2, "$'");
      inner += piece.text;
      pos = piece.next;
    } else if (ch === "\\" && pos + 1 < command.length) {
      inner += command[pos + 1]!;
      pos += 2;
    } else if (/[\s;&|#<>]/u.test(ch)) {
      break;
    } else {
      inner += ch;
      pos++;
    }
  }
  return inner;
}

/**
 * The change request numbers a merge or close command names, or "any" when one names none, as a
 * bare `gh pr merge` on the checked-out branch or `gh stack merge` does.
 */
export function changeRequestsClosedBy(input: string): ReadonlySet<number> | "any" {
  const [, script] = SHELL_WRAPPER.exec(input) ?? [];
  const command =
    script === undefined
      ? input
      : Array.from(
          script.matchAll(SCRIPT_PIECE),
          ([, double, single]) => double?.replace(/\\([\\"$`])/gu, "$1") ?? single,
        ).join("");
  const named = new Set<number>();
  for (const { changeRequestCloseCommand: close } of sourceControlDefinitions.definitions) {
    if (close === undefined) continue;
    for (const match of command.matchAll(new RegExp(close.source, `${close.flags}g`))) {
      // From the match's start, since Azure's match runs through `--id` to `--status`.
      const args = sliceMatchedCommand(command, match.index);
      // Every host's merge and close takes one change request, so any later one is option text.
      let target: string | undefined;
      let word: string | undefined;
      let end = -1;
      let skipNext = false;
      const flushWord = () => {
        if (word === undefined) return false;
        const current = word;
        word = undefined;
        if (skipNext) {
          skipNext = false;
          return false;
        }
        if (VALUE_OPTIONS.has(current)) {
          skipNext = true;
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
          skipNext = true;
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
  return named.size === 0 ? "any" : named;
}
