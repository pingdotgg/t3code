import { SourceControlClientDefinition } from "@t3tools/contracts";
import {
  makeSourceControlDefinitionRegistry,
  toClientSourceControlDefinition,
  type SourceControlDefinition,
  type SourceControlDefinitionRegistry,
} from "@t3tools/source-control-core/shared/definition";
import {
  builtInSourceControlDefinitions,
  builtInSourceControlOrder,
} from "@t3tools/source-control-definitions/registry";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

let registry = builtInSourceControlDefinitions;
let installedClientDefinitions: ReadonlyArray<SourceControlClientDefinition> = [];
const decodeClientDefinition = Schema.decodeUnknownOption(SourceControlClientDefinition);

/**
 * The bundled hosts plus the plugins installed on this server, which join at startup. Read it on
 * use rather than capturing what it holds at import time, which predates the installed plugins.
 */
export const sourceControlDefinitions: SourceControlDefinitionRegistry = new Proxy(registry, {
  get: (_, key) => Reflect.get(registry, key),
});

/** Installed hosts are asked first: several bundled ones accept their routes on any hostname. */
export function useInstalledSourceControlDefinitions(
  definitions: ReadonlyArray<SourceControlDefinition>,
) {
  const kinds = definitions.map(({ kind }) => kind);
  installedClientDefinitions = definitions.flatMap((definition) => {
    try {
      const decoded = decodeClientDefinition(toClientSourceControlDefinition(definition));
      return Option.isSome(decoded) ? [decoded.value] : [];
    } catch {
      return [];
    }
  });
  registry = makeSourceControlDefinitionRegistry(
    [...builtInSourceControlDefinitions.definitions, ...definitions],
    {
      claimChangeRequestUrlsFirst: [
        ...kinds,
        ...builtInSourceControlOrder.claimChangeRequestUrlsFirst,
      ],
      recognizeRemotesIn: [...kinds, ...builtInSourceControlOrder.recognizeRemotesIn],
    },
  );
}

/** Pure-data definitions for installed plugins, sent to connected clients in `ServerConfig`. */
export function installedSourceControlClientDefinitions(): ReadonlyArray<SourceControlClientDefinition> {
  return installedClientDefinitions;
}

/** A host CLI command that merges or closes a change request, such as `gh pr merge`. */
export const isChangeRequestCloseCommand = (command: string) =>
  sourceControlDefinitions.definitions.some((definition) => {
    const close = definition.changeRequestCloseCommand;
    if (close === undefined) return false;
    const stateless =
      close.global || close.sticky
        ? new RegExp(close.source, close.flags.replace(/[gy]/gu, ""))
        : close;
    return stateless.test(command);
  });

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
    const globalFlags = `${close.flags.replace(/[gy]/gu, "")}g`;
    for (const match of command.matchAll(new RegExp(close.source, globalFlags))) {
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
