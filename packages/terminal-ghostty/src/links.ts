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
// Go prints each stack frame as a tab, an absolute path with its line and maybe a `+0x1d` offset.
const GO_FRAME_PATTERN = /^\s+((?:\/(?!\/)|[A-Za-z]:\/)[^:]+\.go:\d+)(?: \+0x[0-9a-f]+)?$/du;
// The zero width (non-)joiner a word may hold between letters, as Persian `گزارش‌ها` does.
const JOINER = /(?<=[\p{L}\p{M}])[\u200C\u200D](?=[\p{L}\p{M}])/u.source;
// A bare path keeps ’ between letters or digits, as in `docs/team’s-notes.md`.
const BARE_CHAR = String.raw`(?:[\p{L}\p{M}\p{N}._$+@-]|(?<=[\p{L}\p{N}])’(?=[\p{L}\p{N}])|${JOINER})`;
// GNU Make starts a fatal diagnostic with the file and line, e.g. `Makefile:2: *** missing separator`,
// as it does a duplicate recipe warning, e.g. `Makefile:5: warning: overriding recipe for target 'all'`.
// A failed recipe names it in brackets, e.g. `make: *** [Makefile:2: all] Error 1`; a sub-make's
// `make[1]:` names a makefile in the folder it entered, so it stays unlinked.
const MAKE_FILE = String.raw`(?:GNUmakefile|[Mm]akefile|${BARE_CHAR}+\.mk):\d+`;
const MAKE_LOCATION = String.raw`(?:^${MAKE_FILE}(?=: (?:\*{3} |warning: (?:overriding|ignoring old) recipe for target '.+'\s*$))|(?<=^g?make: (?:\*{3} )?\[)${MAKE_FILE}(?=: ))`;
// Perl's `die` and `warn` name a script or module without a slash, e.g. `Died at app.pl line 3.`, and a
// Carp frame ends at the line, e.g. `main::f() called at app.pl line 3`.
const PERL_LOCATION = String.raw`(?<=\bat )${BARE_CHAR}+\.(?:p[lm]|t)(?= line \d+(?:[.,]|$))`;
// A script run by its absolute path is named as such, spaces included, up to its line. It stops
// before another ` at `, which may instead start the script after a path in the message.
const PERL_SPACED_LOCATION_PATTERN = new RegExp(
  String.raw`(?<=\bat )(?:\/|[A-Za-z]:[\\/])(?:${BARE_CHAR}|[\\/]| (?!at ))+\.(?:p[lm]|t)(?= line \d+(?:[.,]|$))`,
  "u",
);
// GNU sed names a `-f` script as given, e.g. `sed: file fix.sed line 2: unknown option to s`.
// The path runs to the line, spaces included.
const SED_LOCATION = String.raw`(?<=^sed: file )(?:${BARE_CHAR}|[ /])+\.\p{L}[\p{L}\p{M}\p{N}_-]*(?= line \d+:)`;
// gawk and mawk name a `-f` program as given, e.g. `gawk: prog.awk:3:` and `awk: prog.awk: line 3:`.
// The path runs to the line, spaces included.
const AWK_LOCATION = String.raw`(?<=^[gm]?awk: )(?:${BARE_CHAR}|[ /])+\.\p{L}[\p{L}\p{M}\p{N}_-]*(?::\d+(?=: )|(?=: line \d+:))`;
// Prettier names a file as given, e.g. `[error] bad.js: SyntaxError: Unexpected token (2:11)`.
const PRETTIER_FILE = String.raw`(?<=^\[error\] )${BARE_CHAR}+\.\p{L}[\p{L}\p{M}\p{N}_-]*(?=: SyntaxError: )`;
// The path runs to the colon, spaces included.
const PRETTIER_SPACED_FILE_PATTERN = new RegExp(
  String.raw`(?<=^\[error\] )(?! )(?:${BARE_CHAR}|[ /])+\.\p{L}[\p{L}\p{M}\p{N}_-]*(?=: SyntaxError: )`,
  "u",
);
// glibc names a failed `assert`'s source as compiled, after the program, e.g. `app: main.c:12: main: Assertion `x' failed.`.
// The path runs to the line, spaces included.
const GLIBC_ASSERT_LOCATION = String.raw`(?<=^[^\s:]+: )(?:${BARE_CHAR}|[ /])+\.\p{L}[\p{L}\p{M}\p{N}_-]*:\d+(?=: (?:[^\x60]+: )?Assertion \x60.+' failed\.$)`;
// gcc and clang name each including file as compiled, e.g. `In file included from main.c:1:` and
// gcc's `                 from main.c:1:` under it. The rest of the line is the path, spaces included.
const INCLUDE_LOCATION_PATTERN = new RegExp(
  String.raw`(?<=^(?:In file included | {17})from )(?:[A-Za-z]:)?(?:${BARE_CHAR}|[ \\/])+\.\p{L}[\p{L}\p{M}\p{N}_-]*:\d+(?=[:,]$)`,
  "u",
);
// gdb names a frame's source as compiled after its arguments, e.g. `#0  f (p=0x0) at m.c:3`.
// The path runs to the line, spaces included.
const GDB_FRAME_LOCATION_PATTERN = new RegExp(
  String.raw`(?<=\) at )(?:${BARE_CHAR}|[ /])+\.\p{L}[\p{L}\p{M}\p{N}_-]*:\d+$`,
  "u",
);
// D's runtime names the source of an uncaught exception after its class, as compiled, e.g.
// `core.exception.ArrayIndexError@m.d(3): index [3] is out of bounds`. The path runs to the line.
const D_EXCEPTION_LOCATION_PATTERN = new RegExp(
  String.raw`(?<=^(?:\w+\.)*\w+@)(?! )(?:[A-Za-z]:)?(?:${BARE_CHAR}|[ \\/])+?\.di?\(\d+\)(?=: )`,
  "u",
);
// valgrind names a frame's source file after its function, e.g. `==12==    by 0x4018FA: main (m.c:3)`.
// The path runs to the line, spaces included.
const VALGRIND_FRAME_LOCATION_PATTERN = new RegExp(
  String.raw`^==\d+== +(?:at|by) 0x[\dA-F]+: .+ \((?! )((?:${BARE_CHAR}|[ /])+\.\p{L}[\p{L}\p{M}\p{N}_-]*:\d+)\)$`,
  "du",
);
// rustc points at a source as given after an arrow, e.g. ` --> src/main.rs:2:18`, and so does every
// tool that prints diagnostics in its style, such as Ruff's ` --> my dir/a.py:1:8`.
// The path runs to the line and column that end the row, spaces included.
const ARROW_LOCATION_PATTERN = new RegExp(
  String.raw`(?<=^ *--> )(?! )(?:[A-Za-z]:)?(?:${BARE_CHAR}|[ \\/])+\.\p{L}[\p{L}\p{M}\p{N}_-]*:\d+:\d+$`,
  "u",
);
// Crystal names each stack frame's source after `from` and before the method, e.g.
// `  from my dir/r.cr:2:3 in 'f'`. The path runs to the line and column, spaces included.
const CRYSTAL_LOCATION_PATTERN = new RegExp(
  String.raw`(?<=^ +from )(?! )(?:${BARE_CHAR}|[ /])+\.cr:\d+:\d+(?= in ')`,
  "u",
);
// A Rust panic names its source as compiled: `thread 'main' (123) panicked at my crate/src/lib.rs:6:9:`,
// or before Rust 1.73 after the message: `thread 'main' panicked at 'boom', my crate/src/main.rs:2:5`.
// Only a path with a space is read here; any other keeps its usual link.
const RUST_PANIC_LOCATION_PATTERN = new RegExp(
  String.raw`^thread '[^']*'(?: \(\d+\))? panicked at (?:'.*', )?(?=\S+ )((?:[A-Za-z]:)?(?:${BARE_CHAR}|[ \\/])+\.rs:\d+:\d+):?$`,
  "du",
);
// Vitest names an error frame's source relative to its root, after the function if any, e.g.
// ` ❯ tests/my dir/a.test.ts:3:13` and ` ❯ helper tests/my dir/util.ts:2:9`.
const VITEST_FRAME_LOCATION_PATTERN =
  /^\s+❯ (?:[^\s/:]+ )?((?=[^\s:]*\/)(?=[^:]* )[^\s:"`<>](?:[^\s:"`<>]| (?! ))*:\d+:\d+)$/du;
// SQLFluff heads each linted file with its path as given, e.g. `== [models/my dir/a.sql] FAIL`.
const SQLFLUFF_FILE_PATTERN = /^== \[((?! )[^\]"`<>]+)\] (?:FAIL|PASS)$/du;
// psql names a `-f` or `\i` script as given, e.g. `psql:setup.sql:2: ERROR:  syntax error`.
// The path runs to the line, spaces included.
const PSQL_LOCATION_PATTERN = new RegExp(
  String.raw`(?<=^psql:)(?:${BARE_CHAR}|[ /])+\.\p{L}[\p{L}\p{M}\p{N}_-]*:\d+(?=: )`,
  "u",
);
// libxml2's xmllint names a document as given, e.g. `bad.xml:3: parser error : Opening and ending tag`.
// The path runs to the line, spaces included.
const XMLLINT_LOCATION_PATTERN = new RegExp(
  String.raw`^(?! )(?:${BARE_CHAR}|[ /])+\.\p{L}[\p{L}\p{M}\p{N}_-]*:\d+(?=: (?:element [^:]+: )?(?:parser|namespace|(?:Schemas )?validity) error : )`,
  "u",
);
// libxslt's xsltproc names a stylesheet as given, e.g. `compilation error: file bad.xsl line 4 element bogus`.
const XSLTPROC_FILE_PATTERN = new RegExp(
  String.raw`(?<=^(?:compilation|runtime) error: file )(?! )(?:${BARE_CHAR}|[ /])+\.\p{L}[\p{L}\p{M}\p{N}_-]*(?= line \d+ element )`,
  "u",
);
// hadolint names a Dockerfile as given, with the rule after the line, e.g. `Dockerfile:2 DL3014 warning: ...`.
// The path runs to the line, spaces included.
const HADOLINT_LOCATION_PATTERN = new RegExp(
  String.raw`^(?!-:|\s)(?:${BARE_CHAR}|[ /])+:\d+(?= (?:DL|SC)\d{4} )`,
  "u",
);
// minitest brackets a failed test's Ruby file after the test, e.g. `TestA#test_eq [my dir/t_test.rb:4]:`.
const MINITEST_LOCATION_PATTERN = new RegExp(
  String.raw`(?<= \[)(?! )(?:[A-Za-z]:)?(?:${BARE_CHAR}|[ /])+\.rb:\d+(?=\]:$)`,
  "u",
);
// codespell names a file as given, with the typo and its fix after the line, e.g. `README.md:1: teh ==> the`.
const CODESPELL_LOCATION_PATTERN = new RegExp(
  String.raw`^(?!-:)${BARE_CHAR}+:\d+(?=: [^\s:]+ ==> )`,
  "u",
);
// groff's troff, tbl, pic, eqn, refer and soelim and mandoc name a man page or document as given,
// after the program, e.g. `troff:ls.1:3: warning: ...`, `troff: ls.1:3: warning: ...` (groff 1.22),
// `pic:my dir/p.ms:3: error: ...` and `mandoc: ls.1:3:2: ERROR: ...`.
// The path runs to the line, spaces included.
const ROFF_PREFIXES = ["troff:", "tbl:", "pic:", "eqn:", "refer:", "soelim:", "mandoc: "];
const ROFF_LOCATION_PATTERN = new RegExp(
  String.raw`(?<=^(?:(?:troff|tbl|pic|eqn|refer|soelim): ?|mandoc: ))(?!\s)(?:${BARE_CHAR}|[ /])+:\d+(?::\d+)?(?=: )`,
  "u",
);
// GNU m4 names its input file as given, after the program, e.g. `m4:my dir/macros.m4:3: cannot open ...`.
const M4_LOCATION_PATTERN = new RegExp(
  String.raw`(?<=^m4:)(?!\s)(?:${BARE_CHAR}|[ /])+\.\p{L}[\p{L}\p{M}\p{N}_-]*:\d+(?=: )`,
  "u",
);
// ChkTeX names a LaTeX file as given, after the message number, e.g. `Warning 26 in doc.tex line 3: ...`.
// The path runs to the line, spaces included.
const CHKTEX_FILE_PATTERN = new RegExp(
  String.raw`(?<=^(?:Warning|Error|Message) \d+ in )(?!\s)(?:${BARE_CHAR}|[ /])+?\.\p{L}[\p{L}\p{M}\p{N}_-]*(?= line \d+: )`,
  "u",
);
// cpplint names a C or C++ file as given, with the category and confidence at the end, e.g.
// `bad.cc:1:  Missing space after ,  [whitespace/comma] [3]`. The path may contain spaces.
const CPPLINT_LOCATION_PATTERN = new RegExp(
  String.raw`^(?!-:|\s)(?:${BARE_CHAR}|[ /])+:\d+(?=: .*  \[[a-z]+\/[\w+]+\] \[[1-5]\]$)`,
  "u",
);
// Google Test, Catch2 and doctest name a C or C++ test source as compiled, and tcc a C file, e.g.
// `a_test.cc:3: Failure`, `t.cpp:4: FAILED:`, Catch2's `t.cpp:2` and `bad.c:3: error: ...`.
const C_SOURCE_LOCATION_PATTERN = new RegExp(
  String.raw`^${BARE_CHAR}+\.(?:c(?:c|pp|xx|\+\+)?|h(?:h|pp|xx)?):\d+(?=:? ?$|: )`,
  "u",
);
// SwiftLint names a Swift file by its absolute path, spaces included, and ends a rule's title in
// ` Violation: `, e.g. `/w/my dir/t.swift:1:11: warning: Trailing Semicolon Violation: Lines ...`.
const SWIFTLINT_SPACED_LOCATION_PATTERN = new RegExp(
  String.raw`^(?=[^:]* )(?!\s)(?:${BARE_CHAR}|[ /])+\.swift:\d+:\d+(?=: (?:error|warning): [^:]* Violation: )`,
  "u",
);
// Google Test, doctest and Catch2 do not quote a path with a space in a folder, e.g.
// `my dir/a_test.cc:3: Failure` and Catch2's `my dir/t.cpp:4: FAILED:` (compact: `: failed: `).
const C_TEST_SPACED_LOCATION_PATTERN = new RegExp(
  String.raw`^(?=[^:]* )(?=[^:]*\/)(?!\s|In file included from )(?:${BARE_CHAR}|[ /])+\.(?:c(?:c|pp|xx|\+\+)?|h(?:h|pp|xx)?):\d+(?=: (?:Failure$|ERROR: |FAILED:$|failed: ))`,
  "u",
);
// pydocstyle names a Python file as given, with the definition after the line, e.g.
// `bad.py:1 at module level:` and `bad.py:3 in public function \`f\` (skipping D103):`. The path runs to
// the line, spaces included.
const PYDOCSTYLE_LOCATION_PATTERN = new RegExp(
  String.raw`^(?!\s)(?:${BARE_CHAR}|[ /])+\.pyi?:\d+(?= (?:at module level|in (?:public|private) [a-z ]+ \x60[^\x60]+\x60(?: \(skipping [^)]+\))?):$)`,
  "u",
);
// Docutils (rst2html, rstcheck) names a reStructuredText file as given, with the level after the line,
// e.g. `README.rst:4: (WARNING/2) Inline interpreted text ...`, and doc8 the same with its code,
// e.g. `README.rst:4: D001 Line too long`. The path runs to the line, spaces included.
const DOCUTILS_LOCATION_PATTERN = new RegExp(
  String.raw`^(?!-:|\s)(?:${BARE_CHAR}|[ /])+:\d+(?=: (?:\((?:DEBUG|INFO|WARNING|ERROR|SEVERE)\/[0-4]\)|D00[0-5]) )`,
  "u",
);
// ShellCheck heads each finding with the script as given, e.g. `In my dir/build.sh line 3:`. A spaced
// path needs a folder and an extension; the unspaced tail stays as the inner fallback.
const SHELLCHECK_FILE_PATTERN = new RegExp(
  String.raw`(?<=^In )(?=[^:]*\/)(?! )(?:${BARE_CHAR}|[ /])+\.\p{L}[\p{L}\p{M}\p{N}_-]*(?= line \d+:$)`,
  "u",
);
// Terraform names a file under a folder as given, e.g. `on my dir/main.tf line 3, in resource ...:`.
// The path runs to the line, spaces included.
const TERRAFORM_FILE_PATTERN = new RegExp(
  String.raw`(?<=^[│ ]*on )(?=[^:]*\/)(?! )(?:${BARE_CHAR}|[ /])+\.\p{L}[\p{L}\p{M}\p{N}_-]*(?= line \d+[,:])`,
  "u",
);
// CMake names a listfile as given, e.g. `CMake Error at my dir/CMakeLists.txt:3 (project):`.
// The path runs to the line, spaces included.
const CMAKE_LOCATION_PATTERN = new RegExp(
  String.raw`(?<=^CMake (?:Error|Warning)(?: \([^)]+\))? at )(?! )(?:[A-Za-z]:)?(?:${BARE_CHAR}|[ \\/])+(?:CMakeLists\.txt|\.cmake):\d+(?= \()`,
  "u",
);
// ksh names a script as invoked, with the line in brackets, e.g. `./my dir/deploy.ksh[4]: foo: not found`.
// The path runs to the line, spaces included.
const KSH_SPACED_LOCATION_PATTERN = new RegExp(
  String.raw`^(?=[^:]* )(?!\s)(?:[A-Za-z]:)?(?:${BARE_CHAR}|[\\/]|(?<!\\) )+\.\p{L}[\p{L}\p{N}]*\[\d+\](?=: )`,
  "u",
);
// JSHint names a file as given, e.g. `my dir/a.js: line 3, col 5, Missing semicolon.`.
// The path runs to the line, spaces included, and needs a folder.
const JSHINT_FILE_PATTERN = new RegExp(
  String.raw`^(?=[^:]*\/)(?! )(?:${BARE_CHAR}|[ /])+\.\p{L}[\p{L}\p{M}\p{N}_-]*(?=: line \d+,)`,
  "u",
);
// jq names a program file as given, e.g. `jq: error: syntax error, ... at my dir/a.jq, line 3:`.
// The path runs from the first ` at ` that leaves a file to the line, spaces included. A path may
// itself hold ` at `, so the path run before the line is found once and searched, never re-matched.
const JQ_LINE_SUFFIX_PATTERN = /, line \d+:/u;
const JQ_PATH_RUN_PATTERN = new RegExp(String.raw`(?:${BARE_CHAR}|[ \\/])+`, "gu");
const JQ_DRIVE_PATTERN = /^ at [A-Za-z]:$/u;
const JQ_FILE_PATTERN = /.\.\p{L}[\p{L}\p{M}\p{N}_-]*$/u;
// Typst and Gleam name the file after a box arrow, e.g. `  ┌─ my dir/doc.typ:3:5`.
// The path runs to the line at the end, spaces included.
const BOX_ARROW_LOCATION_PATTERN = new RegExp(
  String.raw`(?<=^ *┌─ )(?! )(?:[A-Za-z]:)?(?:${BARE_CHAR}|[ \\/])+\.\p{L}[\p{L}\p{M}\p{N}_-]*:\d+(?::\d+)?$`,
  "u",
);
// checkbashisms names a shell script as given, e.g. `possible bashism in build.sh line 3 (...):`.
// The path runs to the line, spaces included.
const CHECKBASHISMS_FILE_PATTERN = new RegExp(
  String.raw`(?<=^possible bashism in )(?!\s)(?:${BARE_CHAR}|[ /])+?(?= line \d+ \()`,
  "u",
);
// UBSan names the source as compiled, e.g. `my dir/u.c:4:7: runtime error: division by zero`.
// The path runs to the line and column, spaces included.
const UBSAN_LOCATION_PATTERN = new RegExp(
  String.raw`^(?!\s)(?:${BARE_CHAR}|[ /])+\.\p{L}[\p{L}\p{M}\p{N}_-]*:\d+:\d+(?=: runtime error: )`,
  "u",
);
// A sanitizer's summary names the source as compiled after the bug type and before the function,
// e.g. `SUMMARY: AddressSanitizer: heap-use-after-free my dir/a.c:5 in main`.
const SANITIZER_SUMMARY_LOCATION_PATTERN = new RegExp(
  String.raw`(?<=^SUMMARY: (?:Address|UndefinedBehavior)Sanitizer: [\w-]+ )(?! )(?:${BARE_CHAR}|[ /])+\.\p{L}[\p{L}\p{M}\p{N}_-]*:\d+(?::\d+)?(?= in(?: |$))`,
  "u",
);
// HLint names a Haskell file as given, before the position and severity of its hint, e.g.
// `my dir/T.hs:2:7-9: Warning: Redundant bracket`. The path runs to the line and column, spaces included.
const HLINT_LOCATION_PATTERN = new RegExp(
  String.raw`^(?! )(?:${BARE_CHAR}|[ /])+\.l?hs:\d+:\d+(?=(?:-\d+)?: (?:Warning|Suggestion|Error): )`,
  "u",
);
// Biome heads each diagnostic with the file as given, its position if any, the category and a rule,
// e.g. `my dir/a.js:2:1 lint/style/useConst  FIXABLE  ━━━━`. The path runs to the position, spaces included.
const BIOME_LOCATION_PATTERN = new RegExp(
  String.raw`^(?! )(?:${BARE_CHAR}|[ /])+\.\p{L}[\p{L}\p{M}\p{N}_-]*(?::\d+:\d+)?(?= (?:lint|assist|parse|format)(?:\/[\w/]+)? .*━$)`,
  "u",
);
// RSpec lists each failed example to rerun with its spec as given, e.g. `rspec ./spec/my dir/a_spec.rb:2 # A eq`.
// The path runs to the line, spaces included.
const RSPEC_RERUN_LOCATION_PATTERN = new RegExp(
  String.raw`(?<=^rspec )(?!\s)(?:${BARE_CHAR}|[ /])+?\.rb:\d+(?= # )`,
  "u",
);
// SWIG names an interface file or header as given, e.g. `m2.i:2: Error: Syntax error in input(1).`
// and `ex.i:3: Warning 401: Nothing known about base class 'Foo'. Ignored.`. The path runs to the line,
// spaces included.
const SWIG_LOCATION_PATTERN = new RegExp(
  String.raw`^(?!\s)(?:${BARE_CHAR}|[ /])+\.\p{L}[\p{L}\p{M}\p{N}_-]*:\d+(?=: (?:Error|Warning \d+): )`,
  "u",
);
// flawfinder names a C or C++ file as given, with the risk level and category after the line, e.g.
// `bad.c:2:  [5] (buffer) gets:`. The path runs to the line, spaces included.
const FLAWFINDER_LOCATION_PATTERN = new RegExp(
  String.raw`^(?!-:|\s)(?:${BARE_CHAR}|[ /])+:\d+(?=:  \[[0-5]\] \([a-z]+\) )`,
  "u",
);
// Icarus Verilog names a Verilog or SystemVerilog file as given, e.g. `bad.v:3: syntax error`.
const IVERILOG_LOCATION_PATTERN = new RegExp(String.raw`^${BARE_CHAR}+\.s?vh?:\d+(?=: )`, "u");
// Graphviz names a graph file as given, e.g. `Error: g.dot: syntax error in line 3 near '->'`.
// The path runs to the colon, spaces included.
const GRAPHVIZ_FILE_PATTERN = new RegExp(
  String.raw`(?<=^Error: )(?! )(?:${BARE_CHAR}|[ /])+\.\p{L}[\p{L}\p{M}\p{N}_-]*(?=: syntax error in line \d+)`,
  "u",
);
// Octave names a script after the line, e.g. `error: parse error near line 3 of file /w/a.m`.
// The path runs to the end of the line, spaces included.
const OCTAVE_FILE_PATTERN = new RegExp(
  String.raw`(?<=^error: parse error near line \d+ of file )(?! )(?:[A-Za-z]:)?(?:${BARE_CHAR}|[ \\/])+\.\p{L}[\p{L}\p{M}\p{N}_-]*$`,
  "u",
);
// BibTeX names a database as given, after the line, e.g. `I was expecting a `,' or a `}'---line 3 of file refs.bib`.
const BIBTEX_FILE_PATTERN = new RegExp(
  String.raw`(?<=--line \d+ of file )(?! )(?:(?!--line \d)(?:${BARE_CHAR}|[ /]))+\.\p{L}[\p{L}\p{M}\p{N}_-]*$`,
  "u",
);
// Git names a config file it cannot parse after the line, e.g. `fatal: bad config line 2 in file .gitmodules`.
// The path runs to the end of the line, spaces included.
const GIT_CONFIG_FILE_PATTERN = new RegExp(
  String.raw`(?<=^(?:fatal|error): bad config line \d+ in file )(?! )(?:[A-Za-z]:)?(?:${BARE_CHAR}|[ \\/])+$`,
  "u",
);
// macOS `assert`, Swift runtime errors and gdb breakpoints name the source as compiled, e.g. `..., file main.c, line 12.`.
// The path runs to the comma, spaces included.
const RUNTIME_ERROR_FILE = String.raw`(?<=[,:] file )(?:[A-Za-z]:)?(?:${BARE_CHAR}|[ \\/])+\.\p{L}[\p{L}\p{M}\p{N}_-]*`;
const MACOS_ASSERT_LOCATION = String.raw`${RUNTIME_ERROR_FILE}(?=, line \d+\.)`;
// Swift's ends at the line number, which a row cut off by the viewport may not show whole.
const SWIFT_ERROR_FILE_PATTERN = new RegExp(String.raw`${RUNTIME_ERROR_FILE}(?=, line \d+$)`, "u");
// Raku ends each frame with its script as run, e.g. `in block <unit> at t.raku line 2`.
const RAKU_FRAME_FILE_PATTERN = new RegExp(
  String.raw`(?<=\bat )${BARE_CHAR}+\.raku(?:mod|test)?(?= line \d+$)`,
  "u",
);
// A script path with spaces runs from the frame's ` at `, after the kind and name, e.g.
// `in sub f at my dir/t.raku line 1`. Anchored so a sub named `at` is not read as part of the path.
const RAKU_SPACED_FRAME_PATTERN = new RegExp(
  String.raw`^\s*in \S+ \S* at (?!\s)((?:${BARE_CHAR}|[ /])+\.raku(?:mod|test)?) line \d+$`,
  "du",
);
// `php -l` names the file as given, e.g. `Parse error: syntax error, ... in bad.php on line 3`, and
// PHP at runtime as an absolute path, which runs to ` on line`, spaces included.
// Anchored with the name in a group: a lookbehind over `.* in ` would rescan the row at every ` in `,
// and a spaced path stops before the next ` in /` or ` in X:\` so long non-matching lines stay linear.
const PHP_ERROR_PATTERN = new RegExp(
  String.raw`^(?:PHP )?(?:Parse error|Fatal error|Warning|Notice|Deprecated): .* in ((?:${BARE_CHAR}+|(?:\/|[A-Za-z]:[\\/])(?:${BARE_CHAR}|[\\/]| (?!in (?:\/|[A-Za-z]:[\\/])))+)\.\p{L}[\p{L}\p{M}\p{N}_-]*) on line \d+$`,
  "du",
);
// The D compiler's `(12,5): Error:`, Free Pascal's `(12,5) Error:` and Nim's `(12, 5) Error:` after a path.
const D_PASCAL_SEVERITY = String.raw`:? (?:Error|Warning|Deprecation|Fatal|Hint|Note): `;
// The go command names a module or workspace file it cannot parse as `go.mod:4: unknown directive: x`.
const GO_CONFIG_LOCATION_PATTERN = /^go\.(?:mod|work):\d+(?=: )/u;
// Bash names the failing script before `: line N:` and does not quote paths with spaces.
const BASH_SPACED_SCRIPT_PATTERN =
  /^(?:(?:~[\\/]|\.{1,2}[\\/]|\/|[A-Za-z]:[\\/]|\\\\)(?=[^:"`<>\r\n]* )[^:"`<>\r\n]*[^\s:\\/"'`<>\r\n]|(?=[^:|[\]"`<>\r\n]*[\\/])(?=[^:|[\]"`<>\r\n]* )[\p{L}\p{M}\p{N}._$@](?:[^\s:|[\]"`<>]| (?! ))*[^\s:\\/"'`<>|[\]]|(?=[^:\r\n]* )[^:\s][^:\r\n]*\.(?:sh|bash))(?=: line \d+: )/u;
// Lua does not quote a script path with spaces in an error, after the program, or in a traceback,
// e.g. `lua: my dir/t.lua:2: boom`, `luajit: my dir/t.lua:2: boom` and `\tmy dir/t.lua:2: in main chunk`.
const LUA_SPACED_LOCATION_PATTERN = new RegExp(
  String.raw`^(?:lua(?:c|jit)?(?:5\.\d)?: |\s+(?=\S)(?=[^:]*\.lua:\d+: in ))((?=[^:]* )(?!\s)(?:${BARE_CHAR}|[ /])+\.lua:\d+)(?=: )`,
  "du",
);
// Icarus Verilog does not quote paths with spaces either, e.g. `my dir/bad.v:3: syntax error`.
const IVERILOG_SPACED_LOCATION_PATTERN = new RegExp(
  String.raw`^(?=[^:]* )(?!\s)(?:${BARE_CHAR}|[ /])+\.s?vh?:\d+(?=: )`,
  "u",
);
// codespell does not quote paths with spaces either, e.g. `my dir/notes.txt:1: teh ==> the`.
const CODESPELL_SPACED_LOCATION_PATTERN = new RegExp(
  String.raw`^(?=[^:]* )(?!-:|\s)(?:${BARE_CHAR}|[ /])+:\d+(?=: [^\s:]+ ==> )`,
  "u",
);
// RuboCop does not quote paths with spaces either, with the severity and cop after the position, e.g.
// `my dir/t.rb:2:3: W: [Correctable] Lint/UselessAssignment: Useless assignment to variable - x.`.
const RUBOCOP_SPACED_LOCATION_PATTERN = new RegExp(
  String.raw`^(?=[^:]* )(?!\s)(?:${BARE_CHAR}|[ /])+:\d+:\d+(?=: [CRIWEF]: (?:\[\w+\] )?[A-Z]\w*(?:\/\w+)+: )`,
  "u",
);
// pylint does not quote them either, with its message id after the position, e.g.
// `my dir/a.py:1:0: C0114: Missing module docstring (missing-module-docstring)`.
const PYLINT_SPACED_LOCATION_PATTERN =
  /^(?:[A-Za-z]:(?=[\\/]))?(?=[^:]* )(?!\s)[^:"`<>]+\.py:\d+:\d+(?=: [CRWEFI]\d{4}: )/u;
// tsc (pretty and plain) and pyright print unquoted paths with spaces in `path:line:col - error` rows, and
// so do the C#, F#, VB and MSVC compilers in their `(line,col)` or `(line)` form, which the .NET terminal
// logger indents.
const TSC_SPACED_LOCATION_PATTERN =
  /^\s*((?:[A-Za-z]:)?[^\s:"`<>]+ [^:"`<>]*\.\w+(?::\d+:\d+(?= - (?:error|warning)(?: TS\d+:|: ))|\(\d+(?:,\d+)?\)(?=:\s+(?:(?:fatal )?error|warning) (?:TS|CS|FS|BC|CA|IDE|SA|C)\d+:)))/du;
// webpack and Rspack leave a spaced module path unquoted: `ERROR in ./my dir/a.js 5:0-30`.
const WEBPACK_SPACED_MODULE_PATTERN =
  /^(?:ERROR|WARNING) in ((?=\S*[\\/])(?:[A-Za-z]:)?[^\s:"`<>]+(?: +[^\s:"`<>]+)+?)(?= \d+:\d+(?:-\d+(?::\d+)?)?\s*$)/du;
// Node heads an uncaught error with the script and line alone on the row, unquoted, e.g.
// `/w/my dir/a.js:1`. The space must sit in a folder name, and no later word may start another path
// or quote one.
const NODE_ERROR_HEADER_PATTERN =
  /^\/(?=[^: ]* [^:]*\/)(?![^:]* \/)[^:'"`<>\r\n]*\.[cm]?[jt]sx?:\d+$/u;
// Its error summary names the file as `Found 1 error in a b.ts:3`, or `  2  a b.ts:3` in a table.
const TSC_SUMMARY_LOCATION_PATTERN =
  /(?<=^Found 1 error in |^Found \d+ errors in the same file, starting at: |^ *\d+  )(?:[A-Za-z]:)?[^\s:"`<>]+ [^:"`<>]*\.\w+:\d+$/u;
// Bare paths start only at a segment boundary: hover detection runs this on
// every frame, so separator-free output must not be rescanned at every suffix.
// A leading Expo group like `(home,search)` needs a location after the path. Inside a path,
// the separator after the group distinguishes it from a compiler location like `(2,9)`.
const ROUTE_GROUP = String.raw`\([\p{L}\p{M}\p{N}.,_-]+\)(?=[\\/])`;
// Next.js `(..)` can prefix a segment. TanStack allows `{-$param}` and `{$}`, never `${dir}`.
const PATH_SEGMENTS = String.raw`(?:[\\/](?:\(\.{1,3}\))*(?:${BARE_CHAR}|\[{1,2}[\p{L}\p{M}\p{N}._-]+(?:=[\p{L}\p{N}_]+)?\]{1,2}|(?<!\$)\{-?\$[\p{L}\p{M}\p{N}_]*\}|${ROUTE_GROUP})+)+`;
const PATH_LOCATION = String.raw`(?:(?::\d+){1,2}|\(\d+(?:, ?\d+)?\)(?=:\s+(?:(?:fatal )?error|warning) (?:TS|CS|FS|BC|CA|IDE|SA|C)\d+:|${D_PASCAL_SEVERITY}))`;
// Unescaped shell operators end an unquoted shell path so pipelines keep each command's link.
const SHELL_LINK_CHAR =
  /(?:[^\s"'`<>“”‘’«»„‟‹›|;&]|(?<=(?<!\\)\\)[|;&]|(?<=[\p{L}\p{N}])’(?=[\p{L}\p{N}]))/u.source;
const ESCAPED_FIRST_SEGMENT_CHAR = String.raw`(?:${BARE_CHAR}|[#,%!^~])`;
// Shells escape spaces in unquoted POSIX paths. Keep the raw span for the terminal.
const ESCAPED_PATH = String.raw`(?<escaped>(?:~\/|\.{1,2}\/|\/|(?<!${ESCAPED_FIRST_SEGMENT_CHAR})${BARE_CHAR}${ESCAPED_FIRST_SEGMENT_CHAR}*\/)${SHELL_LINK_CHAR}+(?:(?<=\\) ${SHELL_LINK_CHAR}+)+|(?<!${ESCAPED_FIRST_SEGMENT_CHAR}|(?<!\\)\\ )${BARE_CHAR}${ESCAPED_FIRST_SEGMENT_CHAR}*(?:\\ ${ESCAPED_FIRST_SEGMENT_CHAR}*)+\/${SHELL_LINK_CHAR}*(?:(?<=\\) ${SHELL_LINK_CHAR}+)*)`;
// A bare `name.ext` needs `:line:col`, a GHC `:(line,col)-(line,col)` span, a TS, C# (including CA, IDE and StyleCop SA analyzers), F#, VB, MSVC, D, Free Pascal or Nim location, a Sass ` 3:10  ` after `.scss` or `.sass`, an assembler, Autoconf, Automake, zsh, COBOL, Elixir, Go, Haxe, Java, flex, Lua, M4, gettext, ninja, Python, Ruby, Scala or Texinfo `:12: ` after `.ac`, `.am`, `.asm`, `.s`, `.S`, `.sh`, `.bash`, `.zsh`, `.cob`, `.cbl`, `.ex`, `.exs`, `.go`, `.hx`, `.java`, `.l`, `.ll`, `.lua`, `.m4`, `.ninja`, `.po`, `.pot`, `.py`, `.rb`, `.erb`, `.rake`, `.scala`, `.texi`, `.texinfo` or `.txi`, a Ruby or ERB frame's `:12:in `, a CMake `:12 (` after `CMakeLists.txt` or `.cmake`, a markdownlint `:12 MD` or `:12 error MD` or mdl `:12: MD` after `.md` or `.markdown`, or at line start a Bash `: line N:` or JSHint `: line N,`, Terraform `on ... line N,`, ShellCheck `In ... line N:`, GNU Make `:N: ***`, after `at ` a Perl ` line N.`, after `sed: file ` a sed ` line N:`, or after `awk: `, `gawk: ` or `mawk: ` a gawk `:N: ` or mawk `: line N:`.
const FILE_PATH_PATTERN = new RegExp(
  String.raw`${MAKE_LOCATION}|${PERL_LOCATION}|${SED_LOCATION}|${AWK_LOCATION}|${PRETTIER_FILE}|${GLIBC_ASSERT_LOCATION}|${MACOS_ASSERT_LOCATION}|${ESCAPED_PATH}|(?:~[\\/]|\.{1,2}[\\/]|\/|[A-Za-z]:[\\/]|\\\\)(?:(?!\(\d+, \d+\)${D_PASCAL_SEVERITY})${LINK_CHAR})+(?:\(\d+, \d+\)(?=${D_PASCAL_SEVERITY}))?|(?<![\p{L}\p{M}\p{N}._$+@-]|[\p{L}\p{N}]’|${JOINER})(?:${ROUTE_GROUP}${PATH_SEGMENTS}${PATH_LOCATION}|${BARE_CHAR}+(?:${PATH_SEGMENTS}|\.\p{L}[\p{L}\p{M}\p{N}_-]*(?=:\d+:\d|:\(\d+,\d+\)-\(\d|\(\d+(?:,\d+)?\):\s+(?:(?:fatal )?error|warning) (?:TS|CS|FS|BC|CA|IDE|SA|C)\d+:|\(\d+(?:, ?\d+)?\)${D_PASCAL_SEVERITY}|(?<=\.s[ac]ss) \d+:\d+ {2}|(?<=\.(?:ac|am|asm|(?:ba|z)?sh|[cC][bB][lL]|[cC][oO][bB]|exs?|go|hx|java|ll?|lua|m4|ninja|pot?|pyi?|rake|e?rb|scala|t(?:exi(?:nfo)?|xi)|[sS])):\d+: |(?<=\.(?:rake|e?rb)):\d+:in |(?<=CMakeLists\.txt|\.cmake):\d+ \(|(?<=\.(?:md|markdown)):\d+(?: (?:(?:error|warning) )?MD\d+\/|: MD\d{3} )))${PATH_LOCATION}?)|^${BARE_CHAR}+\.\p{L}[\p{L}\p{M}\p{N}_-]*(?=: line \d+[:,])|(?<=^[│ ]*on )${BARE_CHAR}+\.\p{L}[\p{L}\p{M}\p{N}_-]*(?= line \d+[,:])|(?<=^In )${BARE_CHAR}+\.\p{L}[\p{L}\p{M}\p{N}_-]*(?= line \d+:)`,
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
const LINE_AFTER_PATH_PATTERN = /^(?:(?::| on|,)? | \((?=line \d+\)))line (\d+)\b/u;
// The `: 3: ` of dash, read only when one of dash's own messages runs to the end of the line:
// `grep -H` prints the same `path: 3: text` for a file line that starts with ` 3:`. Free text ends
// in `\S` so it shares no space with the `\s*` after it; hover runs this on every frame, and a
// long line that fails at its end must not be retried at every split of its spaces.
const DASH_ERROR = String.raw`: (\d+): (?:(?:Syntax error: |arithmetic expression: |set: Illegal option -|exit: Illegal number: |cd: can't cd to ).*\S|Bad substitution|(?:\.: )?cannot (?:open|create) [^:]+: (?:No such file|Directory nonexistent|Permission denied)|shift: can't shift that many|local: not in a function|read: arg count|[^:]+: (?:not found|Permission denied|parameter not set(?: or null)?|is read only))\s*$`;
const DASH_LINE_AFTER_PATH_PATTERN = new RegExp(`^${DASH_ERROR}`, "u");
// `sh deploy.sh` names the script without a slash, so only the error after it makes it a path.
// The path runs to the error, spaces included, as `sh "my dir/b.sh"` prints it.
const DASH_SCRIPT_NAME_PATTERN = new RegExp(
  String.raw`^(?!\s)(?:${BARE_CHAR}|[ /])+\.\p{L}[\p{L}\p{M}\p{N}_-]*(?=${DASH_ERROR})`,
  "u",
);
// The `: 3: ` of groovyc, read only when Groovy's own ` @ line 3, column 13.` repeats the line at the end.
const GROOVY_ERROR = String.raw`: (\d+): .* @ line \1, column \d+\.\s*$`;
const GROOVY_LINE_AFTER_PATH_PATTERN = new RegExp(`^${GROOVY_ERROR}`, "u");
// groovyc names a script as given, e.g. `a.groovy: 3: unexpected token: = @ line 3, column 13.`; its path
// may hold spaces.
const GROOVY_FILE_PATTERN = new RegExp(
  String.raw`^(?!\s)(?:${BARE_CHAR}|[ /])+\.\p{L}[\p{L}\p{M}\p{N}_-]*(?=${GROOVY_ERROR})`,
  "u",
);
// The `(line)` that pdb follows with the function name, as in `/a.py(3)f()` or `/a.py(3)f()->None`;
// the candidate stops at the `>`.
const POSITION_BEFORE_FUNCTION_PATTERN = /^.+[^\\/]\(\d+\)(?=[\p{L}\p{M}\p{N}_]+\(\)-?$)/u;
// pdb does not quote a spaced absolute path in its `> ` frame or a `where` row, e.g.
// `> /x/my dir/p.py(2)<module>()`; the path runs to the `(line)` before the function name.
const PDB_FRAME_PATTERN =
  /(?<=^[> ] )(?:\/|[A-Za-z]:[\\/])[^\r\n]*?\.pyw?\(\d+\)(?=(?:<\w+>|[\p{L}\p{M}\p{N}_]+)\(\))/u;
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
// The line that BibTeX (`---line 3 of file refs.bib`) and Octave (`error: parse error near line 3 of file /w/a.m`)
// put before the file.
const LINE_BEFORE_FILE_PATTERN = /(?:--|^error: parse error near )line (\d+) of file $/u;
// The line that Git puts before a config file it cannot parse (`fatal: bad config line 3 in file .git/config`).
const GIT_CONFIG_LINE_BEFORE_FILE_PATTERN = /^(?:fatal|error): bad config line (\d+) in file $/u;
// The line that Graphviz puts after `Error: <path>`.
const GRAPHVIZ_LINE_AFTER_PATH_PATTERN = /^: syntax error in line (\d+)\b/u;
// The `(2:11)` that Prettier ends `[error] src/a.js: SyntaxError: Unexpected token (2:11)` with;
// its column counts from 1, so both are read.
const PRETTIER_POSITION_AFTER_PATH_PATTERN = /^: .*\((\d+:\d+)\)\s*$/u;
// The ` 5:0-30` that webpack and Rspack put after the module in `ERROR in ./src/a.js 5:0-30`; its
// columns count from 0, so only the line is read.
const WEBPACK_POSITION_AFTER_PATH_PATTERN = /^ (\d+):\d+(?:-\d+(?::\d+)?)?\s*$/u;
// The ` (1:9)` that Rollup puts after the module in `src/main.js (1:9): "x" is not exported`; its
// column counts from 0, so only the line is read.
const ROLLUP_POSITION_AFTER_PATH_PATTERN = /^ \((\d+):\d+\)(?=: |\s*$)/u;
// The ` 1:19  ` that Sass stack frames put between a bare path and the member, as in
// `src/_mix.scss 1:19  m()`.
const POSITION_BEFORE_MEMBER_PATTERN = /^ (\d+:\d+)(?= {2})/u;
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
    const before = line.slice(0, start);
    const lineAfterPath =
      kind === "path" && !/:\d+(?:-\d+)?$/u.test(trimmed)
        ? (quotedPath !== undefined
            ? LINE_AFTER_QUOTE_PATTERN.exec(afterPath)
            : (LINE_AFTER_PATH_PATTERN.exec(afterPath) ??
              (continues ? null : DASH_LINE_AFTER_PATH_PATTERN.exec(afterPath)) ??
              (continues ? null : GROOVY_LINE_AFTER_PATH_PATTERN.exec(afterPath)) ??
              (!continues && isBabelPrefix(before)
                ? BABEL_POSITION_AFTER_PATH_PATTERN.exec(afterPath)
                : null) ??
              (!continues && /^\[error\] $/u.test(before)
                ? PRETTIER_POSITION_AFTER_PATH_PATTERN.exec(afterPath)
                : null) ??
              (before.endsWith(" of file ") ? LINE_BEFORE_FILE_PATTERN.exec(before) : null) ??
              (before.endsWith(" in file ")
                ? GIT_CONFIG_LINE_BEFORE_FILE_PATTERN.exec(before)
                : null) ??
              (!continues && before === "Error: "
                ? GRAPHVIZ_LINE_AFTER_PATH_PATTERN.exec(afterPath)
                : null) ??
              (!continues && /^(?:ERROR|WARNING) in $/u.test(before)
                ? WEBPACK_POSITION_AFTER_PATH_PATTERN.exec(afterPath)
                : null) ??
              (continues ? null : ROLLUP_POSITION_AFTER_PATH_PATTERN.exec(afterPath)) ??
              SPAN_AFTER_PATH_PATTERN.exec(afterPath) ??
              POSITION_BEFORE_MEMBER_PATTERN.exec(afterPath))
          )?.[1]
        : undefined;
    const candidate: TerminalLinkMatch = {
      kind,
      text: lineAfterPath === undefined ? text : `${text}:${lineAfterPath}`,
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
  String.raw`^(?:[\\/](?:(?<=\(\d+), (?=\d+\)${D_PASCAL_SEVERITY})|[^\s"'\x60<>])*)?`,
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

function jqErrorFile(line: string): { 0: string; index: number } | null {
  const end = line.search(JQ_LINE_SUFFIX_PATTERN);
  if (end < 0) return null;
  const head = line.slice(0, end);
  let run: RegExpExecArray | undefined;
  for (const match of head.matchAll(JQ_PATH_RUN_PATTERN)) run = match;
  if (run === undefined || run.index + run[0].length !== end) return null;
  // `jq: error: ` is followed by at least one character of message before ` at `.
  const minAt = "jq: error: x".length;
  const at =
    run.index - 6 >= minAt && JQ_DRIVE_PATTERN.test(head.slice(run.index - 6, run.index))
      ? run.index - 6
      : head.indexOf(" at ", Math.max(run.index, minAt));
  if (at < 0 || !JQ_FILE_PATTERN.test(head.slice(Math.max(at + 4, run.index)))) return null;
  return { 0: head.slice(at + 4), index: at + 4 };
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
  // A quoted name inside an indented line keeps its own link rather than one Go frame around it.
  const goFrame = continues || quoted.length > 0 ? undefined : GO_FRAME_PATTERN.exec(line)?.indices;
  const flawfinderFile = FLAWFINDER_LOCATION_PATTERN.exec(separatedLine);
  const cpplintFile = continues ? null : CPPLINT_LOCATION_PATTERN.exec(separatedLine);
  const docutilsFile = DOCUTILS_LOCATION_PATTERN.exec(separatedLine);
  const pydocstyleFile = continues ? null : PYDOCSTYLE_LOCATION_PATTERN.exec(separatedLine);
  const roffFile = ROFF_PREFIXES.some((prefix) => separatedLine.startsWith(prefix))
    ? ROFF_LOCATION_PATTERN.exec(separatedLine)
    : null;
  const swigFile = SWIG_LOCATION_PATTERN.exec(separatedLine);
  const ubsanFile = separatedLine.includes(": runtime error: ")
    ? UBSAN_LOCATION_PATTERN.exec(separatedLine)
    : null;
  const sanitizerFile = separatedLine.startsWith("SUMMARY: ")
    ? SANITIZER_SUMMARY_LOCATION_PATTERN.exec(separatedLine)
    : null;
  const hlintFile = separatedLine.includes("hs:")
    ? HLINT_LOCATION_PATTERN.exec(separatedLine)
    : null;
  const biomeFile = separatedLine.endsWith("━") ? BIOME_LOCATION_PATTERN.exec(separatedLine) : null;
  const rspecFile = separatedLine.startsWith("rspec ")
    ? RSPEC_RERUN_LOCATION_PATTERN.exec(separatedLine)
    : null;
  const m4File = separatedLine.startsWith("m4:") ? M4_LOCATION_PATTERN.exec(separatedLine) : null;
  const hadolintFile = HADOLINT_LOCATION_PATTERN.exec(separatedLine);
  const minitestFile =
    continues || !separatedLine.endsWith("]:")
      ? null
      : MINITEST_LOCATION_PATTERN.exec(separatedLine);
  const rakuFrame =
    continues || !separatedLine.includes(".raku") || !separatedLine.includes(" line ")
      ? null
      : RAKU_SPACED_FRAME_PATTERN.exec(separatedLine);
  const rakuSpacedFile = rakuFrame?.indices?.[1]
    ? { 0: rakuFrame[1] ?? "", index: rakuFrame.indices[1][0] }
    : null;
  const perlSpacedFile = separatedLine.includes(" line ")
    ? PERL_SPACED_LOCATION_PATTERN.exec(separatedLine)
    : null;
  const shellcheckFile =
    continues || !separatedLine.startsWith("In ") || !separatedLine.includes(" line ")
      ? null
      : SHELLCHECK_FILE_PATTERN.exec(separatedLine);
  const bibtexFile =
    continues || !separatedLine.includes("--line ")
      ? null
      : BIBTEX_FILE_PATTERN.exec(separatedLine.trimEnd());
  const kshSpacedFile =
    continues || !separatedLine.includes("]: ")
      ? null
      : KSH_SPACED_LOCATION_PATTERN.exec(separatedLine);
  const jshintFile =
    continues || !separatedLine.includes(": line ")
      ? null
      : JSHINT_FILE_PATTERN.exec(separatedLine);
  const prettierFile =
    continues || !separatedLine.startsWith("[error] ") || !separatedLine.includes(": SyntaxError: ")
      ? null
      : PRETTIER_SPACED_FILE_PATTERN.exec(separatedLine);
  const jqFile =
    continues || !separatedLine.startsWith("jq: error: ") ? null : jqErrorFile(separatedLine);
  const boxArrowFile =
    continues || !separatedLine.includes("┌─ ")
      ? null
      : BOX_ARROW_LOCATION_PATTERN.exec(separatedLine.trimEnd());
  const checkbashismsFile = separatedLine.startsWith("possible bashism in ")
    ? CHECKBASHISMS_FILE_PATTERN.exec(separatedLine)
    : null;
  const terraformFile =
    continues || !separatedLine.includes(" line ")
      ? null
      : TERRAFORM_FILE_PATTERN.exec(separatedLine);
  // A line cut off by the viewport does not show where its message ends.
  const dashScript = continues ? null : DASH_SCRIPT_NAME_PATTERN.exec(separatedLine);
  const groovyFile = continues ? null : GROOVY_FILE_PATTERN.exec(separatedLine);
  const pdbFrame = line.includes(".py") ? PDB_FRAME_PATTERN.exec(line) : null;
  const compilerLocation = TSC_SPACED_LOCATION_PATTERN.exec(line)?.indices?.[1];
  const luaLocation = line.includes(".lua:")
    ? LUA_SPACED_LOCATION_PATTERN.exec(line)?.indices?.[1]
    : undefined;
  const rustPanic = continues ? undefined : RUST_PANIC_LOCATION_PATTERN.exec(line)?.indices?.[1];
  const vitestFrame =
    continues || !line.includes("❯ ")
      ? undefined
      : VITEST_FRAME_LOCATION_PATTERN.exec(line)?.indices?.[1];
  const webpackModule = continues
    ? undefined
    : WEBPACK_SPACED_MODULE_PATTERN.exec(line)?.indices?.[1];
  const spaced =
    (compilerLocation
      ? { 0: line.slice(...compilerLocation), index: compilerLocation[0] }
      : null) ??
    (line.startsWith("Found ") || /^ *\d/u.test(line)
      ? TSC_SUMMARY_LOCATION_PATTERN.exec(line)
      : null) ??
    (line.includes(": line ") ? BASH_SPACED_SCRIPT_PATTERN.exec(line) : null) ??
    (luaLocation ? { 0: line.slice(...luaLocation), index: luaLocation[0] } : null) ??
    (webpackModule ? { 0: line.slice(...webpackModule), index: webpackModule[0] } : null) ??
    (rustPanic ? { 0: line.slice(...rustPanic), index: rustPanic[0] } : null) ??
    (vitestFrame ? { 0: line.slice(...vitestFrame), index: vitestFrame[0] } : null) ??
    // A header under a spaced terminal folder is already one link through that folder.
    (continues || (folder && /\s/u.test(folder) && line.startsWith(`${folder}/`))
      ? null
      : NODE_ERROR_HEADER_PATTERN.exec(line)) ??
    IVERILOG_SPACED_LOCATION_PATTERN.exec(line) ??
    CODESPELL_SPACED_LOCATION_PATTERN.exec(line) ??
    RUBOCOP_SPACED_LOCATION_PATTERN.exec(line) ??
    (line.includes(".py:") ? PYLINT_SPACED_LOCATION_PATTERN.exec(line) : null) ??
    (flawfinderFile?.[0].includes(" ") ? flawfinderFile : null) ??
    (cpplintFile?.[0].includes(" ") ? cpplintFile : null) ??
    (line.includes(" Violation: ") ? SWIFTLINT_SPACED_LOCATION_PATTERN.exec(line) : null) ??
    (docutilsFile?.[0].includes(" ") ? docutilsFile : null) ??
    (pydocstyleFile?.[0].includes(" ") ? pydocstyleFile : null) ??
    (roffFile?.[0].includes(" ") ? roffFile : null) ??
    (m4File?.[0].includes(" ") ? m4File : null) ??
    (swigFile?.[0].includes(" ") ? swigFile : null) ??
    (ubsanFile?.[0].includes(" ") ? ubsanFile : null) ??
    (sanitizerFile?.[0].includes(" ") ? sanitizerFile : null) ??
    (rspecFile?.[0].includes(" ") ? rspecFile : null) ??
    (hlintFile?.[0].includes(" ") ? hlintFile : null) ??
    (biomeFile?.[0].includes(" ") ? biomeFile : null) ??
    (continues ? null : C_TEST_SPACED_LOCATION_PATTERN.exec(line)) ??
    (hadolintFile?.[0].includes(" ") ? hadolintFile : null) ??
    (minitestFile?.[0].includes(" ") ? minitestFile : null) ??
    (rakuSpacedFile?.[0].includes(" ") ? rakuSpacedFile : null) ??
    (perlSpacedFile?.[0].includes(" ") ? perlSpacedFile : null) ??
    (shellcheckFile?.[0].includes(" ") ? shellcheckFile : null) ??
    (bibtexFile?.[0].includes(" ") ? bibtexFile : null) ??
    (kshSpacedFile?.[0].includes(" ") && !kshSpacedFile[0].includes("\\ ")
      ? kshSpacedFile
      : null) ??
    (jshintFile?.[0].includes(" ") ? jshintFile : null) ??
    (prettierFile?.[0].includes(" ") ? prettierFile : null) ??
    (jqFile?.[0].includes(" ") ? jqFile : null) ??
    (boxArrowFile?.[0].includes(" ") ? boxArrowFile : null) ??
    (checkbashismsFile?.[0].includes(" ") ? checkbashismsFile : null) ??
    (terraformFile?.[0].includes(" ") ? terraformFile : null) ??
    (groovyFile?.[0].includes(" ") ? groovyFile : null) ??
    (dashScript?.[0].includes(" ") ? dashScript : null) ??
    (pdbFrame?.[0].includes(" ") ? pdbFrame : null) ??
    (goFrame?.[1] ? { 0: line.slice(...goFrame[1]), index: goFrame[1][0] } : null);
  // Any space in a tsc, bash, Icarus Verilog, codespell, RuboCop, pylint, flawfinder, cpplint, Docutils,
  // pydocstyle, roff, m4, SWIG, Google Test, doctest, hadolint, checkbashisms, Terraform, Raku, Perl,
  // groovyc, dash, pdb, webpack or Node path or a Go frame may instead separate a build prefix or other
  // paths, so its bare paths stay fallbacks.
  const mayIncludeProse = (match: TerminalLinkMatch) =>
    match.start === spaced?.index || QUOTED_PROSE_PATTERN.test(match.text);
  const delimitedMatches = collectMatches(line, "path", spaced ? [spaced, ...quoted] : quoted, [
    ...promptMatches,
    ...urlMatches,
  ]).filter((match) => !mayIncludeProse(match) || isPath(match));
  const goConfigFile = GO_CONFIG_LOCATION_PATTERN.exec(separatedLine);
  const swiftFile =
    continues || !separatedLine.includes(", line ")
      ? null
      : SWIFT_ERROR_FILE_PATTERN.exec(separatedLine);
  const rakuFile =
    continues || !separatedLine.includes(".raku") || !separatedLine.includes(" line ")
      ? null
      : RAKU_FRAME_FILE_PATTERN.exec(separatedLine);
  const phpError = continues ? null : PHP_ERROR_PATTERN.exec(separatedLine);
  const phpFile = phpError?.indices?.[1]
    ? { 0: phpError[1] ?? "", index: phpError.indices[1][0] }
    : null;
  const folderPaths =
    folder !== undefined && /\s/u.test(folder)
      ? [...spacedFolderCandidates(line, separatedLine, folder)]
      : [];
  // A folder named like `Work in ` ends a PHP path early, so a folder path covering it wins.
  const phpInFolder = folderPaths.some(
    (path) =>
      phpFile !== null &&
      path.index <= phpFile.index &&
      path.index + path[0].length >= phpFile.index + phpFile[0].length,
  );
  const includeFile =
    continues ||
    !(
      separatedLine.startsWith("In file included from ") ||
      separatedLine.startsWith(`${" ".repeat(17)}from `)
    )
      ? null
      : INCLUDE_LOCATION_PATTERN.exec(separatedLine);
  const gdbFrameFile =
    continues || !separatedLine.includes(") at ")
      ? null
      : GDB_FRAME_LOCATION_PATTERN.exec(separatedLine);
  const valgrindFrame = continues ? null : VALGRIND_FRAME_LOCATION_PATTERN.exec(separatedLine);
  const valgrindFrameFile = valgrindFrame?.indices?.[1]
    ? { 0: valgrindFrame[1] ?? "", index: valgrindFrame.indices[1][0] }
    : null;
  const dExceptionFile =
    continues || !separatedLine.includes("@")
      ? null
      : D_EXCEPTION_LOCATION_PATTERN.exec(separatedLine);
  const arrowFile =
    continues || !separatedLine.includes("--> ")
      ? null
      : ARROW_LOCATION_PATTERN.exec(separatedLine);
  const sqlfluffFile =
    continues || !separatedLine.startsWith("== [")
      ? undefined
      : SQLFLUFF_FILE_PATTERN.exec(separatedLine)?.indices?.[1];
  const crystalFile =
    continues || !separatedLine.includes(" from ")
      ? null
      : CRYSTAL_LOCATION_PATTERN.exec(separatedLine);
  const psqlFile =
    continues || !separatedLine.startsWith("psql:")
      ? null
      : PSQL_LOCATION_PATTERN.exec(separatedLine);
  const xmllintFile = continues ? null : XMLLINT_LOCATION_PATTERN.exec(separatedLine);
  const xsltprocFile =
    separatedLine.startsWith("compilation error: file ") ||
    separatedLine.startsWith("runtime error: file ")
      ? XSLTPROC_FILE_PATTERN.exec(separatedLine)
      : null;
  const codespellFile = CODESPELL_LOCATION_PATTERN.exec(separatedLine);
  const cmakeFile =
    continues || !separatedLine.startsWith("CMake ")
      ? null
      : CMAKE_LOCATION_PATTERN.exec(separatedLine);
  const chktexFile = separatedLine.includes(" line ")
    ? CHKTEX_FILE_PATTERN.exec(separatedLine)
    : null;
  const cSourceFile = continues ? null : C_SOURCE_LOCATION_PATTERN.exec(separatedLine);
  const iverilogFile = IVERILOG_LOCATION_PATTERN.exec(separatedLine);
  const graphvizFile =
    continues || !separatedLine.startsWith("Error: ")
      ? null
      : GRAPHVIZ_FILE_PATTERN.exec(separatedLine);
  const octaveFile =
    continues || !separatedLine.startsWith("error: parse error near line ")
      ? null
      : OCTAVE_FILE_PATTERN.exec(separatedLine.trimEnd());
  const gitConfigFile =
    continues ||
    !(
      separatedLine.startsWith("fatal: bad config line ") ||
      separatedLine.startsWith("error: bad config line ")
    )
      ? null
      : // Trimmed so a long run of trailing spaces is not rescanned at every space.
        GIT_CONFIG_FILE_PATTERN.exec(separatedLine.trimEnd());
  const bareMatches = collectMatches(
    line,
    "path",
    [
      ...(goConfigFile ? [goConfigFile] : []),
      ...(dashScript && dashScript !== spaced ? [dashScript] : []),
      ...(swiftFile ? [swiftFile] : []),
      ...(rakuFile ? [rakuFile] : []),
      ...(phpFile && !phpInFolder ? [phpFile] : []),
      ...(includeFile ? [includeFile] : []),
      ...(gdbFrameFile ? [gdbFrameFile] : []),
      ...(valgrindFrameFile ? [valgrindFrameFile] : []),
      ...(dExceptionFile ? [dExceptionFile] : []),
      ...(arrowFile ? [arrowFile] : []),
      ...(sqlfluffFile ? [{ 0: line.slice(...sqlfluffFile), index: sqlfluffFile[0] }] : []),
      ...(crystalFile ? [crystalFile] : []),
      ...(psqlFile ? [psqlFile] : []),
      ...(xmllintFile ? [xmllintFile] : []),
      ...(xsltprocFile ? [xsltprocFile] : []),
      ...(hadolintFile && hadolintFile !== spaced ? [hadolintFile] : []),
      ...(minitestFile && minitestFile !== spaced ? [minitestFile] : []),
      ...(codespellFile ? [codespellFile] : []),
      ...(roffFile && roffFile !== spaced ? [roffFile] : []),
      ...(m4File && m4File !== spaced ? [m4File] : []),
      ...(terraformFile && terraformFile !== spaced ? [terraformFile] : []),
      ...(cmakeFile ? [cmakeFile] : []),
      ...(chktexFile ? [chktexFile] : []),
      ...(cpplintFile && cpplintFile !== spaced ? [cpplintFile] : []),
      ...(cSourceFile ? [cSourceFile] : []),
      ...(pydocstyleFile && pydocstyleFile !== spaced ? [pydocstyleFile] : []),
      ...(docutilsFile && docutilsFile !== spaced ? [docutilsFile] : []),
      ...(checkbashismsFile && checkbashismsFile !== spaced ? [checkbashismsFile] : []),
      ...(flawfinderFile && flawfinderFile !== spaced ? [flawfinderFile] : []),
      ...(iverilogFile ? [iverilogFile] : []),
      ...(graphvizFile ? [graphvizFile] : []),
      ...(swigFile && swigFile !== spaced ? [swigFile] : []),
      ...(octaveFile ? [octaveFile] : []),
      ...(bibtexFile && !bibtexFile[0].includes(" ") ? [bibtexFile] : []),
      ...(groovyFile && groovyFile !== spaced ? [groovyFile] : []),
      ...(gitConfigFile ? [gitConfigFile] : []),
      ...folderPaths,
      ...separatedLine.matchAll(FILE_PATH_PATTERN),
    ],
    [...promptMatches, ...urlMatches],
    continues,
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
