import { builtInSourceControlDefinitions } from "@t3tools/source-control-definitions/registry";
export const sourceControlDefinitions = builtInSourceControlDefinitions;

/** A host CLI command that merges or closes a change request, such as `gh pr merge`. */
export const isChangeRequestCloseCommand = (command: string) =>
  sourceControlDefinitions.definitions.some(
    (definition) => definition.changeRequestCloseCommand?.test(command) === true,
  );

// A quoted or bare shell word. An unclosed quote, as `cd x && /bin/zsh -lc "gh pr merge 19"`
// leaves after the match, runs to the end. A closed one right after `=` stays in that word and is
// unquoted before matching, so `--id="19"` names 19 and `--subject="20"` names none, while the
// wrapper's closing quote in `-lc "gh pr merge 19" > "log"` still ends the word `19`.
const SHELL_WORD =
  /"((?:\\[\s\S]|[^"\\])*)"?|'([^']*)'?|((?:\\[\s\S]|[^\s"'\\])+(?:(?<==)(?:"(?:\\[\s\S]|[^"\\])*"|'[^']*'))?)/gu;
// A whole word that names one, so a number inside `--subject "Release 20"` does not. Of the
// hosts' close commands only Azure's selects one with a flag, so `--subject=2026` and
// `--body=<pull request URL>` are option text.
const NAMED_CHANGE_REQUEST = /^(?:--id=)?#?(\d+)$|^(?!-)\S*\/(?:pulls?|merge_requests)\/(\d+)\/?$/u;
// Codex runs a command as `<shell> -lc <script>`, quoting the script in pieces such as
// `"gh pr merge --body \"it's done"'!"'`, so the words are read from the script the shell gets.
const SHELL_WRAPPER = /^\S+ -l?c ((?:"(?:\\[\s\S]|[^"\\])*"|'[^']*')+)$/u;

const CLOSE_COMMANDS = sourceControlDefinitions.definitions.flatMap(
  ({ changeRequestCloseCommand: close, changeRequestCloseLaterFlag: later }) =>
    close === undefined
      ? []
      : [
          {
            close: new RegExp(close.source, `${close.flags}g`),
            later,
            laterWord: later && new RegExp(`^(?:${later.source})$`, later.flags),
          },
        ],
);

/**
 * The change request numbers a merge or close command names, or "any" when one names none, as a
 * bare `gh pr merge` on the checked-out branch or `gh stack merge` does. A command that leaves the
 * merge to the host, as `gh pr merge 19 --auto` does, ends none itself: undefined when every
 * command in the input is one.
 */
export function changeRequestsClosedBy(input: string): ReadonlySet<number> | "any" | undefined {
  const [, script] = SHELL_WRAPPER.exec(input) ?? [];
  const command =
    script === undefined
      ? input
      : Array.from(
          script.matchAll(SHELL_WORD),
          ([, double, single]) => double?.replace(/\\([\\"$`])/gu, "$1") ?? single,
        ).join("");
  const named = new Set<number>();
  let left = false;
  for (const { close, later, laterWord } of CLOSE_COMMANDS) {
    // The flag is looked for once per command, however many matches that command holds: where
    // the command a match is in ends, and the last whole word there that is the flag.
    let commandEnd = -1;
    let lastLater = -1;
    for (const match of command.matchAll(close)) {
      // From the match's start, since Azure's match runs through `--id` to `--status`.
      const args = command.slice(match.index).split(/[;&|\n]/u, 1)[0] ?? "";
      const first = match.index + args.length !== commandEnd;
      if (first) {
        commandEnd = match.index + args.length;
        lastLater = -1;
      }
      // The words past the target are read only when the flag's text is somewhere in them.
      const mayLeave = first && later?.test(args) === true;
      // Every host's merge and close takes one change request, so any later one is option text.
      let target: string | undefined;
      let end = -1;
      for (const { 0: fragment, 1: double, 2: single, 3: bare, index } of lastLater < match.index
        ? args.matchAll(SHELL_WORD)
        : []) {
        // The tail of a word such as `"Fix for "19` is not a whole word.
        const continues = index === end;
        end = index + fragment.length;
        if (continues) continue;
        // A comment ends the command.
        if (bare !== undefined && /^#(?!\d+$)/u.test(bare)) break;
        const word = double ?? single ?? bare?.replace(/\\([\s\S])|["']/gu, "$1") ?? "";
        if (mayLeave && laterWord?.test(word) === true) {
          lastLater = match.index + index;
          continue;
        }
        if (target !== undefined) continue;
        const [, number, url] = NAMED_CHANGE_REQUEST.exec(word) ?? [];
        target = number ?? url;
        if (target !== undefined && !mayLeave) break;
      }
      if (lastLater >= match.index) {
        left = true;
        continue;
      }
      if (target === undefined) return "any";
      named.add(Number(target));
    }
  }
  return named.size > 0 ? named : left ? undefined : "any";
}
