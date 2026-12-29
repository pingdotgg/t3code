import { builtInSourceControlDefinitions } from "@t3tools/source-control-definitions/registry";
export const sourceControlDefinitions = builtInSourceControlDefinitions;

/** A host CLI command that merges or closes a change request, such as `gh pr merge`. */
export const isChangeRequestCloseCommand = (command: string) =>
  sourceControlDefinitions.definitions.some(
    (definition) => definition.changeRequestCloseCommand?.test(command) === true,
  );

// A line continuation, a separator, or a piece of a shell word. A quote opened after a space or `=`
// holds separators as text, unless a `$(` in it can nest quotes. Any other ends at a separator, as
// the closing one in `cd x && /bin/zsh -lc "gh pr merge 19" && ls` does. `--id="19"` is one piece.
const SHELL_TOKEN =
  /(\\\r?\n)|([;&|\n])|(?<=\s)(?:"((?:\\[\s\S]|\$(?!\()|[^"\\$])*)"|\$'(?:\\[\s\S]|[^'\\])*'|'([^']*)'(?:\\''[^']*')*|\\"(?:(?!\\"|\$\()[\s\S])*\\")|"((?:\\[^;&|\n]|[^"\\;&|\n])*)"?|'([^';&|\n]*)'?|((?:\\[^;&|\n]|[^\s"'\\;&|])+(?:(?<==)"(?:\\[\s\S]|\$(?!\()|[^"\\$])*"|(?<==)'[^']*'|(?<==\$)'(?:\\[\s\S]|[^'\\])*')?)/gu;
const SCRIPT_PIECE = /"((?:\\[\s\S]|[^"\\])*)"|'([^']*)'/gu;
// Options of the hosts' merge and close commands whose next word is text. GitHub's `-m` takes none.
const TEXT_OPTION =
  /^(?:-[bct]|--(?:body|subject|title|comment|description|message|squash-message|merge-commit-message))$/u;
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
    let readTo = 0;
    for (const match of command.matchAll(new RegExp(close.source, `${close.flags}g`))) {
      // A mention in the text of the command just read is not another command.
      if (match.index < readTo) continue;
      // Every host's merge and close takes one change request, so any later one is option text.
      let target: string | undefined;
      let end = -1;
      let isText = false;
      // From the match's start, since Azure's match runs through `--id` to `--status`.
      for (const token of command.slice(match.index).matchAll(SHELL_TOKEN)) {
        const [fragment, continuation, separator, double, single, tail, singleTail, bare] = token;
        if (separator !== undefined) break;
        if (continuation !== undefined) continue;
        // The tail of a word such as `"Fix for "19` is not a whole word.
        const continues = token.index === end;
        end = token.index + fragment.length;
        if (continues) continue;
        // A comment ends the command.
        if (bare !== undefined && /^#(?!\d+$)/u.test(bare)) break;
        const word =
          double ?? single ?? tail ?? singleTail ?? bare?.replace(/\\([\s\S])|["']/gu, "$1") ?? "";
        const [, number, url] = (!isText && NAMED_CHANGE_REQUEST.exec(word)) || [];
        target = number ?? url;
        if (target !== undefined) break;
        isText = !isText && TEXT_OPTION.test(word);
      }
      if (target === undefined) return "any";
      named.add(Number(target));
      readTo = match.index + end;
    }
  }
  return named.size === 0 ? "any" : named;
}
