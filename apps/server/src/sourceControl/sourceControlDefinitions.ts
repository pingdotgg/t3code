import { builtInSourceControlDefinitions } from "@t3tools/source-control-definitions/registry";
export const sourceControlDefinitions = builtInSourceControlDefinitions;

/** A host CLI command that merges or closes a change request, such as `gh pr merge`. */
export const isChangeRequestCloseCommand = (command: string) =>
  sourceControlDefinitions.definitions.some(
    (definition) => definition.changeRequestCloseCommand?.test(command) === true,
  );

// Tokenizes separators together with quotes so punctuation and newlines inside option values
// stay intact while unquoted separators still end the command.
const SHELL_TOKEN =
  /(\\\r?\n)|([;&|\n])|\$'((?:\\[\s\S]|[^'\\])*)'?|"((?:\\[\s\S]|[^"\\])*)"?|'([^']*)'?|((?:\\(?!\r?\n)[\s\S]|[^\s"'\\;&|$]|\$(?!'))+(?:(?<==)(?:\$'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*"|'[^']*'))?)/gu;
const SCRIPT_PIECE = /"((?:\\[\s\S]|[^"\\])*)"|'([^']*)'/gu;
// A whole word that names one, so a number inside `--subject "Release 20"` does not. Of the
// hosts' close commands only Azure's selects one with a flag, so `--subject=2026` and
// `--body=<pull request URL>` are option text.
const NAMED_CHANGE_REQUEST = /^(?:--id=)?#?(\d+)$|^(?!-)\S*\/(?:pulls?|merge_requests)\/(\d+)\/?$/u;
// Codex runs a command as `<shell> -lc <script>`, quoting the script in pieces such as
// `"gh pr merge --body \"it's done"'!"'`, so the words are read from the script the shell gets.
const SHELL_WRAPPER = /^\S+ -l?c ((?:"(?:\\[\s\S]|[^"\\])*"|'[^']*')+)$/u;

/**
 * Slices `command` from a matched close command. When the match sits inside an outer quoted
 * wrapper (such as `cd x && /bin/zsh -lc "gh pr merge ..." > log`), unwraps only up to its
 * closing quote so following commands cannot bleed into this match.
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
  const closing = quote === '"' ? '"' : "'";
  const escapes = quote === '"' || quote === "$'";
  let end = start;
  while (end < command.length) {
    const ch = command[end];
    if (escapes && ch === "\\") {
      end += 2;
      continue;
    }
    if (ch === closing) break;
    end++;
  }
  const inner = command.slice(start, end);
  return quote === '"' ? inner.replace(/\\([\\"$`])/gu, "$1") : inner;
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
      let end = -1;
      for (const {
        0: fragment,
        1: lineContinuation,
        2: separator,
        3: ansiSingle,
        4: double,
        5: single,
        6: bare,
        index,
      } of args.matchAll(SHELL_TOKEN)) {
        if (lineContinuation !== undefined) {
          if (index === end) end = index + fragment.length;
          continue;
        }
        if (separator !== undefined) break;
        // The tail of a word such as `"Fix for "19` is not a whole word.
        const continues = index === end;
        end = index + fragment.length;
        if (continues) continue;
        // A comment ends the command.
        if (bare !== undefined && /^#(?!\d+$)/u.test(bare)) break;
        const word =
          ansiSingle ?? double ?? single ?? bare?.replace(/\\([\s\S])|["']/gu, "$1") ?? "";
        const [, number, url] = NAMED_CHANGE_REQUEST.exec(word) ?? [];
        target = number ?? url;
        if (target !== undefined) break;
      }
      if (target === undefined) return "any";
      named.add(Number(target));
    }
  }
  return named.size === 0 ? "any" : named;
}
