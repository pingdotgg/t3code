import { builtInSourceControlDefinitions } from "@t3tools/source-control-definitions/registry";
export const sourceControlDefinitions = builtInSourceControlDefinitions;

/** A host CLI command that merges or closes a change request, such as `gh pr merge`. */
export const isChangeRequestCloseCommand = (command: string) =>
  sourceControlDefinitions.definitions.some(
    (definition) => definition.changeRequestCloseCommand?.test(command) === true,
  );

// A quoted or bare shell word, or a separator that ends the command. An unclosed quote runs to the
// end. A closed one right after `=` stays in that word and is unquoted before matching, so
// `--id="19"` names 19 and `--subject="20"` names none.
const SHELL_WORD =
  /"((?:\\[\s\S]|[^"\\])*)"?|'([^']*)'?|((?:\\[\s\S]|[^\s"'\\;&|])+(?:(?<==)(?:"(?:\\[\s\S]|[^"\\])*"|'[^']*'))?)|([;&|\n])/gu;
// A whole word that names one, so a number inside `--subject "Release 20"` does not. Of the
// hosts' close commands only Azure's selects one with a flag, so `--subject=2026` and
// `--body=<pull request URL>` are option text.
const NAMED_CHANGE_REQUEST = /^(?:--id=)?#?(\d+)$|^(?!-)\S*\/(?:pulls?|merge_requests)\/(\d+)\/?$/u;
// Codex runs a command as `<shell> -lc <script>`, quoting the script in pieces such as
// `"gh pr merge --body \"it's done"'!"'`, so the words are read from the script the shell gets.
// Only a shell's own option opens one: other text before a command, such as a heredoc, has
// apostrophes that quote nothing.
const WRAPPED_SCRIPT =
  /(sh(?:\.exe)?(?: +[\w-]+){0,4} +-\w*c +)((?:"(?:\\[\s\S]|[^"\\])*"|'[^']*')+)/gu;

const unquote = (word: string) =>
  Array.from(
    word.matchAll(SHELL_WORD),
    ([, double, single]) => double?.replace(/\\([\\"$`])/gu, "$1") ?? single,
  ).join("");

/**
 * The change request numbers a merge or close command names, or "any" when one names none, as a
 * bare `gh pr merge` on the checked-out branch or `gh stack merge` does.
 */
export function changeRequestsClosedBy(input: string): ReadonlySet<number> | "any" {
  const named = new Set<number>();
  // Each wrapped script is read by itself, so the words after its wrapper are not its arguments.
  const scripts = [input];
  for (const script of scripts) {
    const command = script.replace(WRAPPED_SCRIPT, (_, shell: string, word: string) => {
      scripts.push(unquote(word));
      return `${shell}''`;
    });
    for (const { changeRequestCloseCommand: close } of sourceControlDefinitions.definitions) {
      if (close === undefined) continue;
      for (const match of command.matchAll(new RegExp(close.source, `${close.flags}g`))) {
        // From the match's start, since Azure's match runs through `--id` to `--status`.
        const args = command.slice(match.index);
        // Every host's merge and close takes one change request, so any later one is option text.
        let target: string | undefined;
        let end = -1;
        for (const {
          0: fragment,
          1: double,
          2: single,
          3: bare,
          4: separator,
          index,
        } of args.matchAll(SHELL_WORD)) {
          if (separator !== undefined) break;
          // The tail of a word such as `"Fix for "19` is not a whole word.
          const continues = index === end;
          end = index + fragment.length;
          // A closing quote opens no word, as in `out="$(gh pr merge)"; echo "exit 5"`.
          if (continues && /^["']\s*[;&|\n]/u.test(fragment)) break;
          if (continues) continue;
          // A comment ends the command.
          if (bare !== undefined && /^#(?!\d+$)/u.test(bare)) break;
          const word = double ?? single ?? bare?.replace(/\\([\s\S])|["']/gu, "$1") ?? "";
          const [, number, url] = NAMED_CHANGE_REQUEST.exec(word) ?? [];
          target = number ?? url;
          if (target !== undefined) break;
        }
        if (target === undefined) return "any";
        named.add(Number(target));
      }
    }
  }
  return named.size === 0 ? "any" : named;
}
