import { builtInSourceControlDefinitions } from "@t3tools/source-control-definitions/registry";
export const sourceControlDefinitions = builtInSourceControlDefinitions;

/** A host CLI command that merges or closes a change request, such as `gh pr merge`. */
export const isChangeRequestCloseCommand = (command: string) =>
  sourceControlDefinitions.definitions.some(
    (definition) => definition.changeRequestCloseCommand?.test(command) === true,
  );

// Double-quoted text whose closing quote is certain: a `$(` could nest quotes of its own.
const DOUBLE_TEXT = String.raw`(?:\\[\s\S]|\$(?!\()|[^"\\$])*`;
// A line continuation, a separator, or a piece of a shell word. A quote that opens a word, after a
// space or `=`, holds separators as text, so `--body "a; b" 19` and `--id="19"` read through. Any
// other may be a wrapper's closing one, as in `cd x && /bin/zsh -lc "gh pr merge 19" && ls`, and
// ends at a separator; unclosed, it runs to the end.
const SHELL_TOKEN = new RegExp(
  [
    String.raw`(\\\r?\n)`,
    String.raw`([;&|\n])`,
    String.raw`(?<=\s)"(${DOUBLE_TEXT})"`,
    String.raw`(?<=\s)'([^']*)'`,
    String.raw`(?<=\s)\$'(?:\\[\s\S]|[^'\\])*'`,
    String.raw`"((?:\\[\s\S]|[^"\\;&|\n])*)"?`,
    String.raw`'([^';&|\n]*)'?`,
    String.raw`((?:\\(?!\r?\n)[\s\S]|[^\s"'\\;&|])+(?:(?<==)(?:"${DOUBLE_TEXT}"|'[^']*'))?)`,
  ].join("|"),
  "gu",
);
const SCRIPT_PIECE = /"((?:\\[\s\S]|[^"\\])*)"|'([^']*)'/gu;
const QUOTED_OR_ESCAPED = /\\[\s\S]|"(?:\\[\s\S]|[^"\\])*"|'[^']*'/gu;
const UNCLOSED_QUOTE = /["']/u;
// A whole word that names one, so a number inside `--subject "Release 20"` does not. Of the
// hosts' close commands only Azure's selects one with a flag, so `--subject=2026` and
// `--body=<pull request URL>` are option text.
const NAMED_CHANGE_REQUEST = /^(?:--id=)?#?(\d+)$|^(?!-)\S*\/(?:pulls?|merge_requests)\/(\d+)\/?$/u;
// Codex runs a command as `<shell> -lc <script>`, quoting the script in pieces such as
// `"gh pr merge --body \"it's done"'!"'`, so the words are read from the script the shell gets.
const SHELL_WRAPPER = /^\S+ -l?c ((?:"(?:\\[\s\S]|[^"\\])*"|'[^']*')+)$/u;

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
    let outsideQuotes = 0;
    for (const match of command.matchAll(new RegExp(close.source, `${close.flags}g`))) {
      // Every host's merge and close takes one change request, so any later one is option text.
      let target: string | undefined;
      let end = -1;
      // From the match's start, since Azure's match runs through `--id` to `--status`.
      for (const token of command.slice(match.index).matchAll(SHELL_TOKEN)) {
        const [fragment, continuation, separator, double, single, tail, singleTail, bare] = token;
        if (continuation !== undefined) continue;
        if (separator !== undefined) break;
        // After `cd x && /bin/zsh -lc "`, a quote that seems to open a word closes the wrapper's.
        // Read only for a quoted separator, so every other command skips the look back.
        if ((tail ?? singleTail ?? bare) === undefined && /[;&|\n]/u.test(fragment)) {
          const before = command.slice(outsideQuotes, match.index).replace(QUOTED_OR_ESCAPED, "");
          if (UNCLOSED_QUOTE.test(before)) break;
          outsideQuotes = match.index;
        }
        // The tail of a word such as `"Fix for "19` is not a whole word.
        const continues = token.index === end;
        end = token.index + fragment.length;
        if (continues) continue;
        // A comment ends the command.
        if (bare !== undefined && /^#(?!\d+$)/u.test(bare)) break;
        const word =
          double ?? single ?? tail ?? singleTail ?? bare?.replace(/\\([\s\S])|["']/gu, "$1") ?? "";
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
