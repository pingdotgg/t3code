import { builtInSourceControlDefinitions } from "@t3tools/source-control-definitions/registry";
export const sourceControlDefinitions = builtInSourceControlDefinitions;

/** A host CLI command that merges or closes a change request, such as `gh pr merge`. */
export const isChangeRequestCloseCommand = (command: string) =>
  sourceControlDefinitions.definitions.some(
    (definition) => definition.changeRequestCloseCommand?.test(command) === true,
  );

// A whole word that names one, so a number inside `--subject "Release 20"` does not. Of the
// hosts' close commands only Azure's selects one with a flag, so `--subject=2026` and
// `--body=<pull request URL>` are option text.
const NAMED_CHANGE_REQUEST = /^(?:--id=)?#?(\d+)$|^(?!-)\S*\/(?:pulls?|merge_requests)\/(\d+)\/?$/u;
const BARE_TEXT = /[^\s"'\\$;&|()<>]+/uy;
const DOUBLE_QUOTED_TEXT = /[^"\\$]+/uy;
// `#19` names a change request; any other word starting with `#` starts a comment.
const CHANGE_REQUEST_WORD = /#\d+(?=[\s;&|()<>]|$)/uy;
// Deeper `$(` than any real command nests is read as text, so a long run of them cannot
// overflow the stack.
const MAX_SUBSTITUTION_DEPTH = 32;

/**
 * Gives `visit` each simple command's unquoted words, read the way a shell does, until it
 * returns true. Redirections are left out, and a heredoc body or here-string holding a close
 * command joins `scripts`, since `bash <<'EOF'` runs it. An unclosed quote runs to the end.
 */
function readShellCommands(
  script: string,
  scripts: Array<string>,
  visit: (words: ReadonlyArray<string>) => boolean,
) {
  let at = 0;
  const addScript = (text: string) => {
    if (isChangeRequestCloseCommand(text)) scripts.push(text);
  };
  const readUntil = (pattern: RegExp) => {
    pattern.lastIndex = at;
    const text = pattern.exec(script)?.[0] ?? "";
    at += text.length;
    return text;
  };
  const read = (substitutions: number) => {
    let words: Array<string> = [];
    let word: string | undefined;
    let redirection: "file" | "heredoc" | "here-string" | undefined;
    let heredocs: Array<string> = [];
    let depth = 0;
    const endWord = () => {
      if (word === undefined) return;
      if (redirection === "heredoc") heredocs.push(word);
      else if (redirection === "here-string") addScript(word);
      else if (redirection === undefined) words.push(word);
      redirection = undefined;
      word = undefined;
    };
    const endCommand = () => {
      endWord();
      redirection = undefined;
      if (words.length > 0 && visit(words)) at = script.length;
      words = [];
    };
    while (at < script.length) {
      const char = script.charAt(at++);
      if (char === "\n") {
        endCommand();
        for (const delimiter of heredocs) {
          const start = at;
          let bodyEnd = script.length;
          while (at < script.length) {
            const end = script.indexOf("\n", at);
            const line = script.slice(at, end === -1 ? script.length : end);
            if (line.replace(/^\t+/u, "") === delimiter) bodyEnd = at;
            at = end === -1 ? script.length : end + 1;
            if (bodyEnd !== script.length) break;
          }
          addScript(script.slice(start, bodyEnd));
        }
        heredocs = [];
      } else if (/\s/u.test(char)) {
        endWord();
      } else if (char === ";" || char === "&" || char === "|") {
        endCommand();
      } else if (char === "(") {
        endCommand();
        depth++;
      } else if (char === ")") {
        endCommand();
        if (substitutions > 0 && depth === 0) return;
        depth--;
      } else if (char === "<" || char === ">") {
        // The digits before it are a file descriptor, as in `2>log`.
        if (word !== undefined && /^\d+$/u.test(word)) word = undefined;
        endWord();
        const operator = char + readUntil(/(?:<<|<-?|[>&|])?/uy);
        redirection =
          operator === "<<<"
            ? "here-string"
            : operator === "<<" || operator === "<<-"
              ? "heredoc"
              : "file";
      } else if (char === "#" && word === undefined && readUntil(CHANGE_REQUEST_WORD) === "") {
        const end = script.indexOf("\n", at);
        at = end === -1 ? script.length : end;
      } else if (char === "'") {
        const end = script.indexOf("'", at);
        word = (word ?? "") + script.slice(at, end === -1 ? script.length : end);
        at = end === -1 ? script.length : end + 1;
      } else if (char === '"') {
        word ??= "";
        while (at < script.length) {
          word += readUntil(DOUBLE_QUOTED_TEXT);
          const quoted = script.charAt(at++);
          if (quoted === '"') break;
          if (
            quoted === "$" &&
            script.charAt(at) === "(" &&
            substitutions < MAX_SUBSTITUTION_DEPTH
          ) {
            at++;
            read(substitutions + 1);
            word += "$()";
          } else if (quoted === "\\" && '\\"$`'.includes(script.charAt(at))) {
            word += script.charAt(at++);
          } else if (quoted === "\\" && script.charAt(at) === "\n") {
            at++;
          } else {
            word += quoted;
          }
        }
      } else if (
        char === "$" &&
        script.charAt(at) === "(" &&
        substitutions < MAX_SUBSTITUTION_DEPTH
      ) {
        at++;
        read(substitutions + 1);
        word = `${word ?? ""}$()`;
      } else if (char === "\\") {
        // A backslash before a line break continues the line.
        const escaped = script.charAt(at++);
        if (escaped !== "\n") word = (word ?? "") + escaped;
      } else {
        at--;
        word = (word ?? "") + (readUntil(BARE_TEXT) || script.charAt(at++));
      }
    }
    endCommand();
  };
  read(0);
}

/**
 * The change request numbers a merge or close command names, or "any" when one names none, as a
 * bare `gh pr merge` on the checked-out branch or `gh stack merge` does.
 */
export function changeRequestsClosedBy(input: string): ReadonlySet<number> | "any" {
  const named = new Set<number>();
  let unnamed = false;
  // A quoted word holding a close command is a script of its own, as in Codex's
  // `<shell> -lc "gh pr merge 19"`, and is read after the script that holds it.
  const scripts = [input];
  for (const script of scripts) {
    if (unnamed) break;
    readShellCommands(script, scripts, (command) => {
      const words = command.map((word) => {
        if (!/\s/u.test(word) || !isChangeRequestCloseCommand(word)) return word;
        scripts.push(word);
        return "";
      });
      const text = words.join(" ");
      for (const { changeRequestCloseCommand: close } of sourceControlDefinitions.definitions) {
        const match = close?.exec(text);
        if (!match) continue;
        // From the match's start, since Azure's match runs through `--id` to `--status`.
        let next = 0;
        const first = words.findIndex((word) => (next += word.length + 1) > match.index);
        // Every host's merge and close takes one change request, so any later one is option text.
        let target: string | undefined;
        for (let index = first; index < words.length && target === undefined; index++) {
          const [, number, url] = NAMED_CHANGE_REQUEST.exec(words[index] ?? "") ?? [];
          target = number ?? url;
        }
        if (target === undefined) unnamed = true;
        else named.add(Number(target));
      }
      return unnamed;
    });
  }
  return unnamed || named.size === 0 ? "any" : named;
}
