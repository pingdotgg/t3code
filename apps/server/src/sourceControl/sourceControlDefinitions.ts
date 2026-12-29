import { builtInSourceControlDefinitions } from "@t3tools/source-control-definitions/registry";
export const sourceControlDefinitions = builtInSourceControlDefinitions;

/** A host CLI command that merges or closes a change request, such as `gh pr merge`. */
export const isChangeRequestCloseCommand = (command: string) =>
  sourceControlDefinitions.definitions.some(
    (definition) => definition.changeRequestCloseCommand?.test(command) === true,
  );

// A separator, a comment, or a whole shell word with its quoted pieces, so punctuation and line
// breaks inside an option's text do not end the command. An unclosed quote runs to the end. `#19`
// alone is a word, since agents write it for the pull request.
const SHELL_TOKEN =
  /[;&|\n]|#(?!\d+(?:[\s;&|]|$))[^\n]*|(?:\\(?:\r\n|[\s\S])|\$'(?:\\[\s\S]|[^'\\])*'?|"(?:\\[\s\S]|[^"\\])*"?|'[^']*'?|[^\s"'\\;&|])+/gu;
const SHELL_QUOTE =
  /\\(?:\r?\n|([\s\S]))|\$'((?:\\[\s\S]|[^'\\])*)'?|"((?:\\[\s\S]|[^"\\])*)"?|'([^']*)'?/gu;
const unquote = (word: string) =>
  word.replace(
    SHELL_QUOTE,
    (_, escaped?: string, ansi?: string, double?: string, single?: string) =>
      escaped ??
      ansi?.replace(/\\(['\\])/gu, "$1") ??
      double?.replace(/\\([\\"$`])/gu, "$1") ??
      single ??
      "",
  );
// A whole word that names one, so a number inside `--subject "Release 20"` does not. Of the
// hosts' close commands only Azure's selects one with a flag, so `--subject=2026` and
// `--body=<pull request URL>` are option text.
const NAMED_CHANGE_REQUEST = /^(?:--id=)?#?(\d+)$|^(?!-)\S*\/(?:pulls?|merge_requests)\/(\d+)\/?$/u;

/**
 * The change request numbers a merge or close command names, or "any" when one names none, as a
 * bare `gh pr merge` on the checked-out branch or `gh stack merge` does.
 */
export function changeRequestsClosedBy(command: string): ReadonlySet<number> | "any" {
  const tokens = Array.from(command.matchAll(SHELL_TOKEN), ({ 0: text, index }) => ({
    text,
    index,
    end: index + text.length,
  }));
  const named = new Set<number>();
  // Codex runs a command as `<shell> -lc <script>`, quoting the script in pieces such as
  // `"gh pr merge --body \"it's done"'!"'`, so a match inside a word is read from what the shell
  // gets. A set, so text that mentions many commands is read once.
  const scripts = new Set<string>();
  for (const { changeRequestCloseCommand: close } of sourceControlDefinitions.definitions) {
    if (close === undefined) continue;
    for (const match of command.matchAll(new RegExp(close.source, `${close.flags}g`))) {
      const matchEnd = match.index + match[0].length;
      const around = tokens.find(({ index, end }) => index <= match.index && end >= matchEnd);
      if (around !== undefined) {
        // A comment runs nothing.
        if (!around.text.startsWith("#")) scripts.add(unquote(around.text));
        continue;
      }
      // Every host's merge and close takes one change request, so any later one is option text.
      let target: string | undefined;
      for (const { text, index } of tokens) {
        // From the match's start, since Azure's match runs through `--id` to `--status`.
        if (index < match.index) continue;
        if (/^(?:[;&|\n]|#(?!\d+$))/u.test(text)) break;
        const [, number, url] = NAMED_CHANGE_REQUEST.exec(unquote(text)) ?? [];
        target = number ?? url;
        if (target !== undefined) break;
      }
      if (target === undefined) return "any";
      named.add(Number(target));
    }
  }
  for (const script of scripts) {
    const closed = changeRequestsClosedBy(script);
    if (closed === "any") return "any";
    for (const number of closed) named.add(number);
  }
  return named;
}
