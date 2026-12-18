import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { describe, expect, it } from "vite-plus/test";

import {
  collectWrappedTerminalLinkLine,
  extractTerminalLinks,
  isTerminalUrl,
  resolveTerminalLinkTarget,
  type TerminalBufferLineLike,
} from "./terminal-links";

function createBufferLine(text: string, isWrapped = false): TerminalBufferLineLike {
  return {
    isWrapped,
    translateToString: (trimRight = false) => (trimRight ? text.replace(/\s+$/u, "") : text),
  };
}

describe("extractTerminalLinks", () => {
  it.each([
    String.raw`C:\dev\ai-test\dir 1`,
    String.raw`C:\dev\ai-test\dir 1\test`,
    "C:\\",
    String.raw`\\server\my share\dir 1`,
    "/home/Jane Doe/project",
    String.raw`C:\dev\folder (draft)\name!`,
  ])("keeps the full PowerShell prompt path %s in one link", (path) => {
    expect(extractTerminalLinks(`PS ${path}> `)).toEqual([
      { kind: "path", text: path, start: 3, end: 3 + path.length },
    ]);
  });

  it("keeps links in a command separate from the PowerShell prompt path", () => {
    const path = String.raw`C:\dev\dir 1\test`;
    const prompt = `PS ${path}> `;
    const url = "https://example.com";
    expect(extractTerminalLinks(`${prompt}echo ${url}`)).toEqual([
      { kind: "path", text: path, start: 3, end: 3 + path.length },
      { kind: "url", text: url, start: prompt.length + 5, end: prompt.length + 5 + url.length },
    ]);
  });

  it("does not extend ordinary output paths through trailing prose", () => {
    const path = String.raw`C:\dev\project`;
    expect(extractTerminalLinks(`see ${path} for details`)).toEqual([
      { kind: "path", text: path, start: 4, end: 4 + path.length },
    ]);
  });

  it.each([
    String.raw`src\index.ts:12`,
    String.raw`.\src\index.ts:12:7`,
    String.raw`..\src\index.ts:12`,
    String.raw`C:\Users\Jane\project\index.ts:12`,
    String.raw`\\server\share\index.ts:12`,
  ])("finds Windows path %s", (text) => {
    const line = `error at ${text}: failed`;
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start: 9, end: 9 + text.length },
    ]);
  });

  it.each(['"', "'", "`"])("finds paths containing spaces enclosed in %s", (quote) => {
    const text = String.raw`C:\Users\Jane Doe\project\index.ts:12:7`;
    expect(extractTerminalLinks(`see ${quote}${text}${quote}.`)).toEqual([
      { kind: "path", text, start: 5, end: 5 + text.length },
    ]);
    const atText = "src/my contact@support.vue:12:3";
    expect(extractTerminalLinks(`see ${quote}${atText}${quote}.`)).toEqual([
      { kind: "path", text: atText, start: 5, end: 5 + atText.length },
    ]);
  });

  it.each([
    String.raw`src\my folder\index.ts`,
    "./my folder/index.ts",
    "/home/Jane Doe/index.ts",
    "/home/Jane Doe/file)",
    String.raw`\\server\my share\index.ts`,
  ])("keeps positions outside quotes on %s", (path) => {
    expect(extractTerminalLinks(`"${path}":12:7: error`)).toEqual([
      { kind: "path", text: `${path}:12:7`, start: 1, end: path.length + 7 },
    ]);
  });

  it.each([
    ["/Users/jane/My App", "/Users/jane/My App/src/index.ts:12:7"],
    [String.raw`C:\Users\Jane Doe\app`, String.raw`C:\Users\Jane Doe\app\src\index.ts:12`],
    [String.raw`C:\Work\My App`, "C:/Work/My App/src/index.ts:12"],
    ["/Users/jane/My [App](v1)", "/Users/jane/My [App](v1)/src/index.ts:12"],
    ["/Users/jane/My App", "/Users/jane/My App/src/foo[bar](baz).ts"],
    ["/Users/jane/My App", "/Users/jane/My App/src/foo](baz).ts"],
  ])(
    "finds an unquoted path under the terminal's folder %s, whose name has a space",
    (folder, text) => {
      for (const line of [
        text,
        `    at run (${text})`,
        `error at ${text}: failed`,
        `**${text}**`,
        `${text}。次へ`,
      ]) {
        const start = line.indexOf(text);
        expect(extractTerminalLinks(line, folder)).toEqual([
          { kind: "path", text, start, end: start + text.length },
        ]);
      }
    },
  );

  it("ends a path under the terminal's spaced folder at a Markdown link destination", () => {
    expect(
      extractTerminalLinks(
        "[see /Users/jane/My App/src/index.ts](https://example.com)",
        "/Users/jane/My App",
      ),
    ).toEqual([
      { kind: "path", text: "/Users/jane/My App/src/index.ts", start: 5, end: 36 },
      { kind: "url", text: "https://example.com", start: 38, end: 57 },
    ]);
  });

  it("does not read a sibling folder as the terminal's folder", () => {
    expect(
      extractTerminalLinks("/Users/jane/My Apps/a.ts", "/Users/jane/My App").map(
        (link) => link.text,
      ),
    ).toEqual(["/Users/jane/My", "Apps/a.ts"]);
  });

  it.each([
    'error: "something went wrong"',
    'error: "something went wrong."',
    "see README.md, Node.js v22 on 127.0.0.1:3000",
    "  notes.txt 3:10  saved",
    "README.md(42,7): see details",
    "main.cs(42,7): error CS1002: expected semicolon",
    "Connecting to api.example.com:443...",
    "dial tcp: lookup db.internal:5432: no such host",
    "redis.local:6379> PING",
    "postgres@db.internal:5432",
  ])("does not treat prose or unsupported locations as a path: %s", (line) => {
    expect(extractTerminalLinks(line)).toEqual([]);
  });

  it("keeps quoted paths and URLs separate without duplicate partial paths", () => {
    const path = String.raw`C:\Jane Doe\index.ts:12`;
    const url = "https://example.com/docs";
    const line = `"${path}" ${url} src/index.ts`;
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text: path, start: 1, end: 1 + path.length },
      { kind: "url", text: url, start: path.length + 3, end: path.length + 3 + url.length },
      { kind: "path", text: "src/index.ts", start: line.length - 12, end: line.length },
    ]);
  });

  it("classifies uppercase schemes as URLs at activation time too", () => {
    expect(isTerminalUrl("HTTPS://example.com/docs")).toBe(true);
    expect(isTerminalUrl("Http://example.com")).toBe(true);
    expect(isTerminalUrl("src/components/main.ts")).toBe(false);
    expect(isTerminalUrl("httpsdocs/readme.md")).toBe(false);
  });

  it("trims trailing punctuation from links", () => {
    const line = "(https://example.com/docs), ./src/main.ts:12.";
    expect(extractTerminalLinks(line)).toEqual([
      {
        kind: "url",
        text: "https://example.com/docs",
        start: 1,
        end: 25,
      },
      {
        kind: "path",
        text: "./src/main.ts:12",
        start: 28,
        end: 44,
      },
    ]);
  });

  it.each([
    ["https://example.com/a(b)c)", "https://example.com/a(b)c"],
    ["https://example.com/(docs)", "https://example.com/(docs)"],
    ["https://example.com/wiki/Dune_(2021)", "https://example.com/wiki/Dune_(2021)"],
    ["https://example.com/docs)}])", "https://example.com/docs"],
    ["https://example.com/docs):", "https://example.com/docs"],
    ["/tmp/a[b]c]", "/tmp/a[b]c"],
    ["/tmp/docs)}])", "/tmp/docs"],
    ["/tmp/docs):", "/tmp/docs"],
    ["/(60)", "/(60)"],
    ["/tmp/:[60]", "/tmp/:[60]"],
    ["https://example.com/docs。", "https://example.com/docs"],
    ["/tmp/a.txt:12，然后", "/tmp/a.txt:12"],
    ["https://example.com/文档。", "https://example.com/文档。"],
  ])("trims only unbalanced closing delimiters from %s", (raw, text) => {
    expect(extractTerminalLinks(`see ${raw}`)).toEqual([
      { kind: isTerminalUrl(text) ? "url" : "path", text, start: 4, end: 4 + text.length },
    ]);
  });

  it.each([
    ["See “https://example.com/docs” for details", "https://example.com/docs"],
    ["see ‘/tmp/dir/notes.md’ now", "/tmp/dir/notes.md"],
    ["voir «https://example.com/docs» ici", "https://example.com/docs"],
    ["More at https://example.com/docs… soon", "https://example.com/docs"],
  ])("ends a link at a typographic quote or ellipsis in %j", (line, text) => {
    expect(extractTerminalLinks(line).map((link) => link.text)).toEqual([text]);
  });

  it.each([
    ["Edited /tmp/dir/a.ts—the handler", "/tmp/dir/a.ts—the", "/tmp/dir/a.ts"],
    ["Edited ./src/a.ts–then ran tests", "./src/a.ts–then", "./src/a.ts"],
    ["Failed at /tmp/dir/a.ts:12:5—see above", "/tmp/dir/a.ts:12:5—see", "/tmp/dir/a.ts:12:5"],
  ])("reads a path that runs into a dash in %j without the dash", (line, text, fallback) => {
    expect(extractTerminalLinks(line)).toMatchObject([
      { kind: "path", text, fallback: { text: fallback } },
    ]);
  });

  it("keeps a dash inside a file or folder name", () => {
    expect(
      extractTerminalLinks("open /tmp/draft—final.md and /tmp/a—b/c.ts").map((link) => [
        link.text,
        link.fallback,
      ]),
    ).toEqual([
      ["/tmp/draft—final.md", undefined],
      ["/tmp/a—b/c.ts", undefined],
    ]);
  });

  it.each([
    ["see ~/Docs/Theo’s/plan.md:3", "~/Docs/Theo’s/plan.md:3"],
    ["See “https://example.com/Theo’s-page” here", "https://example.com/Theo’s-page"],
    ["see docs/team’s-notes.md:3", "docs/team’s-notes.md:3"],
    ["team’s.sh: line 3: foo: command not found", "team’s.sh:3"],
    ["'team’s plan.md'  readme.md", "team’s plan.md"],
    ["'team’s notes/plan.md'", "team’s notes/plan.md"],
  ])("keeps a word-internal apostrophe in %j", (line, text) => {
    expect(extractTerminalLinks(line).map((link) => link.text)).toEqual([text]);
  });

  it.each([
    ["docs/گزارش‌ها.md:3: TODO", "docs/گزارش‌ها.md:3"],
    ["می‌خواهم.sh: line 3: foo: command not found", "می‌خواهم.sh:3"],
    ["'گزارش‌ها نهایی.md'  readme.md", "گزارش‌ها نهایی.md"],
  ])("keeps a zero width non-joiner inside a word in %j", (line, text) => {
    expect(extractTerminalLinks(line).map((link) => link.text)).toEqual([text]);
  });

  it("opens the file of a JSHint error at its line", () => {
    const line = "bad.js: line 1, col 10, Missing semicolon.";
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text: "bad.js:1", start: 0, end: "bad.js".length },
    ]);
  });

  it.each([
    ['│   on main.tf line 5, in resource "null_resource" "x":', "main.tf", "main.tf:5"],
    ['  on broken.tf line 1, in resource "null_resource" "y":', "broken.tf", "broken.tf:1"],
    ["  on vars.tf line 12:", "vars.tf", "vars.tf:12"],
  ])("opens the root module file of the Terraform error %j at its line", (line, path, text) => {
    const start = line.indexOf(path);
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start, end: start + path.length },
    ]);
  });

  it.each([
    ["Makefile:2: *** missing separator.  Stop.", "Makefile:2"],
    ["GNUmakefile:14: *** recipe commences before first target.  Stop.", "GNUmakefile:14"],
    ["rules.mk:7: *** unterminated variable reference.  Stop.", "rules.mk:7"],
  ])("opens the makefile of the GNU Make error %j at its line", (line, text) => {
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start: 0, end: text.length },
    ]);
  });

  it.each([
    ["make: *** [Makefile:2: all] Error 1", "Makefile:2"],
    ["make: [Makefile:2: all] Error 1 (ignored)", "Makefile:2"],
  ])("opens the makefile of the GNU Make recipe failure %j at its line", (line, text) => {
    const start = line.indexOf(text);
    expect(extractTerminalLinks(line).filter((match) => match.start === start)).toEqual([
      { kind: "path", text, start, end: start + text.length },
    ]);
  });

  it.each([
    ["In deploy.sh line 3:", "deploy.sh", "deploy.sh:3"],
    ["In install.bash line 12:", "install.bash", "install.bash:12"],
  ])("opens the file of the ShellCheck finding %j at its line", (line, path, text) => {
    const start = line.indexOf(path);
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start, end: start + path.length },
    ]);
  });

  it.each([
    ["Died at app.pl line 3.", "app.pl", "app.pl:3"],
    [
      "Can't call method on undefined value at Helper.pm line 12, <STDIN> line 1.",
      "Helper.pm",
      "Helper.pm:12",
    ],
  ])("opens the file of the Perl diagnostic %j at its line", (line, path, text) => {
    const start = line.indexOf(path);
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start, end: start + path.length },
    ]);
  });

  it.each([
    [
      'Parse error: syntax error, unexpected end of file, expecting "," or ";" in bad.php on line 3',
      "bad.php",
      "bad.php:3",
    ],
    [
      "PHP Parse error:  syntax error, unexpected end of file in index.php on line 12",
      "index.php",
      "index.php:12",
    ],
    ["Errors parsing bad.php", "bad.php", null],
  ])("opens the file of the php -l error %j at its line", (line, path, text) => {
    const start = line.indexOf(path);
    expect(extractTerminalLinks(line)).toEqual(
      text ? [{ kind: "path", text, start, end: start + path.length }] : [],
    );
  });

  it("leaves a php -l error cut off by the viewport unlinked", () => {
    expect(
      extractTerminalLinks(
        "PHP Parse error:  syntax error in index.php on line 12",
        undefined,
        true,
      ),
    ).toEqual([]);
  });

  it.each([
    ["app: main.c:12: main: Assertion `x > 0' failed.", "main.c:12"],
    ["app: vec.cpp:40: int Vec::at(int): Assertion `i < size' failed.", "vec.cpp:40"],
  ])("opens the source file of the failed assert %j at its line", (line, text) => {
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start: 5, end: 5 + text.length },
    ]);
  });

  it("leaves a bare name before text that is not a failed assert unlinked", () => {
    expect(extractTerminalLinks("see main.c:12: for details")).toEqual([]);
  });

  it.each([
    ["In file included from main.c:1:", "main.c:1", 22],
    ["In file included from b.h:1,", "b.h:1", 22],
    ["                 from main.c:1:", "main.c:1", 22],
  ])("opens the including file of the gcc or clang line %j at its line", (line, text, start) => {
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start, end: start + text.length },
    ]);
  });

  it("leaves a bare name after a from that is not an include chain unlinked", () => {
    expect(extractTerminalLinks("copied from notes.md:3,")).toEqual([]);
  });

  it("leaves an include chain location unlinked on a row the viewport cuts off", () => {
    expect(extractTerminalLinks("In file included from notes.md:3,", undefined, true)).toEqual([]);
  });

  it("opens the source of a gdb frame at its line", () => {
    expect(extractTerminalLinks("#1  0x0000555555555154 in main () at m.c:6")).toEqual([
      { kind: "path", text: "m.c:6", start: 37, end: 42 },
    ]);
  });

  it("leaves a bare name after an at that is not a gdb frame unlinked", () => {
    expect(extractTerminalLinks("failed at notes.md:3")).toEqual([]);
  });

  it("opens the script of a GNU sed error at its line", () => {
    expect(extractTerminalLinks("sed: file fix.sed line 2: unterminated `s' command")).toEqual([
      { kind: "path", text: "fix.sed:2", start: 10, end: 17 },
    ]);
  });

  it.each([
    ['gawk: prog.awk:3:   print "x', "prog.awk:3", "prog.awk:3"],
    ['mawk: prog.awk: line 3: runaway string constant "x ...', "prog.awk", "prog.awk:3"],
  ])("opens the program of the awk error %j at its line", (line, path, text) => {
    const start = line.indexOf(path);
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start, end: start + path.length },
    ]);
  });

  it("links nothing in an awk error about an inline program", () => {
    expect(extractTerminalLinks('gawk: cmd. line:1: BEGIN { print "x }')).toEqual([]);
  });

  it("opens the script of a psql error at its line", () => {
    expect(extractTerminalLinks('psql:bad.sql:2: ERROR:  syntax error at or near "selec"')).toEqual(
      [{ kind: "path", text: "bad.sql:2", start: 5, end: 14 }],
    );
  });

  it("leaves a psql location unlinked on a row the viewport cuts off", () => {
    expect(extractTerminalLinks("psql:bad.sql:2: ERROR:", undefined, true)).toEqual([]);
  });

  it.each([
    ["bad.xml:3: parser error : Opening and ending tag mismatch: b line 2 and a", "bad.xml:3"],
    [
      "ok.xml:2: element b: Schemas validity error : Element 'b': This element is not expected. Expected is ( c ).",
      "ok.xml:2",
    ],
  ])("opens the document of the xmllint error %j at its line", (line, text) => {
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start: 0, end: text.length },
    ]);
  });

  it("leaves an xmllint location unlinked on a row the viewport cuts off", () => {
    expect(extractTerminalLinks("bad.xml:3: parser error : x", undefined, true)).toEqual([]);
  });

  it.each([
    [
      "Dockerfile:2 DL3014 warning: Use the `-y` switch to avoid manual input `apt-get -y install <package>`",
      "Dockerfile:2",
    ],
    ["Containerfile:3 SC2046 warning: Quote this to prevent word splitting.", "Containerfile:3"],
  ])("opens the Dockerfile of the hadolint rule %j at its line", (line, text) => {
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start: 0, end: text.length },
    ]);
  });

  it("opens the file of a codespell typo at its line", () => {
    expect(extractTerminalLinks("README.md:1: teh ==> the")).toEqual([
      { kind: "path", text: "README.md:1", start: 0, end: 11 },
    ]);
  });

  it("links nothing for hadolint's standard input", () => {
    expect(extractTerminalLinks("-:2 DL3008 warning: Pin versions in apt get install.")).toEqual(
      [],
    );
  });

  it("links nothing for a codespell typo on standard input", () => {
    expect(extractTerminalLinks("-:1: teh ==> the")).toEqual([]);
  });

  it.each([
    ["troff:ls.1:3: warning: macro 'foo' not defined", "ls.1:3"],
    ["troff: ls.1:4: warning: can't find font 'Q'", "ls.1:4"],
    ["tbl:table.ms:4: error: premature end of file", "table.ms:4"],
    ["mandoc: ls.1:3:2: ERROR: skipping unknown macro: .foo bar", "ls.1:3:2"],
  ])("opens the document of the roff diagnostic %j at its line", (line, text) => {
    const start = line.indexOf(text);
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start, end: start + text.length },
    ]);
  });

  it("links nothing for a troff warning on standard input", () => {
    expect(
      extractTerminalLinks("troff:<standard input>:3: warning: macro 'foo' not defined"),
    ).toEqual([]);
  });

  it.each([
    [
      "Warning 26 in doc.tex line 3: You ought to remove spaces in front of punctuation.",
      "doc.tex",
    ],
    ["Error 26 in doc.tex line 3: You ought to remove spaces in front of punctuation.", "doc.tex"],
    ["Message 46 in doc.tex line 3: Use \\( ... \\) instead of $ ... $.", "doc.tex"],
  ])("opens the LaTeX file of the ChkTeX message %j at its line", (line, path) => {
    const row = /line (\d+)/u.exec(line)?.[1];
    expect(extractTerminalLinks(line)).toEqual([
      {
        kind: "path",
        text: `${path}:${row}`,
        start: line.indexOf(path),
        end: line.indexOf(path) + path.length,
      },
    ]);
  });

  it.each([
    ["bad.cc:1:  Missing space after ,  [whitespace/comma] [3]", "bad.cc:1"],
    ["bad.cc:1: warning: Missing space after ,  [whitespace/comma] [3]", "bad.cc:1"],
  ])("opens the file of the cpplint error %j at its line", (line, text) => {
    expect(extractTerminalLinks(line)).toContainEqual({
      kind: "path",
      text,
      start: 0,
      end: text.length,
    });
  });

  it("links no file for a cpplint error on standard input", () => {
    const line = "-:1:  Missing space after ,  [whitespace/comma] [3]";
    expect(extractTerminalLinks(line).filter((match) => match.start === 0)).toEqual([]);
  });

  it.each([
    [
      "README.rst:4: (WARNING/2) Inline interpreted text or phrase reference start-string without end-string.",
      "README.rst:4",
    ],
    [
      'notes.txt:3: (ERROR/3) Content block expected for the "note" directive; none found.',
      "notes.txt:3",
    ],
  ])("opens the file of the Docutils message %j at its line", (line, text) => {
    expect(extractTerminalLinks(line)).toContainEqual({
      kind: "path",
      text,
      start: 0,
      end: text.length,
    });
  });

  it.each([
    ["README.rst:4: D001 Line too long", "README.rst:4"],
    ["notes.txt:5: D005 No newline at end of file", "notes.txt:5"],
  ])("opens the file of the doc8 error %j at its line", (line, text) => {
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start: 0, end: text.length },
    ]);
  });

  it.each([
    ["possible bashism in build.sh line 3 (exponentiation is not POSIX):", "build.sh"],
    ["possible bashism in postinst line 3 (exponentiation is not POSIX):", "postinst"],
  ])("opens the script of the checkbashisms warning %j at its line", (line, path) => {
    const start = line.indexOf(path);
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text: `${path}:3`, start, end: start + path.length },
    ]);
  });

  it("opens the source file of a flawfinder hit at its line", () => {
    expect(extractTerminalLinks("bad.c:2:  [5] (buffer) gets:")).toEqual([
      { kind: "path", text: "bad.c:2", start: 0, end: 7 },
    ]);
  });

  it("leaves a bare name before other text after a line number unlinked", () => {
    expect(extractTerminalLinks("notes.md:3: parser error in the plan")).toEqual([]);
  });

  it.each([
    ["test_app.py:12: AssertionError", "test_app.py:12"],
    ['app.py:12: error: Name "x" is not defined  [name-defined]', "app.py:12"],
    ["app.py:12: DeprecationWarning: datetime.utcnow() is deprecated", "app.py:12"],
    ["stubs.pyi:3: note: Revealed type", "stubs.pyi:3"],
  ])("opens the Python file in %j at its line", (line, text) => {
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start: 0, end: text.length },
    ]);
  });

  it("leaves a Python file name without a line message unlinked", () => {
    expect(extractTerminalLinks("see app.py:12 for details")).toEqual([]);
  });

  it.each([
    ["    math_test.go:12: Add(1, 2) = 4; want 3", "math_test.go:12"],
    ["10:00:00 main.go:12: listening on :8080", "main.go:12"],
    ["go.mod:4: unknown directive: bogus", "go.mod:4"],
    ["go.work:2: unknown directive: bogus", "go.work:2"],
  ])("opens the Go file in %j at its line", (line, text) => {
    const start = line.indexOf(text);
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start, end: start + text.length },
    ]);
  });

  it("leaves a Go file name without a line message unlinked", () => {
    expect(extractTerminalLinks("see main.go:12 for details")).toEqual([]);
    expect(extractTerminalLinks("see go.mod:4 for details")).toEqual([]);
  });

  it.each([
    ['fr.po:8: keyword "msgi" unknown', "fr.po:8"],
    ["messages.pot:8: duplicate message definition...", "messages.pot:8"],
  ])("opens the gettext catalog in %j at its line", (line, text) => {
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start: 0, end: text.length },
    ]);
  });

  it("leaves a gettext catalog name without a line message unlinked", () => {
    expect(extractTerminalLinks("see fr.po:8 for details")).toEqual([]);
  });

  it.each([
    [
      'README.md:3 error MD022/blanks-around-headings Headings should be surrounded by blank lines [Expected: 1; Actual: 0; Above] [Context: "## H"]',
      "README.md:3",
    ],
    [
      'guide.markdown:1 MD041/first-line-heading/first-line-h1 First line in a file should be a top-level heading [Context: "Text"]',
      "guide.markdown:1",
    ],
    ["bad.md:3: MD001 Header levels should only increment by one level at a time", "bad.md:3"],
  ])("opens the Markdown file in markdownlint's %j at its line", (line, text) => {
    expect(extractTerminalLinks(line)[0]).toEqual({
      kind: "path",
      text,
      start: 0,
      end: text.length,
    });
  });

  it("leaves a Markdown file name without a markdownlint rule unlinked", () => {
    expect(extractTerminalLinks("see README.md:3 error in the docs")).toEqual([]);
  });

  it.each([
    ["lua: main.lua:12: attempt to call a nil value (global 'foo')", "main.lua:12"],
    ["\tmain.lua:12: in main chunk", "main.lua:12"],
  ])("opens the Lua file in %j at its line", (line, text) => {
    const start = line.indexOf(text);
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start, end: start + text.length },
    ]);
  });

  it.each([
    ["Main.hx:3: characters 5-8 : Unknown identifier : foo", "Main.hx:3"],
    ["Main.hx:5: hello", "Main.hx:5"],
  ])("opens the Haxe file in %j at its line", (line, text) => {
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start: 0, end: text.length },
    ]);
  });

  it.each([
    ["deploy.sh:2: command not found: foo_missing_cmd", "deploy.sh:2"],
    ["build.zsh:2: parse error near `\\n'", "build.zsh:2"],
    ["setup.bash:2: command not found: foo_missing_cmd", "setup.bash:2"],
  ])("opens the zsh script in %j at its line", (line, text) => {
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start: 0, end: text.length },
    ]);
  });

  it.each([
    ["scanner.l:2: unrecognized rule", "scanner.l:2"],
    ["lexer.ll:3: undefined definition {nodef}", "lexer.ll:3"],
  ])("opens the flex scanner in %j at its line", (line, text) => {
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start: 0, end: text.length },
    ]);
  });

  it.each([
    ["configure.ac:12: error: possibly undefined macro: AC_FOO", "configure.ac:12"],
    ["Makefile.am:3: error: 'foo_SOURCES' is used but 'foo' is undefined", "Makefile.am:3"],
    ["m4:macros.m4:5: Warning: too many arguments to builtin `len'", "macros.m4:5"],
    ["hello.cob:5: error: syntax error, unexpected Identifier", "hello.cob:5"],
    ["PAYROLL.CBL:12: warning: line not terminated by a newline", "PAYROLL.CBL:12"],
  ])("opens the Autotools or COBOL file in %j at its line", (line, text) => {
    const start = line.indexOf(text);
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start, end: start + text.length },
    ]);
  });

  it("opens the Java file in a javac diagnostic at its line", () => {
    expect(
      extractTerminalLinks(
        "Main.java:3: error: incompatible types: String cannot be converted to int",
      ),
    ).toEqual([{ kind: "path", text: "Main.java:3", start: 0, end: 11 }]);
  });

  it("leaves a Java file name without a line message unlinked", () => {
    expect(extractTerminalLinks("see Main.java:3 for details")).toEqual([]);
  });

  it.each([
    ["app.rb:12:in 'Object#greet': undefined local variable or method 'x'", "app.rb:12"],
    ["\tfrom deploy.rake:3:in 'block in <top (required)>'", "deploy.rake:3"],
    ["app.rb:12: warning: assigned but unused variable - x", "app.rb:12"],
  ])("opens the Ruby file in %j at its line", (line, text) => {
    const start = line.indexOf(text);
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start, end: start + text.length },
    ]);
  });

  it.each(["/home/me/game/main.odin", String.raw`C:\game\main.odin`])(
    "falls back to the line and column of the Odin error in %s",
    (path) => {
      const text = `${path}(12:5)`;
      expect(extractTerminalLinks(`${text} Error: Undeclared name: x`)).toEqual([
        {
          kind: "path",
          text,
          start: 0,
          end: text.length,
          fallback: { text: `${path}:12:5`, end: text.length },
        },
      ]);
    },
  );

  it.each([
    "Makefile:2: warning: overriding recipe",
    "see Makefile:2: *** missing separator",
    "make[1]: *** [Makefile:2: all] Error 1",
  ])("leaves the makefile in %j unlinked", (line) => {
    expect(extractTerminalLinks(line)).toEqual([]);
  });

  it.each([
    "│   on my main.tf line 5, in resource",
    "In my deploy.sh line 3:",
    "  In deploy.sh line 3:",
    "In notes.md line 4, the heading changed",
    "I fixed a typo in notes.md on line 4",
    "Parse error: syntax error in my file.php on line 3",
    "  on main.tf for details",
    "  depends on main.tf line 5, in resource",
    "see main.c, line 10.",
    "Assertion failed: file main.c, line 10 of 20",
  ])("leaves the bare name in %j unlinked", (line) => {
    expect(extractTerminalLinks(line)).toEqual([]);
  });

  it.each([
    ["Theo's notes.md", `cat: "Theo's notes.md": No such file or directory`],
    ["Theo's docs/plan.md", `open "Theo's docs/plan.md"`],
  ])("finds the double-quoted path %j whose name has an apostrophe", (text, line) => {
    const start = line.indexOf(text);
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start, end: start + text.length },
    ]);
  });

  it.each([
    ["'Report (1).pdf'  notes.md", ["Report (1).pdf"]],
    ["ls: cannot access 'notes [draft].md': No such file or directory", ["notes [draft].md"]],
    ['  File "my script (1).py", line 3, in <module>', ["my script (1).py:3"]],
    ['echo "see (src/a.ts:1:2)"', ["src/a.ts:1:2"]],
    ["'Project (1)/notes.md'", ["Project (1)/notes.md"]],
    ["cat: 'notes [draft]/plan.md': No such file or directory", ["notes [draft]/plan.md"]],
    ["'app (1).test.ts'  'types [draft].d.ts'", ["app (1).test.ts", "types [draft].d.ts"]],
  ])("keeps a bracketed copy suffix in the quoted name of %j", (line, texts) => {
    expect(extractTerminalLinks(line).map((link) => link.text)).toEqual(texts);
  });

  it.each([
    ["'Smith, John.pdf'  notes.md", [["Smith, John.pdf", []]]],
    ['  File "Launch plan, v2!.py", line 3, in <module>', [["Launch plan, v2!.py:3", []]]],
    ["'Q&A notes/file.md'", [["Q&A notes/file.md", ["notes/file.md"]]]],
    [
      'raise ValueError("Bad config, config/app.yaml:12 and src/a.ts")',
      [["Bad config, config/app.yaml:12 and src/a.ts", ["config/app.yaml:12", "src/a.ts"]]],
    ],
    ['sh -c "cd app && ./run.sh"', [["cd app && ./run.sh", ["./run.sh"]]]],
    [
      'echo "Bad config, a/b redis://host/0 src/a.ts"',
      [
        ["a/b", []],
        ["src/a.ts", []],
      ],
    ],
  ])(
    "keeps a comma, ampersand or exclamation mark in the quoted name of %j and offers the paths inside it",
    (line, links) => {
      expect(
        extractTerminalLinks(line).map((link) => [
          link.text,
          (link.inner ?? []).map((inner) => inner.text),
        ]),
      ).toEqual(links);
    },
  );

  it("finds no path in the tail of a scheme URL with an apostrophe", () => {
    expect(extractTerminalLinks("at s3://bucket/Theo’s/key")).toEqual([]);
  });

  it.each([
    ["src/lib.rs:/// Returns the sum", { text: "src/lib.rs", end: 10 }],
    ["src/a.js://TODO: fix", { text: "src/a.js", end: 8 }],
    ["src/my_lib.rs:/// Returns the sum", { text: "src/my_lib.rs", end: 13 }],
    [
      "./src/lib.rs:/// Returns the sum",
      { text: "./src/lib.rs:///", end: 16, fallback: { text: "./src/lib.rs", end: 12 } },
    ],
    [
      "/repo/src/main.rs://! Crate docs",
      { text: "/repo/src/main.rs://", end: 20, fallback: { text: "/repo/src/main.rs", end: 17 } },
    ],
  ])("links the file of the grep match %s whose comment has no space", (line, link) => {
    expect(extractTerminalLinks(line)[0]).toEqual({ kind: "path", start: 0, ...link });
  });

  it.each([
    ["[(https://example.com/docs).]", "https://example.com/docs"],
    ["(note: (./src/app.ts).)", "./src/app.ts"],
    ["[https://example.com/a)b(c).]", "https://example.com/a)b(c)"],
  ])("trims nested closing delimiters around sentence punctuation from %s", (raw, text) => {
    const line = `see ${raw}`;
    const start = line.indexOf(text);
    expect(extractTerminalLinks(line)).toEqual([
      { kind: isTerminalUrl(text) ? "url" : "path", text, start, end: start + text.length },
    ]);
  });

  it("finds separate URLs in a Markdown label and destination", () => {
    const label = "https://example.com/?q[0]=1";
    const destination = "https://example.com/wiki/Foo_(bar)";
    const line = `[see ${label}](${destination})`;
    const destinationStart = 7 + label.length;
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "url", text: label, start: 5, end: 5 + label.length },
      { kind: "url", text: destination, start: destinationStart, end: line.length - 1 },
    ]);
  });

  it("finds a local Markdown destination after a URL label", () => {
    expect(extractTerminalLinks("[https://example.com](./src/main.ts:12)")).toEqual([
      { kind: "url", text: "https://example.com", start: 1, end: 20 },
      { kind: "path", text: "./src/main.ts:12", start: 22, end: 38 },
    ]);
  });

  it.each([
    ["    at main (", "/tmp/Hello World/main.cjs:2:9", ")", "/tmp/Hello World/main.cjs:2:9"],
    ["    at ", "file:///tmp/what's-new/main.mjs:2:9", "", "file:///tmp/what's-new/main.mjs#L2C9"],
    ["    at main (", "file:///tmp/esm/boom.mjs:2:9", ")", "file:///tmp/esm/boom.mjs#L2C9"],
    ["    at main (", "file:///tmp/esm/boom.mjs#v1:2:9", ")", "file:///tmp/esm/boom.mjs#L2C9"],
    ["**", "file:///tmp/esm/boom.mjs:2:9", "**", "file:///tmp/esm/boom.mjs#L2C9"],
    ["render@", "file:///tmp/esm/boom.mjs:2:9", "", "file:///tmp/esm/boom.mjs#L2C9"],
    ["+", "file:///tmp/esm/boom.mjs:2:9", "", "file:///tmp/esm/boom.mjs#L2C9"],
    [
      "    at main (",
      "file:///c%3A/my%20app/boom.mjs:10:15",
      ")",
      "file:///c:/my%20app/boom.mjs#L10C15",
    ],
  ])("opens the Node stack frame %s%s%s at its location", (prefix, frame, suffix, target) => {
    const links = extractTerminalLinks(`${prefix}${frame}${suffix}`);
    expect(links).toEqual([
      { kind: "path", text: target, start: prefix.length, end: prefix.length + frame.length },
    ]);
    expect(resolveTerminalLinkTarget(links[0]?.text ?? "", "/repo")).toBe(target);
  });

  it.each([
    "src/żółć.ts:12:7",
    "żółć/main.ts:12",
    String.raw`żółć\main.ts:12`,
    "src/cafe\u0301.ts:12",
    "src/𐐀.ts:12",
    "src/app/[id]/page.tsx:3:10",
    "src/routes/(app)/+page.svelte:12:4",
    "src/routes/(app)/+page@.svelte:12:3",
    "src/contact@support.vue:12:3",
    String.raw`src\contact@support.ts:12:3`,
    "src/équipe@home.ts:12:3",
    "src/foo$contact@support.ts:12:3",
    "node_modules/.pnpm/react@18.3.1/node_modules/react/index.js:12:5",
    "app/routes/posts.$id.tsx:5",
    "main.c:1:25",
    "page.test.tsx:5:3",
    "foo$bar.ts:12:3",
    "+page.svelte:12:4",
    "contact@support.ts:12:3",
  ])("keeps the complete relative path %s", (text) => {
    expect(extractTerminalLinks(`see ${text} for details`)).toEqual([
      { kind: "path", text, start: 4, end: 4 + text.length },
    ]);
  });

  it.each([
    "app/@modal/(.)photo/[id]/page.tsx:3:5",
    "app/feed/(..)photo/[id]/page.tsx:3:5",
    "app/(...)photo/page.tsx:3:5",
    "app/a/b/(..)(..)photo/page.tsx:3:5",
  ])("keeps the Next.js intercepting route %s whole in a tsc error", (text) => {
    expect(extractTerminalLinks(`${text} - error TS2322: Type 'number' is not assignable`)).toEqual(
      [{ kind: "path", text, start: 0, end: text.length }],
    );
  });

  it.each([
    "src/routes/[id=integer]/+page.ts:3:5",
    "src/routes/[[lang=locale]]/+page.server.ts:3:5",
    "src/routes/[...rest=path]/+page.ts:3:5",
  ])("keeps the SvelteKit param matcher route %s whole in a tsc error", (text) => {
    expect(extractTerminalLinks(`${text} - error TS2322: Type 'number' is not assignable`)).toEqual(
      [{ kind: "path", text, start: 0, end: text.length }],
    );
  });

  it.each(["src/routes/{-$locale}/about.tsx:3:5", "src/routes/files/{$}.tsx:3:5"])(
    "keeps the TanStack Router param route %s whole in a tsc error",
    (text) => {
      expect(
        extractTerminalLinks(`${text} - error TS2322: Type 'number' is not assignable`),
      ).toEqual([{ kind: "path", text, start: 0, end: text.length }]);
    },
  );

  it.each([
    ["src/my file.ts:3:7 - error TS2322: x", "src/my file.ts:3:7", ["src/my", "file.ts:3:7"]],
    ["src/my file.ts(3,7): error TS2322: x", "src/my file.ts:3:7", ["src/my", "file.ts:3:7"]],
    [
      "[@t3tools/web#typecheck] src/a.ts(3,7): error TS2322: x",
      "[@t3tools/web#typecheck] src/a.ts:3:7",
      ["@t3tools/web", "src/a.ts:3:7"],
    ],
    [
      "web typecheck src/a.ts(3,7): error TS2322: x",
      "web typecheck src/a.ts:3:7",
      ["src/a.ts:3:7"],
    ],
    ["Found 1 error in src/my file.ts:3", "src/my file.ts:3", ["src/my"]],
    [
      "Found 2 errors in the same file, starting at: src/my file.ts:3",
      "src/my file.ts:3",
      ["src/my"],
    ],
    ["     2  src/my file.ts:3", "src/my file.ts:3", ["src/my"]],
  ])(
    "links the spaced tsc path in %j whole and keeps the paths inside it as fallbacks",
    (line, text, inner) => {
      expect(
        extractTerminalLinks(line).map((link) => [
          link.text,
          (link.inner ?? []).map((path) => path.text),
        ]),
      ).toEqual([[text, inner]]);
    },
  );

  it.each(["app/(home,search)/[user].tsx:3:5", "(home,search)/[user].tsx:3:5"])(
    "keeps the Expo Router shared route %s whole in a tsc error",
    (text) => {
      expect(
        extractTerminalLinks(`${text}: error TS2322: Type 'number' is not assignable`),
      ).toEqual([{ kind: "path", text, start: 0, end: text.length }]);
    },
  );

  it.each([
    ["./src/a.js:1:function inner() {", "./src/a.js:1:function", "./src/a.js:1"],
    ["./src/a.js:4:1:function outer() {", "./src/a.js:4:1:function", "./src/a.js:4:1"],
    ["/app/top.rb:2:in `f': boom (RuntimeError)", "/app/top.rb:2:in", "/app/top.rb:2"],
    ["./data.csv:5:2024-01-01 ok", "./data.csv:5:2024-01-01", "./data.csv:5"],
    ["./src/a.js:7:process.exit(1)", "./src/a.js:7:process.exit(1)", "./src/a.js:7"],
    [
      "/var/lib/bluetooth/AA:BB:CC:11:22:DD",
      "/var/lib/bluetooth/AA:BB:CC:11:22:DD",
      "/var/lib/bluetooth/AA:BB:CC:11:22",
    ],
    ["./notes.txt:3:App.java:[27,49]", "./notes.txt:3:App.java:[27,49]", "./notes.txt:3"],
    ["./notes.txt:3:/app/ok.py(3)f()", "./notes.txt:3:/app/ok.py(3)f()", "./notes.txt:3"],
  ])("keeps %s whole and offers its location as the fallback", (line, text, fallback) => {
    expect(extractTerminalLinks(line)).toEqual([
      {
        kind: "path",
        text,
        start: 0,
        end: text.length,
        fallback: { text: fallback, end: fallback.length },
      },
    ]);
  });

  it.each([
    [
      "/app/src/Program.cs(12,5): error CS1002: ; expected",
      "/app/src/Program.cs(12,5)",
      "/app/src/Program.cs:12:5",
    ],
    [
      String.raw`C:\app\UnitTest1.cs(12): error VSTEST1: Assert.True() Failure`,
      String.raw`C:\app\UnitTest1.cs(12)`,
      String.raw`C:\app\UnitTest1.cs:12`,
    ],
    [
      "#0 /var/www/html/index.php(110): handle()",
      "/var/www/html/index.php(110)",
      "/var/www/html/index.php:110",
    ],
    [
      "[ERROR] /app/src/main/java/App.java:[27,49] cannot find symbol",
      "/app/src/main/java/App.java:[27,49]",
      "/app/src/main/java/App.java:27:49",
    ],
    [
      "[ERROR] /app/src/main/java/App.java:[99] Type mismatch: cannot convert from Integer to String",
      "/app/src/main/java/App.java:[99]",
      "/app/src/main/java/App.java:99",
    ],
    [
      "   at Demo.Program.Main(String[] args) in /home/dev/app/Program.cs:line 29",
      "/home/dev/app/Program.cs:line",
      "/home/dev/app/Program.cs:29",
    ],
    [
      String.raw`   at Demo.Program.Main(String[] args) in C:\app\Program.cs:line 29`,
      String.raw`C:\app\Program.cs:line`,
      String.raw`C:\app\Program.cs:29`,
    ],
  ])("offers the closing location in %s as the fallback", (line, text, fallback) => {
    const start = line.indexOf(text);
    const end = start + text.length;
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start, end, fallback: { text: fallback, end } },
    ]);
  });

  it.each([
    ["> /home/dev/app/ok.py(3)f()", "/home/dev/app/ok.py(3)f()", "/home/dev/app/ok.py:3"],
    ["> /home/dev/app/ok.py(3)f()->42", "/home/dev/app/ok.py(3)f()-", "/home/dev/app/ok.py:3"],
    [String.raw`> c:\app\ok.py(3)f()`, String.raw`c:\app\ok.py(3)f()`, String.raw`c:\app\ok.py:3`],
  ])(
    "offers the location before the function name in %s as the fallback",
    (line, text, fallback) => {
      const start = line.indexOf(text);
      expect(extractTerminalLinks(line)).toEqual([
        {
          kind: "path",
          text,
          start,
          end: start + text.length,
          fallback: { text: fallback, end: start + text.indexOf(")") + 1 },
        },
      ]);
    },
  );

  it.each([
    ["see /home/dev/app/notes:line for details", "/home/dev/app/notes:line"],
    ["see /home/dev/app/notes:line 0x1d", "/home/dev/app/notes:line"],
    ["see /home/dev/app/ok.py(3)f(x) for details", "/home/dev/app/ok.py(3)f(x)"],
  ])("offers no line number as the fallback in %s", (line, text) => {
    const start = line.indexOf(text);
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start, end: start + text.length },
    ]);
  });

  it.each([
    ["./src/a.js:function inner() {", "./src/a.js:function", "./src/a.js"],
    ["/repo/src/a.js:function inner() {", "/repo/src/a.js:function", "/repo/src/a.js"],
    ["C:\\repo\\a.js:const x = 1", "C:\\repo\\a.js:const", "C:\\repo\\a.js"],
    ["./src/a.js:// TODO: fix", "./src/a.js://", "./src/a.js"],
    ["/repo/src/a.css:/* TODO */", "/repo/src/a.css:/*", "/repo/src/a.css"],
  ])(
    "offers the file name of the grep match %s without a line as the fallback",
    (line, text, fallback) => {
      expect(extractTerminalLinks(line)).toEqual([
        {
          kind: "path",
          text,
          start: 0,
          end: text.length,
          fallback: { text: fallback, end: fallback.length },
        },
      ]);
    },
  );

  it.each([
    ["src/a.ts-12-  const x = 1;", "src/a.ts-12-", "src/a.ts:12"],
    ["./src/a.ts-12-const x = 1;", "./src/a.ts-12-const", "./src/a.ts:12"],
    ["/repo/src/a.ts-3-}", "/repo/src/a.ts-3-", "/repo/src/a.ts:3"],
    ["./src/a.ts-12-// comment", "./src/a.ts-12-//", "./src/a.ts:12"],
    ["./src/a.ts-12-//comment", "./src/a.ts-12-//comment", "./src/a.ts:12"],
  ])("offers the location of the grep context line %s as the fallback", (line, text, fallback) => {
    expect(extractTerminalLinks(line)).toEqual([
      {
        kind: "path",
        text,
        start: 0,
        end: text.length,
        fallback: { text: fallback, end: text.length },
      },
    ]);
  });

  it("reads no context line from a dashed folder or a name before a colon", () => {
    expect(
      extractTerminalLinks("/repo/build.v1-2-debug/src/a.cs:12:3")[0]?.fallback,
    ).toBeUndefined();
    expect(extractTerminalLinks("/repo/a.ts-12-backup:hello")[0]?.fallback).toEqual({
      text: "/repo/a.ts-12-backup",
      end: 20,
    });
    expect(extractTerminalLinks("./src/a.css:.mt-2-5{")[0]?.fallback).toEqual({
      text: "./src/a.css",
      end: 11,
    });
  });

  it.each([
    "PATH=/usr/local/bin:/usr/bin",
    "-v /tmp/app.sock:/run/app.sock:ro",
    "/opt/node-v20.1.0:/usr/bin",
  ])("offers no file name fallback for the colon list %s", (line) => {
    expect(extractTerminalLinks(line).every((link) => link.fallback === undefined)).toBe(true);
  });

  it("offers the closing location in a bare C# compiler diagnostic as the fallback", () => {
    const text = "Program.cs(12,5)";
    expect(extractTerminalLinks(`${text}: error CS1002: ; expected`)).toEqual([
      {
        kind: "path",
        text,
        start: 0,
        end: text.length,
        fallback: { text: "Program.cs:12:5", end: text.length },
      },
    ]);
  });

  it.each([
    [
      String.raw`src\foo.cpp(10)`,
      ": error C2065: 'x': undeclared identifier",
      String.raw`src\foo.cpp:10`,
    ],
    ["src/foo.cpp(10)", ": fatal error C1083: Cannot open include file", "src/foo.cpp:10"],
    [
      "src/Program.fs(10,5)",
      ": error FS0039: The value 'x' is not defined.",
      "src/Program.fs:10:5",
    ],
    ["src/Module.vb(10,5)", ": error BC30451: 'x' is not declared.", "src/Module.vb:10:5"],
    [
      "Program.cs(12,5)",
      ": warning CA1822: Member 'Run' does not access instance data",
      "Program.cs:12:5",
    ],
    ["src/Foo.cs(3,1)", ": warning IDE0005: Using directive is unnecessary.", "src/Foo.cs:3:1"],
    ["main.d(12,5)", ": Error: undefined identifier `x`", "main.d:12:5"],
    ["source/app.d(3)", ": Deprecation: use `y` instead", "source/app.d:3"],
    ["main.pas(12,5)", ' Error: Identifier not found "x"', "main.pas:12:5"],
  ])(
    "offers the closing location in the compiler diagnostic %s as the fallback",
    (text, rest, fallback) => {
      expect(extractTerminalLinks(`${text}${rest}`)).toEqual([
        {
          kind: "path",
          text,
          start: 0,
          end: text.length,
          fallback: { text: fallback, end: text.length },
        },
      ]);
    },
  );

  it.each([
    ['  File "/home/dev/app/x.py", line 12, in f', "/home/dev/app/x.py"],
    [
      "The error appears to be in '/home/dev/my play/site.yml': line 12, column 8, but may",
      "/home/dev/my play/site.yml",
    ],
    ['    (file "/home/dev/app/build.tcl" line 12)', "/home/dev/app/build.tcl"],
    ['    (file "scripts/build.tcl" line 12)', "scripts/build.tcl"],
    ['    (file "build.tcl" line 12)', "build.tcl"],
  ])("opens the quoted path at the line that follows it in %s", (line, path) => {
    const start = line.indexOf(path);
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text: `${path}:12`, start, end: start + path.length },
    ]);
  });

  it.each([
    ["./deploy.sh: 3: nosuchcmd: not found", "./deploy.sh:3"],
    ['./deploy: 12: Syntax error: "fi" unexpected (expecting "then")', "./deploy:12"],
    ["./app.log: 3: not found in cache", "./app.log"],
    ["./app.log: 3: started", "./app.log"],
    ["./build.log: 3: compiler: Illegal option --verbose", "./build.log"],
    ["./deploy.sh: 2: set: Illegal option -o pipefail", "./deploy.sh:2"],
    ["./deploy.sh: 4: cd: can't cd to build", "./deploy.sh:4"],
    ["./deploy.sh: 5: exit: Illegal number: abc", "./deploy.sh:5"],
    ["./deploy.sh: 6: shift: can't shift that many", "./deploy.sh:6"],
    ['./deploy.sh: 7: arithmetic expression: expecting primary: "1+"', "./deploy.sh:7"],
    ["./deploy.sh: 8: local: not in a function", "./deploy.sh:8"],
    ["./deploy.sh: 9: r: is read only", "./deploy.sh:9"],
    ["./deploy.sh: 10: read: arg count", "./deploy.sh:10"],
    ["./deploy.sh: 11: TOKEN: parameter not set or null", "./deploy.sh:11"],
    ["deploy.sh: 3: nosuchcmd: not found", "deploy.sh:3"],
  ])("reads a line from the number after a path only in a dash error: %j", (line, text) => {
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start: 0, end: line.indexOf(":") },
    ]);
  });

  it("leaves a bare name unlinked when the text after it is not a whole dash error", () => {
    expect(extractTerminalLinks("app.log: 3: not found in cache")).toEqual([]);
    expect(extractTerminalLinks("deploy.sh: 3: nosuchcmd: not found", undefined, true)).toEqual([]);
  });

  it.each([
    ["  src/styles/partials/_mix.scss 1:19  m()", "src/styles/partials/_mix.scss", "1:19"],
    ["  /repo/src/styles/main.scss 2:6  root stylesheet", "/repo/src/styles/main.scss", "2:6"],
    ["  styles.scss 13:10  root stylesheet", "styles.scss", "13:10"],
    ["  _mix.sass 1:19  m()", "_mix.sass", "1:19"],
  ])("opens the path in the Sass stack frame %j at its line and column", (line, path, position) => {
    const start = line.indexOf(path);
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text: `${path}:${position}`, start, end: start + path.length },
    ]);
  });

  it.each([
    ["SyntaxError: /repo/src/App.jsx: Unexpected token (10:5)", "/repo/src/App.jsx", "10"],
    [
      "[plugin:vite:react-babel] /repo/src/App.jsx: Missing semicolon. (3:4)",
      "/repo/src/App.jsx",
      "3",
    ],
    ["SyntaxError: /repo/src/App.jsx: Unexpected token (10:5) later", "/repo/src/App.jsx", null],
  ])("opens the path in the Babel error %j at its line", (line, path, row) => {
    const start = line.indexOf(path);
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text: row ? `${path}:${row}` : path, start, end: start + path.length },
    ]);
  });

  it.each([
    ["[error] src/bad.js: SyntaxError: Unexpected token (2:11)", "src/bad.js", "2:11"],
    ["[error] bad.js: SyntaxError: Unexpected token (2:11)", "bad.js", "2:11"],
    ["[error] src/bad.js: SyntaxError: Unexpected token (2:11) later", "src/bad.js", null],
  ])("opens the path in the Prettier error %j at its line and column", (line, path, position) => {
    const start = line.indexOf(path);
    expect(extractTerminalLinks(line)).toEqual([
      {
        kind: "path",
        text: position ? `${path}:${position}` : path,
        start,
        end: start + path.length,
      },
    ]);
  });

  it.each([
    [
      "Fatal error: Unexpectedly found nil: file App/ContentView.swift, line 42",
      "App/ContentView.swift",
      "42",
    ],
    ["Assertion failed: (x > 0), function main, file src/main.c, line 10.", "src/main.c", "10"],
    ["Assertion failed: (x > 0), function main, file main.c, line 10.", "main.c", "10"],
    ["Fatal error: Index out of range: file main.swift, line 7", "main.swift", "7"],
  ])("opens the path in the runtime error %j at the line after its comma", (line, path, row) => {
    const start = line.indexOf(path);
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text: `${path}:${row}`, start, end: start + path.length },
    ]);
  });

  it.each([
    ["ERROR in ./src/index.js 5:0-30", "./src/index.js", "5"],
    ["WARNING in ./src/a.js 3:0-14", "./src/a.js", "3"],
    ["ERROR in /repo/src/App.tsx 12:4-14:2", "/repo/src/App.tsx", "12"],
    ["ERROR in ./src/index.js 5:0-30 later", "./src/index.js", null],
  ])("opens the module in the webpack error %j at its line", (line, path, row) => {
    const start = line.indexOf(path);
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text: row ? `${path}:${row}` : path, start, end: start + path.length },
    ]);
  });

  it("reads no webpack position from a row the viewport cuts off", () => {
    expect(extractTerminalLinks("ERROR in ./src/index.js 5:0-30", undefined, true)).toEqual([
      { kind: "path", text: "./src/index.js", start: 9, end: 23 },
    ]);
  });

  it.each(["src/Main.hs", "Main.hs"])(
    "opens the bare path %s at the start of the GHC span after it",
    (path) => {
      expect(extractTerminalLinks(`${path}:(10,5)-(12,3): error:`)).toEqual([
        { kind: "path", text: `${path}:10`, start: 0, end: path.length },
      ]);
    },
  );

  it("offers the start of the GHC span on an absolute path as the fallback", () => {
    const text = "/repo/src/Main.hs:(10,5)-(12,3)";
    expect(extractTerminalLinks(`${text}: warning: [-Wincomplete-patterns]`)).toEqual([
      {
        kind: "path",
        text,
        start: 0,
        end: text.length,
        fallback: { text: "/repo/src/Main.hs:10:5", end: text.length },
      },
    ]);
  });

  it.each([
    ["./deploy.fish (line 12): ", "./deploy.fish:12"],
    ["~/.config/fish/config.fish (line 12): ", "~/.config/fish/config.fish:12"],
    ["see ./deploy.fish (line 12", "./deploy.fish"],
  ])("reads the line from fish's parenthesized line after a path in %j", (line, text) => {
    const path = text.replace(/:\d+$/u, "");
    const start = line.indexOf(path);
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start, end: start + path.length },
    ]);
  });

  it("leaves a position after a single space off the path", () => {
    const line = "compiled src/styles/main.scss 2:6 times";
    const start = line.indexOf("src/styles/main.scss");
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text: "src/styles/main.scss", start, end: start + 20 },
    ]);
  });
  it("finds Windows absolute paths with forward slashes", () => {
    const line = "see C:/Users/someone/project/src/file.ts:42 for details";
    const path = "C:/Users/someone/project/src/file.ts:42";
    const start = line.indexOf(path);
    expect(extractTerminalLinks(line)).toEqual([
      {
        kind: "path",
        text: path,
        start,
        end: start + path.length,
      },
    ]);
  });

  it("drops a trailing colon on URLs", () => {
    expect(extractTerminalLinks("GET https://example.test/items/foo:")).toEqual([
      { kind: "url", text: "https://example.test/items/foo", start: 4, end: 34 },
    ]);
  });

  it.each([
    ["./main.go:10:5: undefined: x", "./main.go:10:5"],
    ["/home/dev/app/src/main.c:10:5: error: expected ';'", "/home/dev/app/src/main.c:10:5"],
    ["C:\\dev\\app\\src\\main.c:10:5: error: expected ';'", "C:\\dev\\app\\src\\main.c:10:5"],
    ["wrote ./out/report.txt:", "./out/report.txt"],
  ])("drops the colon that ends a compiler diagnostic location in %s", (line, text) => {
    const start = line.indexOf(text);
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start, end: start + text.length },
    ]);
  });

  it.each([
    " GET /api/trpc/post.list,user.me?batch=1&input=%7B%220%22%3A%7B%22json%22%3Anull%7D%7D 200 in 35ms",
    "GET /api?+debug 200",
    'Started GET "/posts?page=2" for ::1',
    "proxying api/trpc/post.list?batch=1 to the backend",
  ])("does not turn a logged request route into an editor link: %s", (line) => {
    expect(extractTerminalLinks(line)).toEqual([]);
  });

  it("keeps file and URL links before and after a logged request route", () => {
    const before = "src/server.ts:12";
    const after = "/app/bin/server:3:7";
    const url = "https://example.com/api/users?id=42";
    const line = `${before} GET /api/users?id=42 200 ${after} ${url}`;
    const afterStart = line.indexOf(after);
    const urlStart = line.indexOf(url);

    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text: before, start: 0, end: before.length },
      { kind: "path", text: after, start: afterStart, end: afterStart + after.length },
      { kind: "url", text: url, start: urlStart, end: urlStart + url.length },
    ]);
  });

  it.each([
    "connected to redis://127.0.0.1:6379/0",
    "connected to postgres://localhost:5432/app",
    "uploaded s3://bucket/reports/today.csv",
    "+redis://localhost:6379/0",
    "-redis://localhost:6379/0",
    "git clone git@github.com:acme/widgets.git",
    "remote: git@gitlab.com:group/sub/project.git",
  ])("does not turn part of a non-web URL into an editor link: %s", (line) => {
    expect(extractTerminalLinks(line)).toEqual([]);
  });

  it("keeps file links beside a non-web URL", () => {
    const line = "src/db.ts:4 redis://localhost:6379/0 C:/app/src/db.ts:9";
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text: "src/db.ts:4", start: 0, end: 11 },
      { kind: "path", text: "C:/app/src/db.ts:9", start: 37, end: 55 },
    ]);
  });

  it("keeps a question mark inside a filesystem path", () => {
    const path = "/tmp/report?draft";
    expect(extractTerminalLinks(`wrote ${path}`)).toEqual([
      { kind: "path", text: path, start: 6, end: 6 + path.length },
    ]);
  });

  it.each([
    ["GET https://registry.npmjs.org/left-pad: 404", "https://registry.npmjs.org/left-pad"],
    ["see http://localhost:8080/a:b", "http://localhost:8080/a:b"],
  ])("drops only a colon that ends the URL in %s", (line, text) => {
    const start = line.indexOf(text);
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "url", text, start, end: start + text.length },
    ]);
  });

  it.each([
    ['grep -n "TODO" src/app.ts | grep -v "done"', ["src/app.ts"]],
    ["don't edit src/app.ts — it's generated", ["src/app.ts"]],
    [String.raw`{"msg":"Failed to load \"src/my app.ts:12:4\" from disk"}`, ["src/my app.ts:12:4"]],
    [
      String.raw`copy "..\my dir\" "\\server\my share\" "My Folder\child\"`,
      ["..\\my dir\\", "\\\\server\\my share\\", "My Folder\\child\\"],
    ],
    [`{"msg":"ENOENT: no such file, open '/tmp/my file.txt'"}`, ["/tmp/my file.txt"]],
    [`echo "it's 'src/my file.ts'"`, ["src/my file.ts"]],
    ["print(b'my dir/a.txt')", ["my dir/a.txt"]],
    ["'Program Files/x.txt's", ["Program Files/x.txt"]],
    [`echo '"' "/my folder/app.ts"`, ["/my folder/app.ts"]],
    [`end of a wrapped string" then "src/my file.ts"`, ["src/my file.ts"]],
  ])("pairs only the quotes that enclose a path in %s", (line, texts) => {
    expect(extractTerminalLinks(line).map((match) => match.text)).toEqual(texts);
  });

  it.each([
    [
      '[!] RollupError: src/main.js (1:9): "nope" is not exported by "src/b.js", imported by "src/main.js".',
      "src/main.js",
      "1",
    ],
    ["src/main.js (1:9)", "src/main.js", "1"],
    ["src/main.js (1:9) later", "src/main.js", null],
  ])("opens the module in the Rollup error %j at its line", (line, path, row) => {
    const start = line.indexOf(path);
    expect(extractTerminalLinks(line)[0]).toEqual({
      kind: "path",
      text: row ? `${path}:${row}` : path,
      start,
      end: start + path.length,
    });
  });
});

describe("collectWrappedTerminalLinkLine", () => {
  it("reconstructs a wrapped line from any physical row", () => {
    const firstSegment = "see https://example.com/a";
    const secondSegment = "/bc?x=1";
    const lines = [
      createBufferLine("prompt> "),
      createBufferLine(firstSegment),
      createBufferLine(secondSegment, true),
      createBufferLine("done"),
    ];

    const fromFirstRow = collectWrappedTerminalLinkLine(2, (index) => lines[index]);
    const fromWrappedRow = collectWrappedTerminalLinkLine(3, (index) => lines[index]);

    expect(fromFirstRow).toEqual({
      text: `${firstSegment}${secondSegment}`,
      segments: [
        {
          bufferLineNumber: 2,
          text: firstSegment,
          startIndex: 0,
          endIndex: firstSegment.length,
        },
        {
          bufferLineNumber: 3,
          text: secondSegment,
          startIndex: firstSegment.length,
          endIndex: firstSegment.length + secondSegment.length,
        },
      ],
    });
    expect(fromWrappedRow).toEqual(fromFirstRow);
  });

  it("preserves trailing spaces on continued segments for downstream offsets", () => {
    const firstSegment = "prefix   ";
    const secondSegment = "https://example.com/path";
    const lines = [createBufferLine(firstSegment), createBufferLine(secondSegment, true)];

    const wrappedLine = collectWrappedTerminalLinkLine(2, (index) => lines[index]);

    expect(wrappedLine?.text).toBe(`${firstSegment}${secondSegment}`);
    expect(extractTerminalLinks(wrappedLine?.text ?? "")).toEqual([
      {
        kind: "url",
        text: secondSegment,
        start: firstSegment.length,
        end: firstSegment.length + secondSegment.length,
      },
    ]);
  });
});

describe("resolvePathLinkTarget", () => {
  it("resolves a quoted terminal link against a Windows environment", () => {
    const [link] = extractTerminalLinks(String.raw`error at "src\my folder\index.ts":12:7`);
    expect(resolvePathLinkTarget(link?.text ?? "", String.raw`C:\Users\Jane Doe\project`)).toBe(
      String.raw`C:\Users\Jane Doe\project\src\my folder\index.ts:12:7`,
    );
  });

  // regression: #13408 terminal links kept a trailing colon
  it("keeps the line and column of a compiler diagnostic", () => {
    const [link] = extractTerminalLinks("/Users/julius/project/main.c:10:5: error: expected ';'");
    expect(resolvePathLinkTarget(link?.text ?? "", "/Users/julius/project")).toBe(
      "/Users/julius/project/main.c:10:5",
    );
  });

  it.each([
    ["src/main.ts", "/repo/src/main.ts"],
    ["/repo/src/main.ts", "/repo/src/main.ts"],
    [String.raw`C:\repo\src\main.ts`, String.raw`C:\repo\src\main.ts`],
    ["app/(auth)/page.tsx", "/repo/app/(auth)/page.tsx"],
  ])("preserves a TypeScript compiler location on %s", (path, target) => {
    const text = `${path}(42,7)`;
    const links = extractTerminalLinks(`${text}: error TS2322: Type mismatch`);
    expect(links).toEqual([{ kind: "path", text: `${path}:42:7`, start: 0, end: text.length }]);
    expect(resolveTerminalLinkTarget(links[0]?.text ?? "", "/repo")).toBe(`${target}:42:7`);
  });

  it.each([
    [String.raw`PS C:\dev\folder (42,7)> `, String.raw`C:\dev\folder (42,7)`],
    ["/tmp/report(42,7)", "/tmp/report(42,7)"],
    ["/tmp/report:[42,7]", "/tmp/report:[42,7]"],
    ["/tmp/notes:line 29", "/tmp/notes:line"],
    ["/tmp/ok.py(3)f()", "/tmp/ok.py(3)f()"],
    ["src/Program.cs(3,10): error CS1002: x", "/repo/src/Program.cs"],
  ])("preserves existing path targets in %s", (line, target) => {
    const [link] = extractTerminalLinks(line);
    expect(resolveTerminalLinkTarget(link?.text ?? "", "/repo")).toBe(target);
  });

  // regression: #36005 OSC 8 file URIs were joined onto the cwd as relative paths
  it("does not resolve an OSC 8 file URI target against the cwd", () => {
    expect(resolveTerminalLinkTarget("file:///var/tmp/report.txt", "/workspace/project")).toBe(
      "file:///var/tmp/report.txt",
    );
    expect(
      resolveTerminalLinkTarget("file://remote.invalid/var/tmp/report.txt", "/workspace/project"),
    ).not.toMatch(/^\/workspace\/project\//);
    expect(
      resolveTerminalLinkTarget(
        "file://myhost/var/tmp/report.txt:12#L5",
        "/workspace/project",
        "myhost",
      ),
    ).toBe("file:///var/tmp/report.txt:12#L5");
    expect(
      resolveTerminalLinkTarget(
        "file://foreign/var/tmp/report.txt:12#L5",
        "/workspace/project",
        "myhost",
      ),
    ).toBe("file://foreign/var/tmp/report.txt:12#L5");
    for (const name of ["report.txt:12-64", "report.txt:0", "report.txt:12"]) {
      const uri = `file:///var/tmp/${encodeURIComponent(name)}`;
      expect(resolveTerminalLinkTarget(uri, "/workspace/project")).toBe(uri);
    }
    expect(
      resolveTerminalLinkTarget("file:///var/tmp/report.txt:12#L5", "/workspace/project"),
    ).toBe("file:///var/tmp/report.txt:12#L5");
    expect(resolvePathLinkTarget("file:notes.md", "/workspace/project")).toBe(
      "/workspace/project/file:notes.md",
    );
  });
});
