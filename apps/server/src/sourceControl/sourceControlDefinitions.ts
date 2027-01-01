import { builtInSourceControlDefinitions } from "@t3tools/source-control-definitions/registry";
export const sourceControlDefinitions = builtInSourceControlDefinitions;

/** A host CLI command that merges or closes a change request, such as `gh pr merge`. */
export const isChangeRequestCloseCommand = (command: string) =>
  sourceControlDefinitions.definitions.some(
    (definition) => definition.changeRequestCloseCommand?.test(command) === true,
  );

// A host CLI's change request and API commands other than its plain reads, or a host's API address.
const CHANGE_REQUEST_CLI =
  /\b(?:gh|glab|az\s+repos|tea|fj|gt|cafe|src|origin)\s+(?:-{1,2}\w[\w-]*(?:=\S+|\s+[^\s-]\S*)?\s+)*(?:pr|pulls?|mr|stack|api)\b(?!\s+(?:view|show|list|ls|status|checks|diff|checkout|create|new)\b)/u;
const HOST_API = /\bapi\.(?:github|bitbucket)\b|\/api\/v\d|\/rest\/api\/|\/_apis\//u;
const HOST_TOOL = /git(?:hub|lab|ea|cafe)|forgejo|bitbucket|azure|pull_?request|merge_?request/iu;
const T3_TOOL = /t3[-_]code/u;

/**
 * Whether a turn's command or tool call may have changed a change request on its host. Generous,
 * as a wrong yes only costs reads of the host. T3 Code's own tools report their writes themselves,
 * and a script that calls the host inside goes unseen.
 */
export function mayChangeChangeRequest(
  item:
    | { readonly type: "command_execution"; readonly input: string }
    | {
        readonly type: "dynamic_tool";
        readonly toolName: string | null;
        readonly input: unknown;
      },
): boolean {
  if (item.type === "command_execution") {
    return CHANGE_REQUEST_CLI.test(item.input) || HOST_API.test(item.input);
  }
  if (item.toolName !== null && T3_TOOL.test(item.toolName)) return false;
  if (item.toolName !== null && HOST_TOOL.test(item.toolName)) return true;
  const { input } = item;
  return (
    typeof input === "object" &&
    input !== null &&
    "command" in input &&
    typeof input.command === "string" &&
    mayChangeChangeRequest({ type: "command_execution", input: input.command })
  );
}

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
          script.matchAll(SHELL_WORD),
          ([, double, single]) => double?.replace(/\\([\\"$`])/gu, "$1") ?? single,
        ).join("");
  const named = new Set<number>();
  for (const { changeRequestCloseCommand: close } of sourceControlDefinitions.definitions) {
    if (close === undefined) continue;
    for (const match of command.matchAll(new RegExp(close.source, `${close.flags}g`))) {
      // From the match's start, since Azure's match runs through `--id` to `--status`.
      const args = command.slice(match.index).split(/[;&|\n]/u, 1)[0] ?? "";
      // Every host's merge and close takes one change request, so any later one is option text.
      let target: string | undefined;
      let end = -1;
      for (const { 0: fragment, 1: double, 2: single, 3: bare, index } of args.matchAll(
        SHELL_WORD,
      )) {
        // The tail of a word such as `"Fix for "19` is not a whole word.
        const continues = index === end;
        end = index + fragment.length;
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
  return named.size === 0 ? "any" : named;
}
