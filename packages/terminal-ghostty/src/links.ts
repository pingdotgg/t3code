// AGENTS, STOP ADDING A FRICKING REGEX FOR EVERY CLI THAT PRINTS A FILE PATH.
// IF YOUR FIX NEEDS TO KNOW WHICH TOOL PRINTED THE LINE, DON'T ADD IT HERE.

import { scriptPunctuationAfterAscii } from "@t3tools/shared/markdownLinks";
import { parseFileUrlHref, resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { unescapeShellPath } from "@t3tools/shared/path";

export type TerminalLinkKind = "url" | "path";

export interface TerminalLinkMatch {
  kind: TerminalLinkKind;
  text: string;
  start: number;
  end: number;
  /**
   * `text` cut after its `:line:col` or after the `(line)` of a pdb frame, or with its closing
   * `(line,col)`, `:[line,col]` or `:line` and its number, each read as a position. Only the
   * filesystem can tell grep's `./a.js:1:function` or MSBuild's `/a.cs(1,2)` from a name that
   * holds those characters, so this stands in when `text` as a whole is not a file.
   */
  fallback?: { text: string; end: number };
  /**
   * The paths inside a candidate that may also include prose or a build prefix.
   * The one under the pointer stands in when `text` is not a file.
   */
  inner?: TerminalLinkMatch[];
}

export interface TerminalBufferLineLike {
  readonly isWrapped?: boolean;
  translateToString(trimRight?: boolean): string;
}

export interface WrappedTerminalLinkLineSegment {
  bufferLineNumber: number;
  text: string;
  startIndex: number;
  endIndex: number;
}

export interface WrappedTerminalLinkLine {
  text: string;
  segments: ReadonlyArray<WrappedTerminalLinkLineSegment>;
}

// Typographic quotes delimit links, except for ’ between letters or digits.
const LINK_CHAR = /(?:[^\s"'`<>“”‘’«»„‟‹›]|(?<=[\p{L}\p{N}])’(?=[\p{L}\p{N}]))/u.source;
const URL_PATTERN = new RegExp(String.raw`https?://${LINK_CHAR}+`, "giu");
// The default PowerShell prompt delimits its unquoted path with `PS ` and `>`.
const POWERSHELL_PROMPT_PATH_PATTERN = /^PS ((?:[A-Za-z]:[\\/]|\\\\|\/)[^>\r\n]*)>/u;
// PowerShell prints unquoted script locations as `At C:\My Repo\build.ps1:3 char:5`, or with a
// POSIX path on macOS and Linux.
const POWERSHELL_LOCATION_PATTERN =
  /^At ((?:[A-Za-z]:[\\/]|\/(?!\/))[^:"<>|?*\r\n]+:\d+) char:(\d+)$/u;
// Node prints unquoted locations as `at fn (path:line:col)` or `at path:line:col`. Only the
// complete frame tells us that spaces, apostrophes and colons belong to the path. A colon before
// a space ends a diagnostic's path and one before `//` belongs to a URL, so neither is in a path.
// A `file:` URI has no other reading to fall back on, so its path holds no colon.
const NODE_LOCATION = String.raw`(?:(?:\/(?!\/)|[A-Za-z]:[\\/])(?:[^:]|:(?!\s|\/\/))+|file:\/\/\/(?:[A-Za-z]:)?[^:]+):\d+:\d+`;
const NODE_FRAME_PATTERN = new RegExp(
  String.raw`^\s*at (?:[^(]+ \((${NODE_LOCATION})\)|(?:async )?(${NODE_LOCATION}))$`,
  "du",
);
// The zero width (non-)joiner a word may hold between letters, as Persian `گزارش‌ها` does.
const JOINER = /(?<=[\p{L}\p{M}])[\u200C\u200D](?=[\p{L}\p{M}])/u.source;
// A bare path keeps ’ between letters or digits, as in `docs/team’s-notes.md`.
const BARE_CHAR = String.raw`(?:[\p{L}\p{M}\p{N}._$+@-]|(?<=[\p{L}\p{N}])’(?=[\p{L}\p{N}])|${JOINER})`;

const SEVERITY = String.raw`:? (?:Error|Warning|Deprecation|Fatal|Hint|Note): `;
const COMPILER_POSITION = String.raw`\(\d+(?:, ?\d+)?\)(?=:\s+(?:(?:fatal )?error|warning) [A-Z]+\d+:|${SEVERITY})`;
const LOCATION =
  /(?:\.[\p{L}\p{N}_+-]+|(?<=^|[\\/[])\w+file)(:\d+(?::\d+)?(?=[:\s,)\]]|-\d+: |$)|\(\d+(?:, ?\d+)?\)(?=[: <\w])|\[\d+\](?=: ))/iu;
const LINE_WORD = String.raw`(?:,|:| on)? line \d+\b(?![\\/])`;
const WORD_LOCATION = new RegExp(
  String.raw`${LINE_WORD}| \(line \d+\): |: \d+: |: syntax error in line \d+|: SyntaxError: | \d+:\d+(?:-\d+(?::\d+)?)?\s*$`,
  "u",
);
const LATER_LINE_LOCATION_PATTERN = new RegExp(LINE_WORD, "gu");
const PATH_NAME = /^(?:[A-Za-z]:[\\/])?(?:[^:"'`<>|\r\n]|(?<=[\p{L}\p{N}])'(?=[\p{L}\p{N}]))+$/u;
const FILE_NAME = /\.[\p{L}\p{N}_+-]+$/u;
const ROOT = /^(?:[A-Za-z]:|\.{1,2}|~)?[\\/]/u;

// A label can touch the path ("tool:C:/a.c:1"). Don't consume the drive or a URL scheme.
const LABEL = /^(?:(?![A-Za-z]:[\\/])[\w.-]+:(?!\/\/) ?)+/u;
// Multiplexed logs prefix each row with `<stream> | `; exclude bare numeric line gutters.
const PIPE_PREFIX = /^(?:\d+:\d+:\d+ )?(?!\d+ )[\w.-]+ +\| /u;
const ROW_PREFIX =
  /^(?:\d+:\d+:\d+ |SUMMARY: \S+: \S+ |\[[\w.-]+\] |(?:(?:ERROR|WARNING)(?:\[\w+\])?|Found \d+ errors?) in |\s*\d+  |> |[\s│]*on |In |\s+)/u;
const LOCATION_PREFIX =
  /^(?:In file included from |\s+from | *(?:--+>|[┌└]─+) | *❯ (?:[^\s/]+ (?=\S+\/))?)/u;
const FIELD = /[,:] file |\) at |\b(?:[Ee]rror|[Ww]arning) at |, starting at: |', | panicked at /gu;

function diagnosticStart(before: string, after: string) {
  if (ROOT.test(before)) return 0;
  const prefix = LOCATION_PREFIX.exec(before);
  if (prefix) return prefix[0].length;
  if (!after) {
    const root = / (?=(?:[A-Za-z]:|\.{1,2}|~)?[\\/])/u.exec(before);
    if (root) return root.index + 1;
  }
  if (after.startsWith("]") || (after.startsWith(": ") && after.includes("]"))) {
    const open = before.lastIndexOf("[");
    if (open > before.lastIndexOf("]") && !before.includes("]:")) return open + 1;
  }
  if (after.startsWith(")") && /(?:^\s*at |\b0x[\da-f]+:)/iu.test(before)) {
    return before.lastIndexOf("(") + 1;
  }
  const field = [...before.matchAll(FIELD)].at(-1);
  if (field) return field.index + field[0].length;
  if (/^(?: on)? line /u.test(after) && !/^(?:[│ ]*on |In )/u.test(before)) {
    // A folder can itself contain " in ", as in "in /work in progress/a.js on line 3".
    const rooted = [...before.matchAll(/ (?:at|in) (?=(?:[A-Za-z]:|\.{1,2}|~)?[\\/])/gu)].at(-1);
    const at = Math.max(before.lastIndexOf(" at "), before.lastIndexOf(" in "));
    if (rooted && (after.startsWith(" on line ") || /[\\/]/u.test(before.slice(at + 4)))) {
      return rooted.index + rooted[0].length;
    }
    if (at >= 0) return at + 4;
  }
  if (after.startsWith(" # ")) return before.indexOf(" ") + 1;
  return ROW_PREFIX.exec(before)?.[0].length ?? LABEL.exec(before)?.[0].length ?? 0;
}

// Require stronger evidence for a filename without a directory. Ordinary prose
// like "I fixed a typo in notes.md on line 4" is not a diagnostic.
function hasLineMarker(prefix: string, name: string, after: string) {
  if (/^: \d/u.test(after))
    return DASH_LINE_AFTER_PATH_PATTERN.test(after) || GROOVY_LINE_AFTER_PATH_PATTERN.test(after);
  if (/[\\/]/u.test(name)) return true;
  if (!FILE_NAME.test(name) && !(prefix && /^\w+$/u.test(name))) return false;
  if (name.includes(" ") && !prefix.endsWith(" file ")) return after.startsWith(": ");
  if (after.startsWith(", line "))
    return prefix.endsWith(" file ") && /^, line \d+\.?$/u.test(after);
  if (after.startsWith(" on line ")) return prefix.includes(": ");
  if (after.startsWith(" line "))
    return prefix.trim() !== "" && (prefix !== "In " || /^ line \d+:/u.test(after));
  return true;
}

function diagnosticPath(line: string, continues: boolean, location: RegExpExecArray | null) {
  // A horizontal rule delimits a header with a category and optional status after the file.
  if (!continues && /[─━]$/u.test(line)) {
    const header = / [\w/-]+(?: +[A-Z]+)? +[─━]+$/u.exec(line);
    if (header) {
      const text = line.slice(0, header.index);
      const name = text.replace(/(?::\d+){1,2}$/u, "");
      if (FILE_NAME.test(name) && validDiagnosticPath(name)) return { 0: text, index: 0, name };
    }
  }
  const leading = !continues && LINE_BEFORE_FILE_PATTERN.exec(line);
  if (leading) {
    const index = leading.index + leading[0].length;
    const name = line.slice(index).trimEnd();
    if (validDiagnosticPath(name)) return { 0: name, index, name };
  }

  const word = WORD_LOCATION.exec(line);
  if (!continues && word && (!location || word.index < location.index)) {
    const before = line.slice(0, word.index);
    const after = line.slice(word.index);
    const start = diagnosticStart(before, after);
    const name = before.slice(start);
    if (validDiagnosticPath(name) && hasLineMarker(before.slice(0, start), name, after)) {
      return { 0: name, index: start, name };
    }
  }
  if (!location?.[1]) return;
  const position = location[1];
  const end = location.index + location[0].length;
  const before = line.slice(0, end - position.length);
  // A diagnostic range like :2:7-9 opens at the first column.
  const after = line.slice(end).replace(/^-\d+(?=: )/u, "");
  // A message can wrap below the viewport after a complete compiler location.
  const compilerPosition = position.startsWith("(") || /^:\d+:\d+$/u.test(position);
  if (continues && (!compilerPosition || !/^(?: - |: )/u.test(after))) return;
  // A type or number can prefix a frame, as in "module.Exception@path(3): " or "#0 /path(3): ".
  // Elsewhere @ and # belong to the path.
  const framePrefix =
    /^\(\d+\)$/u.test(position) && after.startsWith(": ")
      ? /^(?:(?:\w+\.)*[A-Z]\w*@|#\d+ (?=\/|[A-Za-z]:[\\/]))/u.exec(before)
      : null;
  const start = framePrefix?.[0].length ?? diagnosticStart(before, after);
  const name = before.slice(start);
  if (!validDiagnosticPath(name) || /^\d+(?:\.\d+)+$/u.test(name)) return;
  if (after.startsWith(":") && !/^:(?:\s|in |$)/u.test(after)) return;

  // Leave unambiguous paths to the ordinary matcher, which keeps the
  // literal filename as an alternative for grep and compiler locations.
  const hasDirectory = /[\\/]/u.test(name);
  if (!name.includes(" ")) {
    if (hasDirectory && before.charAt(start - 1) !== ":" && !position.startsWith("(")) return;
  } else {
    // A label, prefix or field before the name marks where it starts. At the start of a row
    // only a compiler message after the location tells a file name from prose.
    if (
      !start &&
      !hasDirectory &&
      !position.startsWith("(") &&
      !/^(?:: (?:error|warning)\b| - | [A-Z]+\d+| at | in )/iu.test(after) &&
      !/^: [A-Z]+\d+: /u.test(after)
    )
      return;
    if (after && !start && !ROOT.test(name) && !/^(?::| - | (?:[A-Z]+\d+|at |in ))/u.test(after))
      return;
    if (ROOT.test(name) && / (?:[A-Za-z]:)?[\\/]/u.test(name)) return;
  }
  return { 0: line.slice(start, end), index: start, name };
}

// A message can quote an earlier one before its own location, as Perl's
// `inner at a.pl line 3. at /My Scripts/b.pl line 4.` does. `diagnosticPath` reads the first
// ` line N`; each later one names the file after the ` at ` or ` in ` that follows the one before.
function* laterLineDiagnostics(line: string) {
  let from: number | undefined;
  for (const word of line.matchAll(LATER_LINE_LOCATION_PATTERN)) {
    if (from !== undefined) {
      const before = line.slice(from, word.index);
      const after = line.slice(word.index);
      const start = diagnosticStart(before, after);
      const prefix = before.slice(0, start);
      const name = before.slice(start);
      if (
        / (?:at|in) $/u.test(prefix) &&
        validDiagnosticPath(name) &&
        hasLineMarker(prefix, name, after)
      ) {
        yield { 0: name, index: from + start, name };
      }
    }
    from = word.index + word[0].length;
  }
}

function validDiagnosticPath(name: string) {
  return PATH_NAME.test(name) && name.trim() === name && !name.includes("\\ ");
}

// Bare paths start only at a segment boundary: hover detection runs this on
// every frame, so separator-free output must not be rescanned at every suffix.
// A leading Expo group like `(home,search)` needs a location after the path. Inside a path,
// the separator after the group distinguishes it from a compiler location like `(2,9)`.
const ROUTE_GROUP = String.raw`\([\p{L}\p{M}\p{N}.,_-]+\)(?=[\\/])`;
// Next.js `(..)` can prefix a segment. TanStack allows `{-$param}` and `{$}`, never `${dir}`.
const PATH_SEGMENTS = String.raw`(?:[\\/](?:\(\.{1,3}\))*(?:${BARE_CHAR}|\[{1,2}[\p{L}\p{M}\p{N}._-]+(?:=[\p{L}\p{N}_]+)?\]{1,2}|(?<!\$)\{-?\$[\p{L}\p{M}\p{N}_]*\}|${ROUTE_GROUP})+)+`;
const PATH_LOCATION = String.raw`(?:(?::\d+){1,2}|${COMPILER_POSITION})`;
// Unescaped shell operators end an unquoted shell path so pipelines keep each command's link.
const SHELL_LINK_CHAR =
  /(?:[^\s"'`<>“”‘’«»„‟‹›|;&]|(?<=(?<!\\)\\)[|;&]|(?<=[\p{L}\p{N}])’(?=[\p{L}\p{N}]))/u.source;
const ESCAPED_FIRST_SEGMENT_CHAR = String.raw`(?:${BARE_CHAR}|[#,%!^~])`;
// Shells escape spaces in unquoted POSIX paths. Keep the raw span for the terminal.
const ESCAPED_PATH = String.raw`(?<escaped>(?:~\/|\.{1,2}\/|\/|(?<!${ESCAPED_FIRST_SEGMENT_CHAR})${BARE_CHAR}${ESCAPED_FIRST_SEGMENT_CHAR}*\/)${SHELL_LINK_CHAR}+(?:(?<=\\) ${SHELL_LINK_CHAR}+)+|(?<!${ESCAPED_FIRST_SEGMENT_CHAR}|(?<!\\)\\ )${BARE_CHAR}${ESCAPED_FIRST_SEGMENT_CHAR}*(?:\\ ${ESCAPED_FIRST_SEGMENT_CHAR}*)+\/${SHELL_LINK_CHAR}*(?:(?<=\\) ${SHELL_LINK_CHAR}+)*)`;
const FILE_PATH_PATTERN = new RegExp(
  String.raw`${ESCAPED_PATH}|(?:~[\\/]|\.{1,2}[\\/]|\/|[A-Za-z]:[\\/]|\\\\)(?:(?!\(\d+, \d+\)${SEVERITY})${LINK_CHAR})+(?:\(\d+, \d+\)(?=${SEVERITY}))?|(?<![\p{L}\p{M}\p{N}._$+@-]|[\p{L}\p{N}]’|${JOINER})(?:${ROUTE_GROUP}${PATH_SEGMENTS}${PATH_LOCATION}|${BARE_CHAR}+(?:${PATH_SEGMENTS}|\.\p{L}[\p{L}\p{M}\p{N}_-]*(?=:\d+:\d|(?<reference>:\d+: )|:\(\d+,\d+\)-\(\d|${COMPILER_POSITION}|(?<=\.s[ac]ss) \d+:\d+ {2}))${PATH_LOCATION}?)`,
  "gu",
);
// Between its quotes a path may hold spaces: a root or `dir/` and the rest, or a spaced `name.ext`.
// Its first segment keeps ' or ’ between letters or digits, as a bare path does, and `,&!` as in
// `'Smith, John.pdf'` or `'Q&A notes/file.md'`. A name or first folder may end in the `(1)` or
// `[draft]` that makes ls quote it, as in `'Project (1)/Report.pdf'`.
const QUOTED_CHAR = String.raw`(?:[\p{L}\p{M}\p{N}._ ,&!-]|(?<=[\p{L}\p{N}])['’](?=[\p{L}\p{N}])|${JOINER})`;
const QUOTED_SUFFIX = /(?:\([\p{L}\p{M}\p{N} _-]*\)|\[[\p{L}\p{M}\p{N} _-]*\])/u.source;
// A first folder can hold the same symbols as a bare path without treating an email as a file.
const QUOTED_FOLDER = String.raw`(?:${QUOTED_CHAR}|[$+@])+${QUOTED_SUFFIX}?`;
const QUOTED_PATH_CONTENT_PATTERN = new RegExp(
  String.raw`^(?:(?:~[\\/]|\.{1,2}[\\/]|\/|[A-Za-z]:[\\/]|\\\\|${QUOTED_FOLDER}[\\/])[^\r\n]*|${QUOTED_CHAR}+(?:${QUOTED_SUFFIX}(?:\.[\p{L}\p{M}\p{N}_-]+)*)?\.[\p{L}\p{M}\p{N}_-]+(?::\d+){0,2})$`,
  "u",
);
// Keep inner paths in commands like `"cd app && ./run.sh"` and `"$ cat src/a.ts"`, but not
// a shorter prefix of `"C++/main.cpp copy.cpp"` where the first folder has no space.
const QUOTED_PROSE_PATTERN = /^(?:[^\\/]*[,&!]|(?=[^\\/]* )[^\\/]*[$+@])/u;
const POSITION_AFTER_QUOTE_PATTERN = /(?::\d+){0,2}/uy;
const LATIN_WORD_CHARACTER_PATTERN = /^[\p{Script=Latin}\p{N}]$/u;
// The prefix of a string literal, as in Python's `b'my dir/a.txt'`.
const STRING_PREFIX_PATTERN = /(?<![\p{L}\p{N}_])[bfru]{1,2}$/iu;
// The `:line` or `:line:col` that grep, ripgrep and Ruby backtraces follow with a colon and text.
const POSITION_BEFORE_TEXT_PATTERN = /^.+?(?::\d+){1,2}(?=:)/u;
const POSITIONS_ONLY_PATTERN = /^(?::\d+)+$/u;
const LINE_AND_COLUMN_END_PATTERN = /(?::\d+){2}$/u;
// The file name before the text that grep prints without `-n`, as in `./src/a.js:function f() {`.
const NAME_BEFORE_TEXT_PATTERN = /^(?:[A-Za-z]:)?[^:]+?\.[\p{L}\p{N}_-]+(?=:(?:[^\d\\/]|\/[/*]))/u;
// The `(line)` or `(line,col)` that MSBuild, MSVC and PHP stack frames put right after a file name,
// or the `(line:col)` of Odin.
const PARENTHESIZED_POSITION_PATTERN = /(?<![\\/])\((\d+)(?:[,:] ?(\d+))?\)$/u;
// The `-12-` that `grep -C` and `rg -C` put after the file name on a context line.
const CONTEXT_LINE_POSITION_PATTERN = /^(.*?\.[\p{L}\p{N}_]+)-(\d+)-/u;
// The `:(10,5)-(12,3)` span that GHC puts after a path for an error over several lines: kept on
// a path that holds parentheses, or read after a bare path that stops before them.
const SPAN_POSITION_PATTERN = /(?<![\\/]):\((\d+),(\d+)\)-\(\d+,\d+\)$/u;
const SPAN_AFTER_PATH_PATTERN = /^:\((\d+),\d+\)-\(\d+,\d+\)/u;
// The `:[line]` or `:[line,col]` that Maven's compiler plugin puts there instead.
const BRACKETED_POSITION_PATTERN = /(?<![\\/]):\[(\d+)(?:,(\d+))?\]$/u;
// The `[line]` that ksh puts right after a script's name, as in `./deploy.ksh[4]: foo: not found`.
const KSH_POSITION_PATTERN = /(?<=\.\p{L}[\p{L}\p{N}]*)\[(\d+)\]$/u;
// The `:line 29` that .NET stack frames put there; the candidate stops at the space, so the
// number is read from the text after it.
const LINE_WORD_PATTERN = /(?<![\\/]):line$/u;
const NUMBER_AFTER_LINE_WORD_PATTERN = /^ (\d+)\b/u;
// The `, line 12` that a Python traceback puts after the quoted file name, the ` line: 12`
// that Gradle puts after `Build file '...'`, the `: line 12` that Ansible puts after
// `appears to be in '...'` and the ` line 12` that Tcl puts after `(file "..."`.
const LINE_AFTER_QUOTE_PATTERN = /^(?:",? line |' line: |': line )(\d+)\b/u;
// The `: line 3` of bash, the ` on line 3` of PHP, the ` line 3` of Perl, the `, line 3` of
// Swift runtime errors and macOS `assert` and the ` (line 3)` of fish after a bare path.
const LINE_AFTER_PATH_PATTERN = /^(?:(?::| on|,)? | \((?=line \d+\)))line (\d+)\b(?![\\/])/u;
// The `: 3: ` of dash, read only when one of dash's own messages runs to the end of the line:
// `grep -H` prints the same `path: 3: text` for a file line that starts with ` 3:`. Free text ends
// in `\S` so it shares no space with the `\s*` after it; hover runs this on every frame, and a
// long line that fails at its end must not be retried at every split of its spaces.
const DASH_ERROR = String.raw`: (\d+): (?:(?:Syntax error: |arithmetic expression: |set: Illegal option -|exit: Illegal number: |cd: can't cd to ).*\S|Bad substitution|(?:\.: )?cannot (?:open|create) [^:]+: (?:No such file|Directory nonexistent|Permission denied)|shift: can't shift that many|local: not in a function|read: arg count|[^:]+: (?:not found|Permission denied|parameter not set(?: or null)?|is read only))\s*$`;
const DASH_LINE_AFTER_PATH_PATTERN = new RegExp(`^${DASH_ERROR}`, "u");
// The `: 3: ` of groovyc, read only when Groovy's own ` @ line 3, column 13.` repeats the line at the end.
const GROOVY_ERROR = String.raw`: (\d+): .* @ line \1, column \d+\.\s*$`;
const GROOVY_LINE_AFTER_PATH_PATTERN = new RegExp(`^${GROOVY_ERROR}`, "u");
// The `(line)` that pdb follows with the function name, as in `/a.py(3)f()` or `/a.py(3)f()->None`;
// the candidate stops at the `>`.
const POSITION_BEFORE_FUNCTION_PATTERN = /^.+[^\\/]\(\d+\)(?=[\p{L}\p{M}\p{N}_]+\(\)-?$)/u;
// The `(10:5)` that Babel ends `SyntaxError: /src/App.jsx: Unexpected token (10:5)` with; its
// column counts from 0, so only the line is read.
const BABEL_POSITION_AFTER_PATH_PATTERN = /^: .*\((\d+):\d+\)\s*$/u;
// `SyntaxError: `, or a `[plugin:<name>] ` tag whose name is `[\w:-]+`, ending where the candidate
// starts. Tested from the end rather than with one unanchored `$`, which makes the engine try every
// start position in the prefix: with a candidate every few characters that is quadratic.
const BABEL_PLUGIN_NAME_PATTERN = /^[\w:-]+$/u;
function isBabelPrefix(before: string): boolean {
  if (before.endsWith("SyntaxError: ")) return true;
  if (!before.endsWith("] ")) return false;
  const open = before.lastIndexOf("[plugin:", before.length - 2);
  if (open === -1) return false;
  const name = before.slice(open + "[plugin:".length, before.length - 2);
  return name.length > 0 && BABEL_PLUGIN_NAME_PATTERN.test(name);
}
const LINE_BEFORE_FILE_PATTERN =
  /(?:(?:--|near )line (\d+) of file |bad config line (\d+) in file )/u;
// The line that Graphviz puts after `Error: <path>`.
const GRAPHVIZ_LINE_AFTER_PATH_PATTERN = /^: syntax error in line (\d+)\b/u;
// The `(2:11)` that Prettier ends `[error] src/a.js: SyntaxError: Unexpected token (2:11)` with;
// its column counts from 1, so both are read.
const PRETTIER_POSITION_AFTER_PATH_PATTERN = /^: .*\((\d+:\d+)\)\s*$/u;
// The ` 5:0-30` that webpack and Rspack put after the module in `ERROR in ./src/a.js 5:0-30`; its
// columns count from 0, so only the line is read. Newer webpack writes `ERROR[<code>] in`.
const WEBPACK_POSITION_AFTER_PATH_PATTERN = /^ (\d+):\d+(?:-\d+(?::\d+)?)?\s*$/u;
// The ` (1:9)` that Rollup puts after the module in `src/main.js (1:9): "x" is not exported`; its
// column counts from 0, so only the line is read.
const ROLLUP_POSITION_AFTER_PATH_PATTERN = /^ \((\d+):\d+\)(?=: |\s*$)/u;
// The ` 1:19  ` that Sass stack frames put between a bare path and the member, as in
// `src/_mix.scss 1:19  m()`.
const POSITION_BEFORE_MEMBER_PATTERN = /^ (\d+:\d+)(?= {2})/u;

function adjacentPosition(before: string, after: string, continues: boolean) {
  const direct =
    LINE_AFTER_PATH_PATTERN.exec(after) ??
    SPAN_AFTER_PATH_PATTERN.exec(after) ??
    POSITION_BEFORE_MEMBER_PATTERN.exec(after);
  if (direct || continues) return direct?.[1];
  if (before.endsWith(" file ")) {
    const leading = LINE_BEFORE_FILE_PATTERN.exec(before);
    if (leading && leading.index + leading[0].length === before.length)
      return leading[1] ?? leading[2];
  }
  return (
    (isBabelPrefix(before) ? BABEL_POSITION_AFTER_PATH_PATTERN.exec(after) : null) ??
    (before === "[error] " ? PRETTIER_POSITION_AFTER_PATH_PATTERN.exec(after) : null) ??
    (before === "Error: " ? GRAPHVIZ_LINE_AFTER_PATH_PATTERN.exec(after) : null) ??
    (/^(?:ERROR|WARNING)(?:\[\w+\])? in $/u.test(before)
      ? WEBPACK_POSITION_AFTER_PATH_PATTERN.exec(after)
      : null) ??
    DASH_LINE_AFTER_PATH_PATTERN.exec(after) ??
    GROOVY_LINE_AFTER_PATH_PATTERN.exec(after) ??
    ROLLUP_POSITION_AFTER_PATH_PATTERN.exec(after)
  )?.[1];
}

// Prose runs an en or em dash into the next word, as in `/src/a.ts—the handler`; only the
// filesystem can tell that from a name such as `draft—final.md`.
const FILE_BEFORE_DASH_PATTERN = /^(.+?(?:\.[\p{L}\p{N}_-]+|:\d+(?::\d+)?))[\u2013\u2014][^\\/]*$/u;
// A trailing colon goes too: compilers end `file:line:col:` with one, and logs `GET <url>: 404`.
const TRAILING_PUNCTUATION_PATTERN = /(?<![.,;:!?…])[.,;:!?…]+$/;
// A question mark is legal in filenames; only exclude query-bearing request targets.
const REQUEST_ROUTE_PATTERN =
  /(?:^|[\s"'`])(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|CONNECT|TRACE|proxying)\s+["'`]?(?:\/|[A-Za-z0-9_-]+\/)[^\s?]*\?\S*/g;
// The tail of `redis://host/0` or `file:///a.mjs` is not a path. One-letter schemes stay drives,
// a diff's `+` or `-` may lead, and the lookbehind keeps runs from being rescanned at every suffix.
// A scheme never starts inside a path or file name, so `src/my_lib.rs:/// docs` from grep keeps its file.
const SCHEME_URL_PATTERN = new RegExp(
  String.raw`(?<![A-Za-z\d_+.\\/-])[+-]?[A-Za-z][A-Za-z\d+.-]+:\/\/${LINK_CHAR}+`,
  "gu",
);
// Nor is the tail of an SCP-style Git remote such as `git@github.com:acme/widgets.git`. Only a
// path wholly inside the tail is dropped, so `src/contact@support.vue:12:3` keeps its link.
const SCP_REMOTE_PATTERN = /(?<![\w.@-])[\w.-]+@[\w.-]+:[^\s"'`<>]+/gu;

const OPENER_BY_CLOSER = new Map([
  [")", "("],
  ["]", "["],
  ["}", "{"],
]);
const OPENERS = new Set(OPENER_BY_CLOSER.values());

function trimClosingDelimiters(rawValue: string, emphasis: string): string {
  // A URL or path that is ASCII up to a full-width mark ends there, as the chat renderer ends it.
  const stop = scriptPunctuationAfterAscii(rawValue);
  const value = stop > 0 ? rawValue.slice(0, stop) : rawValue;
  const unpunctuated = value.replace(TRAILING_PUNCTUATION_PATTERN, "");
  // Only the marks that close `**https://example.com**` go; `https://example.com/?q=*` keeps its own.
  const closesEmphasis = emphasis.length > 0 && unpunctuated.endsWith(emphasis);
  const output = closesEmphasis
    ? unpunctuated.slice(0, -emphasis.length).replace(TRAILING_PUNCTUATION_PATTERN, "")
    : unpunctuated;
  if (!OPENER_BY_CLOSER.has(output.charAt(output.length - 1))) return output;
  // A closer with no opener before it belongs to a wrapper, so `a)b(c)` keeps its balanced `(c)`.
  const depth = new Map<string, number>();
  const unmatched = new Set<number>();
  for (let index = 0; index < output.length; index += 1) {
    const char = output.charAt(index);
    const open = OPENER_BY_CLOSER.get(char);
    if (open === undefined) {
      if (OPENERS.has(char)) depth.set(char, (depth.get(char) ?? 0) + 1);
    } else if ((depth.get(open) ?? 0) > 0) depth.set(open, (depth.get(open) ?? 0) - 1);
    else unmatched.add(index);
  }
  let end = output.length;
  // Walk the suffix so mixed wrappers such as `[(url)]` peel from the outside in. Peeling a
  // closer can expose sentence punctuation, as in `(see (https://example.com/docs).)`.
  while (
    end > 0 &&
    (unmatched.has(end - 1) || TRAILING_PUNCTUATION_PATTERN.test(output.charAt(end - 1)))
  ) {
    end -= 1;
  }
  const peeled = output.slice(0, end);
  // It can also expose the closing marks, as in `(**https://example.com**)`, if none went yet.
  return !closesEmphasis && end < output.length && emphasis.length > 0 && peeled.endsWith(emphasis)
    ? trimClosingDelimiters(peeled.slice(0, -emphasis.length), "")
    : peeled;
}

// The marks that open `**see (https://example.com)**` and are still open at the URL. A run opens
// only after a space or opening bracket, as in Markdown, so `src/*.ts` and `2*3` do not; a run
// after text closes the open run of the same length. Code spans hold no emphasis.
function openingEmphasisBefore(line: string, start: number): string {
  const { backticks, runs } = emphasisRunsOf(line);
  // A backtick left open before the link and closed after it puts the link in a code span.
  const backticksBefore = countBelow(backticks, start, (index) => index);
  if (backticksBefore % 2 === 1 && backticksBefore < backticks.length) return "";
  const complete = countBelow(runs, start, (run) => run.end);
  const open = complete > 0 ? runs[complete - 1]!.open : undefined;
  // A run cut off by the link has nothing after it, so it can only close.
  const cut = runs[complete];
  if (cut === undefined || cut.index >= start || cut.opensAfterSpace) return open?.value ?? "";
  return open?.value === "*".repeat(start - cut.index)
    ? (open.parent?.value ?? "")
    : (open?.value ?? "");
}

type OpenEmphasis = { value: string; parent: OpenEmphasis | undefined };
type EmphasisRun = {
  index: number;
  end: number;
  opensAfterSpace: boolean;
  open: OpenEmphasis | undefined;
};

// Links on one line all ask about the same runs, so the line is scanned once rather than once per
// link: a line of glob paths would otherwise cost the square of its length. Code-span pairs end
// where they do in the whole line, so each prefix sees the same runs plus at most one cut run.
let emphasisRunsCache: { line: string; backticks: number[]; runs: EmphasisRun[] } | undefined;

function emphasisRunsOf(line: string) {
  if (emphasisRunsCache?.line === line) return emphasisRunsCache;
  const text = line.replace(/`[^`]*`/gu, (span) => " ".repeat(span.length));
  const backticks = Array.from(line.matchAll(/`/gu), (match) => match.index);
  const runs: EmphasisRun[] = [];
  let open: OpenEmphasis | undefined;
  for (const run of text.matchAll(/\*+/gu)) {
    const end = run.index + run[0].length;
    const opensAfterSpace = /^[\s([{]?$/u.test(text.charAt(run.index - 1));
    if (opensAfterSpace) {
      const after = text.charAt(end);
      if (after !== "" && !/\s/u.test(after)) open = { value: run[0], parent: open };
    } else if (open?.value === run[0]) open = open.parent;
    runs.push({ index: run.index, end, opensAfterSpace, open });
  }
  emphasisRunsCache = { line, backticks, runs };
  return emphasisRunsCache;
}

function countBelow<T>(items: T[], limit: number, offset: (item: T) => number): number {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (offset(items[middle]!) < limit) low = middle + 1;
    else high = middle;
  }
  return low;
}

function toPosition(_: string, row: string, column?: string): string {
  return column === undefined ? `:${row}` : `:${row}:${column}`;
}

type Span = { readonly start: number; readonly end: number };

function overlaps(a: Span, b: Span): boolean {
  return a.start < b.end && b.start < a.end;
}

function firstEndingAfter(spans: ReadonlyArray<Span>, start: number): number {
  let low = 0;
  let high = spans.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (spans[middle]!.end > start) high = middle;
    else low = middle + 1;
  }
  return low;
}

function mergeSpans(spans: ReadonlyArray<Span>): Span[] {
  if (spans.length <= 1) return [...spans];
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Array<{ start: number; end: number }> = [];
  for (const span of sorted) {
    const last = merged.at(-1);
    if (last && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else merged.push({ start: span.start, end: span.end });
  }
  return merged;
}

function findOverlappingSpan<T extends Span>(spans: ReadonlyArray<T>, target: Span): T | undefined {
  const span = spans[firstEndingAfter(spans, target.start)];
  return span !== undefined && span.start < target.end ? span : undefined;
}

function isBlank(character: string): boolean {
  return character.trim() === "";
}

type LinkCandidate = Pick<RegExpExecArray, 0 | "index" | "groups">;

// Pairs quotes the way a reader does, so the quote that closes `"done"` cannot open a path. A
// quote with a space only after it closes, one with a space only before it opens, and an
// apostrophe inside a word opens nothing. `\"` pairs with `\"`, as inside a JSON string, and
// also closes a plain quote: the last separator of `"C:\My Folder\"`.
function* quotedPathCandidates(line: string): Generator<LinkCandidate> {
  const openers = new Map<string, { index: number; escaped: boolean }>();
  for (const { 0: quote, index } of line.matchAll(/["'`]/gu)) {
    let runStart = index;
    while (line.charAt(runStart - 1) === "\\") runStart -= 1;
    const escaped = (index - runStart) % 2 === 1;
    const before = line.charAt((escaped ? runStart : index) - 1);
    const after = line.charAt(index + 1);
    const opener = openers.get(quote);
    openers.delete(quote);

    if (opener && (escaped || !opener.escaped) && (!isBlank(before) || isBlank(after))) {
      const path = line.slice(opener.index + 1, escaped && opener.escaped ? index - 1 : index);
      if (!QUOTED_PATH_CONTENT_PATTERN.test(path)) continue;
      POSITION_AFTER_QUOTE_PATTERN.lastIndex = index + 1;
      const position = opener.escaped ? "" : (POSITION_AFTER_QUOTE_PATTERN.exec(line)?.[0] ?? "");
      yield { 0: quote + path + quote + position, index: opener.index, groups: { path, position } };
      continue;
    }

    const isApostrophe =
      quote === "'" &&
      LATIN_WORD_CHARACTER_PATTERN.test(before) &&
      LATIN_WORD_CHARACTER_PATTERN.test(after) &&
      !STRING_PREFIX_PATTERN.test(line.slice(Math.max(0, runStart - 3), runStart));
    if (!isApostrophe && (!isBlank(after) || isBlank(before)))
      openers.set(quote, { index, escaped });
  }

  // A bracketed word may be part of a quoted path, which takes priority.
  if (line.includes("[")) {
    for (const match of line.matchAll(/(?<!\S)\[(?<path>[^ [\]\r\n][^[\]\r\n]*)\](?!\S)/gu)) {
      const path = match.groups?.path;
      if (path && FILE_NAME.test(path) && QUOTED_PATH_CONTENT_PATTERN.test(path)) yield match;
    }
  }
}

// Blanks a Markdown label's `](` and matching `)` so links stay separate. Same length, so
// match offsets still index `line`; a `[` inside a URL (`?q[0]=1`) does not open a label.
function separateMarkdownLinkDestinations(line: string): string {
  if (!line.includes("](")) return line;
  const labelOpeners: boolean[] = [];
  let inUrl = false;
  let depth = 0;
  let inAngle = false;
  const tokens = /\\[\\[\]<>]|\[|\](?:\([^\S\n]*<?)?|[()]|(?:https?|file):\/\/|[\s"'`<>]+/giu;
  return line.replace(tokens, (token) => {
    if (inAngle) {
      if (!token.startsWith("\\") && token.includes(">")) inAngle = false;
      return token;
    }
    if (token === "[") {
      labelOpeners.push(!inUrl);
    } else if (token.startsWith("]")) {
      const opensDestination = token.startsWith("](");
      if (labelOpeners.pop() && opensDestination) {
        inUrl = false;
        depth = 1;
        inAngle = token.endsWith("<");
        return `  ${token.slice(2)}`;
      }
      if (opensDestination && depth > 0) depth += 1;
    } else if (token === "(" || token === ")") {
      if (depth > 0) {
        depth += token === "(" ? 1 : -1;
        if (depth === 0) {
          inUrl = false;
          return " ";
        }
      }
    } else if (!token.startsWith("\\")) {
      inUrl = token.includes("://");
    }
    return token;
  });
}

// The name ends in the last segment before any `//` or `/*` comment in the source, and a colon
// means grep's `name:text` instead. Each step scans `text` once: hover runs this every frame.
function toContextLineLocation(text: string): string {
  const drive = /^[A-Za-z]:/u.test(text) ? 2 : 0;
  if (text.includes(":", drive)) return text;
  const comment = text.search(/\/[/*]/u);
  let end = comment === -1 ? text.length : comment;
  while (end > 0 && (text[end - 1] === "/" || text[end - 1] === "\\")) end -= 1;
  const head = text.slice(0, end);
  const segment = Math.max(head.lastIndexOf("/"), head.lastIndexOf("\\")) + 1;
  const match = CONTEXT_LINE_POSITION_PATTERN.exec(head.slice(segment));
  return match ? `${head.slice(0, segment)}${match[1]}:${match[2]}` : text;
}

function collectMatches(
  line: string,
  kind: TerminalLinkKind,
  candidates: Iterable<LinkCandidate>,
  existing: TerminalLinkMatch[],
  continues = false,
  rowStart = 0,
): TerminalLinkMatch[] {
  const matches: TerminalLinkMatch[] = [];
  // `existing` may overlap itself, so it is merged. Accepted matches never overlap, so sorted by
  // `start` they are sorted by `end` and a binary search finds the only possible collision.
  // Candidates keep their own order, so the first one offered still wins.
  const sortedExisting = mergeSpans(existing);
  const sortedNew: TerminalLinkMatch[] = [];

  for (const rawMatch of candidates) {
    const quotedPath = rawMatch.groups?.path;
    const raw =
      quotedPath === undefined ? rawMatch[0] : quotedPath + (rawMatch.groups?.position ?? "");
    const start = rawMatch.index + (quotedPath === undefined ? 0 : 1);
    if (start < 0 || raw.length === 0) continue;

    let emphasisStart = start;
    while (line.charAt(emphasisStart - 1) === "*") emphasisStart -= 1;
    const emphasis = line.slice(emphasisStart, start);
    const trimmed =
      quotedPath === undefined
        ? trimClosingDelimiters(
            raw,
            emphasis || (raw.includes("*") ? openingEmphasisBefore(line, start) : ""),
          )
        : raw;
    if (trimmed.length === 0) continue;
    if (kind === "path" && isTerminalUrl(trimmed)) continue;

    const cut =
      kind === "path" && quotedPath === undefined
        ? POSITION_BEFORE_TEXT_PATTERN.exec(trimmed)?.[0]
        : undefined;
    // What follows `main.c:10` in `main.c:10:5` is its column; after `:line:col`, digits are text.
    const fallback =
      (kind === "path" && quotedPath === undefined
        ? FILE_BEFORE_DASH_PATTERN.exec(trimmed)?.[1]
        : undefined) ??
      (cut !== undefined &&
      (!POSITIONS_ONLY_PATTERN.test(trimmed.slice(cut.length)) ||
        LINE_AND_COLUMN_END_PATTERN.test(cut))
        ? cut
        : undefined);
    const text =
      kind === "path" && /^:\s+(?:error|warning) TS\d+:/u.test(line.slice(start + trimmed.length))
        ? trimmed.replace(/\((\d+),(\d+)\)$/, ":$1:$2")
        : trimmed;
    const located =
      kind === "path" && quotedPath === undefined
        ? toContextLineLocation(
            text
              .replace(SPAN_POSITION_PATTERN, ":$1:$2")
              .replace(PARENTHESIZED_POSITION_PATTERN, toPosition)
              .replace(BRACKETED_POSITION_PATTERN, toPosition)
              .replace(KSH_POSITION_PATTERN, ":$1"),
          ).replace(LINE_WORD_PATTERN, (word) => {
            const row = NUMBER_AFTER_LINE_WORD_PATTERN.exec(line.slice(start + trimmed.length));
            return row ? `:${row[1]}` : word;
          })
        : text;
    const frame =
      kind === "path" && quotedPath === undefined
        ? POSITION_BEFORE_FUNCTION_PATTERN.exec(text)?.[0]
        : undefined;
    const name =
      kind === "path" && quotedPath === undefined
        ? NAME_BEFORE_TEXT_PATTERN.exec(text)?.[0]
        : undefined;
    const afterPath = line.slice(start + trimmed.length);
    const before = line.slice(rowStart, start);
    const position =
      kind === "path" && !/:\d+(?:-\d+)?$/u.test(trimmed)
        ? quotedPath !== undefined
          ? LINE_AFTER_QUOTE_PATTERN.exec(afterPath)?.[1]
          : adjacentPosition(before, afterPath, continues)
        : undefined;
    const candidate: TerminalLinkMatch = {
      kind,
      text: position === undefined ? text : `${text}:${position}`,
      start,
      // A position outside quotes spans the closing quote in the terminal buffer.
      end: start + trimmed.length + (rawMatch.groups?.position ? 1 : 0),
      ...(fallback !== undefined
        ? { fallback: { text: fallback, end: start + fallback.length } }
        : located !== text
          ? { fallback: { text: located, end: start + trimmed.length } }
          : frame !== undefined
            ? {
                fallback: {
                  text: frame.replace(PARENTHESIZED_POSITION_PATTERN, toPosition),
                  end: start + frame.length,
                },
              }
            : name !== undefined
              ? { fallback: { text: name, end: start + name.length } }
              : {}),
    };

    if (rawMatch.groups?.escaped) {
      candidate.text = unescapeShellPath(candidate.text);
      if (candidate.fallback) candidate.fallback.text = unescapeShellPath(candidate.fallback.text);
    }

    if (findOverlappingSpan(sortedExisting, candidate) !== undefined) continue;
    const last = sortedNew.at(-1);
    if (last === undefined || candidate.start >= last.end) {
      matches.push(candidate);
      sortedNew.push(candidate);
      continue;
    }
    const from = firstEndingAfter(sortedNew, candidate.start);
    if (from < sortedNew.length && sortedNew[from]!.start < candidate.end) continue;

    matches.push(candidate);
    sortedNew.splice(from, 0, candidate);
  }

  return matches;
}

// Ends a path at the `](` that closes a Markdown label opened before it, which `separated` (the
// same span of the line with label ends blanked) marks. Brackets opened within the path, as in
// `foo[bar](baz).ts`, and a `]` no label opened are part of its name.
function endAtMarkdownLabel(path: string, separated: string): string {
  let depth = 0;
  for (const { 0: bracket, index } of path.matchAll(/[[\]]/gu)) {
    depth += bracket === "[" ? 1 : -1;
    if (depth < 0 && separated.startsWith("  ", index)) return path.slice(0, index);
  }
  return path;
}

// The rest of a path under the terminal's folder runs to the next space, but Nim's
// `(12, 5) Error:` keeps its space, as the absolute path pattern reads it.
const FOLDER_TAIL_PATTERN = new RegExp(
  String.raw`^(?:[\\/](?:(?<=\(\d+), (?=\d+\)${SEVERITY})|[^\s"'\x60<>])*)?`,
  "u",
);

// A folder whose name has a space would end at it, so an unquoted path under the terminal's own
// folder is read from that folder on. Each match starts where a bare path could and runs to the
// next space, as other paths do.
function* spacedFolderCandidates(line: string, separatedLine: string, folder: string) {
  // Windows tools may print the folder with either separator, as in `C:/My App` for `C:\My App`.
  const separatorsAsEither = folder
    .replace(/[\\/]+$/u, "")
    .split(/[\\/]/u)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
    .join("[\\\\/]");
  for (const { 0: root, index } of line.matchAll(new RegExp(separatorsAsEither, "gu"))) {
    if (/[^\s"'`<>(=:[{*]/u.test(line.charAt(index - 1))) continue;
    const start = index + root.length;
    const tail = FOLDER_TAIL_PATTERN.exec(line.slice(start))?.[0] ?? "";
    const unlabelled = endAtMarkdownLabel(tail, separatedLine.slice(start, start + tail.length));
    // A path that is ASCII up to a full-width mark ends there, as other paths do; the folder's
    // space is ASCII too, and a mark in the folder's own name stays.
    const stop = scriptPunctuationAfterAscii((root + unlabelled).replaceAll(" ", "_"));
    const rest = stop > root.length ? unlabelled.slice(0, stop - root.length) : unlabelled;
    const after = line.slice(start + rest.length);
    // `/my app2` and `/my app.bak` are other folders; `/my app.` ends a sentence.
    if (rest === "" && !/^(?:$|[\s"'`<>)\]}*]|[:,.;](?:$|\s))/u.test(after)) continue;
    yield { 0: root + rest, index };
  }
}

function matchFrom(
  match: TerminalLinkMatch,
  offset: number,
  inner: TerminalLinkMatch[] = [],
): TerminalLinkMatch {
  return {
    kind: match.kind,
    start: match.start + offset,
    end: match.end,
    text: match.text.slice(offset),
    ...(match.fallback
      ? { fallback: { ...match.fallback, text: match.fallback.text.slice(offset) } }
      : {}),
    ...(inner.length > 0 ? { inner } : {}),
  };
}

// In "build my dir/a.ts:3", the first word might be a build label. Try the
// spaced folder before falling back to "dir/a.ts:3". Bound the extra metadata
// lookups even if a process prints a whole sentence before the path.
function addSpacedAlternatives(match: TerminalLinkMatch, name: string) {
  if ((match.inner?.length ?? 1) !== 1 || ROOT.test(match.text)) return;
  // A name no ordinary matcher links, as `file.lua:3`, still stands in for `my file.lua:3`.
  let tail = match.inner?.[0] ?? matchFrom(match, name.lastIndexOf(" ") + 1);
  if (tail.end !== match.end || ROOT.test(tail.text)) return;
  for (let count = 0; count < 2; count++) {
    const end = tail.start - match.start - 1;
    if (match.text.charAt(end) !== " ") break;
    const offset = match.text.lastIndexOf(" ", end - 1) + 1;
    if (!offset || !/^[\p{L}\p{N}._][^\s]*$/u.test(match.text.slice(offset, end))) break;
    tail = matchFrom(match, offset, [tail]);
  }
  match.inner = [tail];
}

// Leading parentheses hold either a note or part of a folder's name, so the path after them is
// one more alternative. Only the first group is read, so a row of them adds a single lookup.
function addPathAfterNote(match: TerminalLinkMatch, name: string) {
  const note = /^\([^()]*\) (?=\S)/u.exec(name)?.[0].length;
  if (!note || !name.includes(" ", note)) return;
  const start = match.start + note;
  // Alternatives nest from longest to shortest; one may start inside the parentheses.
  let parent = match;
  let next = parent.inner?.[0];
  while (next && next.start < start && next.end === match.end) {
    parent = next;
    next = parent.inner?.[0];
  }
  if (next?.start === start && next.end === match.end) return;
  const inner = parent.inner ?? [];
  parent.inner = [
    ...inner.filter((path) => path.start < start),
    matchFrom(
      match,
      note,
      inner.filter((path) => path.start >= start),
    ),
  ];
}

// `continues` says the line goes on past the text given, as a wrapped row cut off by the viewport
// does, so nothing may be read from where the text ends.
export function extractTerminalLinks(
  line: string,
  folder?: string,
  continues = false,
): TerminalLinkMatch[] {
  // No supported path, URL or diagnostic has only plain text and spaces.
  if (!/[.:/\\(]/u.test(line) && !(folder && /\s/u.test(folder))) return [];
  const script = continues ? null : POWERSHELL_LOCATION_PATTERN.exec(line);
  if (script?.[1]) {
    return [
      { kind: "path", text: `${script[1]}:${script[2]}`, start: 3, end: 3 + script[1].length },
    ];
  }
  const frame = continues ? undefined : NODE_FRAME_PATTERN.exec(line)?.indices;
  const location = frame?.[1] ?? frame?.[2];
  if (!location || line.startsWith("file:", location[0])) {
    return extractUnframedLinks(line, folder, continues, location);
  }
  const [start, end] = location;
  const whole: TerminalLinkMatch = { kind: "path", text: line.slice(start, end), start, end };
  if (whole.text.replace(/^[A-Za-z]:/u, "").split(":").length === 3) return [whole];
  // A colon in a frame's path may instead end one location and start another, as in
  // `at /a.js:1:2 /b.js:3:4`, so the line's own links stand in when the frame is not a file.
  const unframed = extractUnframedLinks(line, folder, continues);
  const inner = unframed.filter((match) => match.kind === "path" && overlaps(match, whole));
  return [
    { ...whole, ...(inner.length > 0 ? { inner } : {}) },
    ...unframed.filter((match) => !overlaps(match, whole)),
  ].toSorted((a, b) => a.start - b.start);
}

function extractUnframedLinks(
  line: string,
  folder: string | undefined,
  continues: boolean,
  location?: [number, number],
): TerminalLinkMatch[] {
  const promptPath = POWERSHELL_PROMPT_PATH_PATTERN.exec(line)?.[1];
  const promptMatches: TerminalLinkMatch[] = promptPath
    ? [{ kind: "path", text: promptPath, start: 3, end: 3 + promptPath.length }]
    : [];
  const separatedLine = separateMarkdownLinkDestinations(line);
  // Each pattern below runs only when the text holds a literal it cannot match without.
  const hasScheme = separatedLine.includes("://");
  const schemes = location
    ? [{ 0: line.slice(...location), index: location[0] }]
    : hasScheme
      ? [...separatedLine.matchAll(SCHEME_URL_PATTERN)]
      : [];
  const nonPathRanges = Array.from(
    [...(line.includes("?") ? line.matchAll(REQUEST_ROUTE_PATTERN) : []), ...schemes],
    (match) => ({ start: match.index, end: match.index + match[0].length }),
  );
  const remoteTails = line.includes("@")
    ? Array.from(line.matchAll(SCP_REMOTE_PATTERN), (match) => ({
        start: match.index + match[0].indexOf(":") + 1,
        end: match.index + match[0].length,
      }))
    : [];
  const fileMatches = schemes.flatMap(({ 0: scheme, index }): TerminalLinkMatch[] => {
    const raw = scheme.replace(/^[+-]/u, "");
    const start = index + scheme.length - raw.length;
    if (!/^file:\/\/(?:localhost)?\/(?![\\/])/iu.test(raw)) return [];
    const emphasis = raw.includes("*")
      ? (/(?<!\*)\*+$/u.exec(line.slice(0, start))?.[0] ?? openingEmphasisBefore(line, start))
      : "";
    const text = trimClosingDelimiters(raw, emphasis);
    const uri = new URL(text);
    const position = /:(\d+)(?::(\d+))?$/u.exec(uri.pathname + uri.search + uri.hash);
    // Only a Node stack frame reads a line and column after its query or fragment; an ordinary
    // file URL keeps its own query and fragment, including a literal trailing `:number`.
    const filePosition =
      position && (location !== undefined || position.index < uri.pathname.length)
        ? position
        : null;
    const filename = uri.pathname
      .slice(0, filePosition?.index)
      .replace(/^\/([a-z])%3a\//iu, "/$1:/");
    if (filename === "/" || /%00|^\/(?:\/|%2f|%5c)/iu.test(filename)) return [];
    const trailing = filePosition
      ? `#L${filePosition[1]}${filePosition[2] ? `C${filePosition[2]}` : ""}`
      : `${uri.search}${uri.hash}`;
    return [
      { kind: "path", text: `file://${filename}${trailing}`, start, end: start + text.length },
    ];
  });
  const urlMatches = collectMatches(
    line,
    "url",
    hasScheme ? separatedLine.matchAll(URL_PATTERN) : [],
    promptMatches,
  );
  const mergedNonPathRanges = mergeSpans(nonPathRanges);
  const isPath = (match: TerminalLinkMatch) => {
    if (findOverlappingSpan(mergedNonPathRanges, match) !== undefined) return false;
    const tail = remoteTails[firstEndingAfter(remoteTails, match.start)];
    return tail === undefined || match.start < tail.start || match.end > tail.end;
  };
  const quoted = [...quotedPathCandidates(line)];
  const folderPaths =
    folder !== undefined && /\s/u.test(folder)
      ? [...spacedFolderCandidates(line, separatedLine, folder)]
      : [];
  // Bound speculative parsing on wrapped output. Ordinary paths and URLs have no such limit.
  const scanDiagnostics = line.length <= 4096;
  const diagnosticOffset = scanDiagnostics ? (PIPE_PREFIX.exec(line)?.[0].length ?? 0) : 0;
  const diagnosticRow = line.slice(diagnosticOffset);
  const firstLocation = scanDiagnostics ? LOCATION.exec(diagnosticRow) : null;
  const firstMatch = scanDiagnostics
    ? diagnosticPath(diagnosticRow, continues, firstLocation)
    : undefined;
  const first = firstMatch && { ...firstMatch, index: diagnosticOffset + firstMatch.index };
  const diagnostics = first ? [first] : [];
  if (scanDiagnostics && !continues && line.includes(" line ")) {
    for (const later of laterLineDiagnostics(line)) {
      if (!first || later.index >= first.index + first[0].length) diagnostics.push(later);
    }
  }
  const spaced = diagnostics.filter(
    (diagnostic) =>
      diagnostic.name.includes(" ") &&
      !folderPaths.some(
        (path) =>
          path.index <= diagnostic.index &&
          path.index + path[0].length >= diagnostic.index + diagnostic[0].length,
      ),
  );
  const mayIncludeProse = (match: TerminalLinkMatch) =>
    spaced.some((diagnostic) => diagnostic.index === match.start) ||
    (line.charAt(match.start - 1) === "[" && match.text.includes(" ")) ||
    QUOTED_PROSE_PATTERN.test(match.text);
  const delimitedMatches = collectMatches(
    line,
    "path",
    [...quoted, ...spaced],
    [...promptMatches, ...urlMatches],
    false,
    diagnosticOffset,
  ).filter((match) => !mayIncludeProse(match) || isPath(match));
  const candidates: LinkCandidate[] = [...folderPaths];
  candidates.push(...diagnostics.filter((diagnostic) => !spaced.includes(diagnostic)));
  for (const match of separatedLine.matchAll(FILE_PATH_PATTERN)) {
    // The first location needs diagnostic context. Later references can be just `name.ext:line: `.
    if (
      match.groups?.reference &&
      (!firstLocation || match.index <= diagnosticOffset + firstLocation.index)
    )
      continue;
    candidates.push(match);
  }
  const bareMatches = collectMatches(
    line,
    "path",
    candidates,
    [...promptMatches, ...urlMatches],
    continues,
    diagnosticOffset,
  );
  const indexedDelimited = delimitedMatches
    .map((match, order) => ({ match, order, start: match.start, end: match.end }))
    .sort((a, b) => a.start - b.start);
  const unquotedMatches: TerminalLinkMatch[] = [];
  for (const match of bareMatches) {
    let delimited: (typeof indexedDelimited)[number] | undefined;
    for (
      let i = firstEndingAfter(indexedDelimited, match.start);
      i < indexedDelimited.length;
      i += 1
    ) {
      const entry = indexedDelimited[i]!;
      if (entry.start >= match.end) break;
      if (delimited === undefined || entry.order < delimited.order) delimited = entry;
    }
    if (!delimited) unquotedMatches.push(match);
    else if (mayIncludeProse(delimited.match) && isPath(match))
      (delimited.match.inner ??= []).push(match);
  }
  for (const diagnostic of spaced) {
    const match = delimitedMatches.find((candidate) => candidate.start === diagnostic.index);
    if (!match) continue;
    addSpacedAlternatives(match, diagnostic.name);
    addPathAfterNote(match, diagnostic.name);
  }
  return [...promptMatches, ...urlMatches, ...delimitedMatches, ...unquotedMatches]
    .filter(
      (match) =>
        (match.kind === "url" && findOverlappingSpan(fileMatches, match) === undefined) ||
        isPath(match),
    )
    .concat(fileMatches)
    .toSorted((a, b) => a.start - b.start);
}

export function isTerminalUrl(value: string): boolean {
  return /^https?:\/\//iu.test(value);
}

/**
 * Explicit OSC 8 targets may be `file://` URIs; everything else is a path relative to `cwd`.
 * `hostname` is the terminal's environment's, which producers such as GNU `ls` put in the URI, and
 * `homeDirectory` its home, which `~/` paths name.
 * A URI's path is the exact filename, so only its `#L12C3` hash is a position.
 */
export function resolveTerminalLinkTarget(
  text: string,
  cwd: string,
  hostname?: string,
  homeDirectory?: string,
): string {
  const fileUrl = /^file:\/\//iu.test(text) ? parseFileUrlHref(text, hostname) : null;
  if (!fileUrl) return resolvePathLinkTarget(text, cwd, homeDirectory);
  // Keep URI identity until consumers decode the filename, separately from its position.
  const uri = new URL(text);
  if (!fileUrl.path.startsWith("\\")) uri.hostname = "";
  return uri.href;
}

export function collectWrappedTerminalLinkLine(
  bufferLineNumber: number,
  getLine: (bufferLineIndex: number) => TerminalBufferLineLike | null | undefined,
): WrappedTerminalLinkLine | null {
  const anchorLine = getLine(bufferLineNumber - 1);
  if (!anchorLine) return null;

  let startBufferLineNumber = bufferLineNumber;
  let startLine = anchorLine;

  while (startBufferLineNumber > 1 && startLine.isWrapped) {
    const previousLine = getLine(startBufferLineNumber - 2);
    if (!previousLine) return null;
    startBufferLineNumber -= 1;
    startLine = previousLine;
  }

  const segments: WrappedTerminalLinkLineSegment[] = [];
  let nextStartIndex = 0;
  let currentBufferLineNumber = startBufferLineNumber;

  while (true) {
    const currentLine = getLine(currentBufferLineNumber - 1);
    if (!currentLine) break;

    const nextLine = getLine(currentBufferLineNumber);
    const hasWrappedContinuation = nextLine?.isWrapped === true;
    const text = currentLine.translateToString(!hasWrappedContinuation);

    segments.push({
      bufferLineNumber: currentBufferLineNumber,
      text,
      startIndex: nextStartIndex,
      endIndex: nextStartIndex + text.length,
    });
    nextStartIndex += text.length;

    if (!hasWrappedContinuation) break;
    currentBufferLineNumber += 1;
  }

  return {
    text: segments.map((segment) => segment.text).join(""),
    segments,
  };
}

export function isTerminalLinkActivation(
  event: Pick<MouseEvent, "metaKey" | "ctrlKey">,
  platform = typeof navigator === "undefined" ? "" : navigator.platform,
): boolean {
  if (platform.length === 0) return false;
  return isMacPlatform(platform)
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
}
