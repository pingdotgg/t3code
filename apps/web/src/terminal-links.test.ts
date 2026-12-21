import { describe, expect, it } from "vite-plus/test";

import {
  collectWrappedTerminalLinkLine,
  extractTerminalLinks,
  isTerminalUrl,
  resolveTerminalLinkTarget,
  type TerminalBufferLineLike,
  type TerminalLinkMatch,
} from "@t3tools/terminal-ghostty/links";

function innerTexts(link: TerminalLinkMatch): string[] {
  return (link.inner ?? []).flatMap((path) => [path.text, ...innerTexts(path)]);
}

function createBufferLine(text: string, isWrapped = false): TerminalBufferLineLike {
  return {
    isWrapped,
    translateToString: (trimRight = false) => (trimRight ? text.replace(/\s+$/u, "") : text),
  };
}

describe("extractTerminalLinks", () => {
  it("links Bash script errors from script names with spaces", () => {
    expect(
      extractTerminalLinks("deploy job.sh: line 3: missing_tool: command not found").map(
        (link) => link.text,
      ),
    ).toEqual(["deploy job.sh:3"]);
    expect(
      extractTerminalLinks(
        "/tmp/release tools/build.sh: line 9: repo/bin: No such file or directory",
      ).map((link) => link.text),
    ).toEqual(["/tmp/release tools/build.sh:9", "repo/bin"]);
    expect(
      extractTerminalLinks("./release tools/deploy: line 3: missing_tool: command not found").map(
        (link) => link.text,
      ),
    ).toEqual(["./release tools/deploy:3"]);
    expect(
      extractTerminalLinks("release tools/deploy: line 3: missing_tool: command not found").map(
        (link) => link.text,
      ),
    ).toEqual(["release tools/deploy:3"]);
    expect(
      extractTerminalLinks("[web] ./scripts/deploy: line 3: missing_tool: command not found").map(
        (link) => link.text,
      ),
    ).toEqual(["./scripts/deploy:3"]);
  });

  it.each([
    ["web-1  | ./scripts/deploy: line 3: x", "./scripts/deploy:3"],
    ["web-1  | /opt/app/deploy: line 3: x", "/opt/app/deploy:3"],
    ["web-1  | scripts/deploy: line 3: x", "scripts/deploy:3"],
  ])("keeps a compose prefix out of the Bash script link in %s", (line, expected) => {
    expect(extractTerminalLinks(line).map((link) => link.text)).toEqual([expected]);
  });

  it.each([
    ["cat ", "my\\ app/src/main.ts", "my app/src/main.ts"],
    ["cat ", "/tmp/hello\\ world.ts", "/tmp/hello world.ts"],
    ["", "/tmp/hello\\ world.ts:2:3", "/tmp/hello world.ts:2:3"],
    ["", "src/one\\ two\\ three.ts", "src/one two three.ts"],
    ["", "C:\\Users\\Jane\\file.ts:12:3", "C:\\Users\\Jane\\file.ts:12:3"],
  ])("links %s%s across its full terminal range", (prefix, raw, text) => {
    expect(extractTerminalLinks(prefix + raw)).toEqual([
      { kind: "path", text, start: prefix.length, end: prefix.length + raw.length },
    ]);
  });

  it("ends an escaped-space path at an unescaped shell operator", () => {
    expect(extractTerminalLinks("cat my\\ app/a.ts|grep x").map((link) => link.text)).toEqual([
      "my app/a.ts",
    ]);
  });

  it("decodes escaped spaces in the fallback and keeps its printed range", () => {
    expect(extractTerminalLinks("/tmp/hello\\ world.ts:2:function f() {")).toEqual([
      {
        kind: "path",
        text: "/tmp/hello world.ts:2:function",
        start: 0,
        end: 31,
        fallback: { text: "/tmp/hello world.ts:2", end: 22 },
      },
    ]);
  });

  it.each([String.raw`src\index.ts:12`, String.raw`C:\Users\Jane\project\index.ts:12`])(
    "finds Windows path %s",
    (text) => {
      const line = `error at ${text}: failed`;
      expect(extractTerminalLinks(line)).toEqual([
        { kind: "path", text, start: 9, end: 9 + text.length },
      ]);
    },
  );

  it.each(['"'])("finds paths containing spaces enclosed in %s", (quote) => {
    const text = String.raw`C:\Users\Jane Doe\project\index.ts:12:7`;
    expect(extractTerminalLinks(`see ${quote}${text}${quote}.`)).toEqual([
      { kind: "path", text, start: 5, end: 5 + text.length },
    ]);
    const atText = "src/my contact@support.vue:12:3";
    expect(extractTerminalLinks(`see ${quote}${atText}${quote}.`)).toEqual([
      { kind: "path", text: atText, start: 5, end: 5 + atText.length },
    ]);
    const copy = "C++/main.cpp copy.cpp";
    expect(extractTerminalLinks(`${quote}${copy}${quote}`)).toEqual([
      { kind: "path", text: copy, start: 1, end: 1 + copy.length },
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

  it("keeps Nim's spaced position on a path under the terminal's spaced folder", () => {
    const text = "/Users/jane/My App/t.nim(1, 14)";
    expect(
      extractTerminalLinks(`${text} Error: type mismatch: got 'string'`, "/Users/jane/My App"),
    ).toEqual([
      {
        kind: "path",
        text,
        start: 0,
        end: text.length,
        fallback: { text: "/Users/jane/My App/t.nim:1:14", end: text.length },
      },
    ]);
  });

  it.each(["see README.md, Node.js v22 on 127.0.0.1:3000", "  notes.txt 3:10  saved"])(
    "does not treat prose or unsupported locations as a path: %s",
    (line) => {
      expect(extractTerminalLinks(line)).toEqual([]);
    },
  );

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

  // The gdb frame is offered before the bare paths found earlier on the row, so an overlap check
  // against only the last accepted link would also keep `/tmp/https://h/p` over the URL.
  it("drops a path that overlaps a stack frame offered before it", () => {
    expect(extractTerminalLinks("/tmp/https://h/p #0  main (argc=1) at src/main.c:3")).toEqual([
      { kind: "url", text: "https://h/p", start: 5, end: 16 },
      { kind: "path", text: "src/main.c:3", start: 38, end: 50 },
    ]);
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
    ['  on my dir/main.tf line 3, in resource "foo" "bar":', "my dir/main.tf", ["dir/main.tf:3"]],
    ["on error in src/foo.ts line 3:", "error in src/foo.ts", ["in src/foo.ts:3", "src/foo.ts:3"]],
  ])(
    "opens the spaced file of the Terraform error %j, with its bare paths as fallbacks",
    (line, path, inner) => {
      expect(
        extractTerminalLinks(line).map((link) => [link.text, link.start, innerTexts(link)]),
      ).toEqual([[`${path}:3`, line.indexOf(path), inner]]);
    },
  );

  it.each([
    ["Makefile:2: *** missing separator.  Stop.", "Makefile:2"],
    ["GNUmakefile:14: *** recipe commences before first target.  Stop.", "GNUmakefile:14"],
    ["rules.mk:7: *** unterminated variable reference.  Stop.", "rules.mk:7"],
    ["Makefile:5: warning: overriding recipe for target 'all'", "Makefile:5"],
    ["rules.mk:2: warning: ignoring old recipe for target 'build'", "rules.mk:2"],
  ])("opens the makefile of the GNU Make diagnostic %j at its line", (line, text) => {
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
      "boom at /Users/dev/My Scripts/t.pl line 3.",
      "/Users/dev/My Scripts/t.pl",
      "/Users/dev/My Scripts/t.pl:3",
    ],
    [
      "\tFoo::f() called at /Users/dev/My Scripts/c.pl line 3",
      "/Users/dev/My Scripts/c.pl",
      "/Users/dev/My Scripts/c.pl:3",
    ],
    [
      'syntax error at /Users/dev/My Scripts/s.pl line 1, near "= ;"',
      "/Users/dev/My Scripts/s.pl",
      "/Users/dev/My Scripts/s.pl:1",
    ],
    ["Died at C:\\My Scripts\\t.pl line 3.", "C:\\My Scripts\\t.pl", "C:\\My Scripts\\t.pl:3"],
  ])(
    "opens the spaced absolute script of the Perl diagnostic %j at its line",
    (line, path, text) => {
      const start = line.indexOf(path);
      expect(extractTerminalLinks(line)[0]).toMatchObject({
        kind: "path",
        text,
        start,
        end: start + path.length,
      });
    },
  );

  it("prefers a Perl script under a spaced working folder to the folder's own path", () => {
    const line = "boom at /work/My Project/My Scripts/t.pl line 3.";
    expect(extractTerminalLinks(line, "/work/My Project")[0]).toMatchObject({
      text: "/work/My Project/My Scripts/t.pl:3",
      start: 8,
      end: 40,
    });
  });

  it("keeps the path a Perl message names as a fallback for a spaced script", () => {
    const line = "look at /etc/hosts then open app.pl line 3.";
    expect(extractTerminalLinks(line)[0]).toMatchObject({
      text: "/etc/hosts then open app.pl:3",
      inner: [{ kind: "path", text: "/etc/hosts", start: 8, end: 18 }],
    });
  });

  it("ends an absolute path a Perl message names before the script's ` at `", () => {
    const line = "nothing listening at /var/run/app.sock at t.pl line 3.";
    const start = line.indexOf("t.pl");
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text: "/var/run/app.sock", start: 21, end: 38 },
      { kind: "path", text: "t.pl:3", start, end: start + 4 },
    ]);
  });

  it.each([
    ["  in sub f at t.raku line 1", "t.raku", "t.raku:1"],
    ["  in block <unit> at t.raku line 2", "t.raku", "t.raku:2"],
    ["  in sub at at t.raku line 1", "t.raku", "t.raku:1"],
    ["  in block <unit> at Foo.rakumod line 2", "Foo.rakumod", "Foo.rakumod:2"],
  ])("opens the script of the Raku stack frame %j at its line", (line, path, text) => {
    const start = line.indexOf(path);
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start, end: start + path.length },
    ]);
  });

  it.each([
    ["  in block <unit> at my dir/t.raku line 2", "my dir/t.raku"],
    ["  in sub f at /home/dev/my app/t.raku line 1", "/home/dev/my app/t.raku"],
    ["  in sub f at my dir/Foo.rakumod line 1", "my dir/Foo.rakumod"],
    ["  in block <unit> at my dir/01-basic.rakutest line 5", "my dir/01-basic.rakutest"],
  ])("opens the spaced script of the Raku stack frame %j at its line", (line, path) => {
    const start = line.indexOf(path);
    const row = line.slice(-1);
    expect(extractTerminalLinks(line)[0]).toMatchObject({
      kind: "path",
      text: `${path}:${row}`,
      start,
      end: start + path.length,
    });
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
    [
      "PHP Warning:  Undefined variable $x in /Users/dev/My Sites/shop/index.php on line 12",
      "/Users/dev/My Sites/shop/index.php",
      "/Users/dev/My Sites/shop/index.php:12",
    ],
    [
      "PHP Warning:  Undefined variable $x in C:\\xampp\\htdocs\\my site\\index.php on line 4",
      "C:\\xampp\\htdocs\\my site\\index.php",
      "C:\\xampp\\htdocs\\my site\\index.php:4",
    ],
    ["Errors parsing bad.php", "bad.php", null],
  ])("opens the file of the PHP error %j at its line", (line, path, text) => {
    const start = line.indexOf(path);
    expect(extractTerminalLinks(line)).toMatchObject(
      text ? [{ kind: "path", text, start, end: start + path.length }] : [],
    );
  });

  it("keeps the terminal's spaced folder in a PHP error path that contains ` in /`", () => {
    const line = "PHP Warning:  Undefined variable $x in /srv/log in /app/index.php on line 3";
    const start = line.indexOf("/srv/");
    expect(extractTerminalLinks(line, "/srv/log in /app")).toEqual([
      { kind: "path", text: "/srv/log in /app/index.php:3", start, end: line.indexOf(" on line") },
    ]);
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
    ["app: my app/main.c:3: main: Assertion `1 + 1 == 3' failed.", "my app/main.c:3"],
    ["app: /tmp/my app/main.c:3: main: Assertion `1 + 1 == 3' failed.", "/tmp/my app/main.c:3"],
  ])("opens the source file of the failed assert %j at its line", (line, text) => {
    expect(extractTerminalLinks(line)).toMatchObject([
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
    ["In file included from release src/main.c:1:", "release src/main.c:1", 22],
    ["                 from ./first dir/path.h:17,", "./first dir/path.h:17", 22],
    ["In file included from my header.h:2,", "my header.h:2", 22],
  ])("opens the including file of the gcc or clang line %j at its line", (line, text, start) => {
    expect(extractTerminalLinks(line)).toMatchObject([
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

  it.each([
    ["==12==    at 0x4018D5: g (w.c:2)", "w.c:2", 26],
    ["==12==    by 0x4018FA: main (w.c:3)", "w.c:3", 29],
    ["==12==    at 0x401136: Shape::area() const (shape.cpp:14)", "shape.cpp:14", 44],
    ["==12==    at 0x4018FA: main (/Users/dev/My App/main.c:7)", "/Users/dev/My App/main.c:7", 29],
  ])("opens the source of a valgrind frame in %j at its line", (line, text, start) => {
    expect(extractTerminalLinks(line)).toMatchObject([
      { kind: "path", text, start, end: start + text.length },
    ]);
  });

  it.each([
    [" --> my crate/m.rs:2:18", "my crate/m.rs:2:18", 5],
    ["   --> crates/my crate/src/lib.rs:3:5", "crates/my crate/src/lib.rs:3:5", 7],
    [" --> /Users/dev/My App/src/main.rs:2:18", "/Users/dev/My App/src/main.rs:2:18", 5],
    [
      " --> C:\\Users\\Jane Doe\\app\\src\\main.rs:2:18",
      "C:\\Users\\Jane Doe\\app\\src\\main.rs:2:18",
      5,
    ],
    [" --> my dir/a.py:1:8", "my dir/a.py:1:8", 5],
    [" --> /tmp/my dir/stubs/a.pyi:2:1", "/tmp/my dir/stubs/a.pyi:2:1", 5],
    [" --> my dir/lib.zig:11:2", "my dir/lib.zig:11:2", 5],
    ["  ┌─ my dir/doc.typ:3:5", "my dir/doc.typ:3:5", 5],
    ["  ┌─ /my dir/src/app.gleam:3:5", "/my dir/src/app.gleam:3:5", 5],
  ])("opens a spaced path after a diagnostic arrow in %j", (line, text, start) => {
    expect(extractTerminalLinks(line, "/w")).toMatchObject([
      { kind: "path", text, start, end: start + text.length },
    ]);
  });

  it.each([
    ["== [my dir/a.sql] FAIL", "my dir/a.sql", ["dir/a.sql"]],
    [
      "== [/tmp/my dir/models/a.sql] PASS",
      "/tmp/my dir/models/a.sql",
      ["/tmp/my", "dir/models/a.sql"],
    ],
    ["== [src/a.ts src/b.ts]", "src/a.ts src/b.ts", ["src/a.ts", "src/b.ts"]],
  ])("keeps the paths inside a bracketed field in %j", (line, text, inner) => {
    const links = extractTerminalLinks(line, "/w");
    expect(links).toMatchObject([{ kind: "path", text, start: 4, end: 4 + text.length }]);
    expect(innerTexts(links[0]!)).toEqual(inner);
  });

  it("leaves a bare name in brackets that is not a valgrind frame unlinked", () => {
    expect(extractTerminalLinks("see the notes (notes.md:3)")).toEqual([]);
  });

  it("keeps the single path link of a valgrind frame", () => {
    expect(extractTerminalLinks("==12==    at 0x401136: f (src/w.c:3)")).toEqual([
      { kind: "path", text: "src/w.c:3", start: 26, end: 35 },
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
    ["sed: file my app/fix.sed line 2: unknown command: `k'", "my app/fix.sed"],
    ["sed: file /tmp/my app/fix.sed line 2: unknown command: `k'", "/tmp/my app/fix.sed"],
  ])("opens the spaced script path of the GNU sed error %j at its line", (line, path) => {
    expect(extractTerminalLinks(line, "/tmp")).toMatchObject([
      { kind: "path", text: `${path}:2`, start: 10, end: 10 + path.length },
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

  it.each([
    ["gawk: my app/sum.awk:3: x = (", "my app/sum.awk:3", "my app/sum.awk:3"],
    ["gawk: /tmp/my app/sum.awk:3: x = (", "/tmp/my app/sum.awk:3", "/tmp/my app/sum.awk:3"],
    ["mawk: my app/m.awk: line 1: missing ) near end of line", "my app/m.awk", "my app/m.awk:1"],
    ["gawk: my prog.awk:3: x = (", "my prog.awk:3", "my prog.awk:3"],
  ])("opens the spaced program path of the awk error %j at its line", (line, path, text) => {
    const start = line.indexOf(path);
    expect(extractTerminalLinks(line, "/tmp")).toMatchObject([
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

  it.each([
    ['psql:my app/setup.sql:2: ERROR:  syntax error at or near "selec"', "my app/setup.sql:2"],
    [
      'psql:/tmp/my app/setup.sql:2: ERROR:  syntax error at or near "selec"',
      "/tmp/my app/setup.sql:2",
    ],
  ])("opens the spaced script path of the psql error %j at its line", (line, text) => {
    expect(extractTerminalLinks(line, "/tmp")).toMatchObject([
      { kind: "path", text, start: 5, end: 5 + text.length },
    ]);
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

  it("opens the spaced document path of an xmllint error at its line", () => {
    expect(
      extractTerminalLinks(
        "my app/bad.xml:3: parser error : Opening and ending tag mismatch: b line 2 and a",
        "/work",
      ),
    ).toMatchObject([{ kind: "path", text: "my app/bad.xml:3", start: 0, end: 16 }]);
  });

  it.each([
    ["compilation error: file bad.xsl line 4 element bogus", "bad.xsl:4", 24, 31],
    ["runtime error: file bad.xsl line 3 element value-of", "bad.xsl:3", 20, 27],
    ["compilation error: file my dir/bad.xsl line 4 element bogus", "my dir/bad.xsl:4", 24, 38],
  ])("opens the stylesheet of the xsltproc error %j at its line", (line, text, start, end) => {
    expect(extractTerminalLinks(line)).toMatchObject([{ kind: "path", text, start, end }]);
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

  it.each([
    ["my dir/notes.txt:1: teh ==> the", "my dir/notes.txt:1"],
    ["/tmp/my dir/notes.txt:1: teh ==> the", "/tmp/my dir/notes.txt:1"],
  ])("opens the spaced file of the codespell typo %j at its line", (line, text) => {
    expect(
      extractTerminalLinks(line).map(({ text, start, end }) => ({ text, start, end })),
    ).toEqual([{ text, start: 0, end: text.length }]);
  });

  it.each([
    ["> /w/my dir/p.py(2)<module>()", "/w/my dir/p.py", 2],
    ["> /w/my dir/q.py(2)C()->None", "/w/my dir/q.py", 2],
    ["  /w/my script.py(4)<module>()", "/w/my script.py", 4],
    ["> C:\\my dir\\w.pyw(3)main()", "C:\\my dir\\w.pyw", 3],
  ])("opens the spaced script of the pdb frame %j at its line", (line, path, row) => {
    const text = `${path}(${row})`;
    expect(
      extractTerminalLinks(line).map(({ text, start, end, fallback }) => ({
        text,
        start,
        end,
        fallback: fallback?.text,
      })),
    ).toEqual([{ text, start: 2, end: 2 + text.length, fallback: `${path}:${row}` }]);
  });

  it.each([
    [
      '  /w/my dir/l.py:2:10 - error: Type "Literal[\'a\']" is not assignable to declared type "int"',
      "/w/my dir/l.py:2:10",
    ],
    [
      '  /w/my dir/l.py:1:8 - warning: Import "yaml" could not be resolved from source',
      "/w/my dir/l.py:1:8",
    ],
  ])("opens the spaced file of the pyright diagnostic %j at its position", (line, text) => {
    expect(
      extractTerminalLinks(line).map(({ text, start, end }) => ({ text, start, end })),
    ).toEqual([{ text, start: 2, end: 2 + text.length }]);
  });

  it.each([
    [" ❯ tests/my dir/a.test.ts:3:13", "tests/my dir/a.test.ts:3:13", 3],
    [" ❯ helper tests/my dir/util.ts:2:9", "tests/my dir/util.ts:2:9", 10],
  ])("opens the spaced file of the Vitest error frame %j at its position", (line, text, start) => {
    expect(
      extractTerminalLinks(line).map(({ text, start, end }) => ({ text, start, end })),
    ).toEqual([{ text, start, end: start + text.length }]);
    expect(resolveTerminalLinkTarget(text, "/w")).toBe(`/w/${text}`);
  });

  it.each([
    [
      "my dir/t.rb:1:1: C: [Correctable] Style/FrozenStringLiteralComment: Missing frozen string literal comment.",
      "my dir/t.rb:1:1",
    ],
    [
      "my dir/t.rb:2:3: W: Lint/UselessAssignment: Useless assignment to variable - x.",
      "my dir/t.rb:2:3",
    ],
    [
      "/tmp/my dir/t.rb:3:8: C: [Correctable] Style/StringLiterals: Prefer single-quoted strings when you don't need string interpolation or special symbols.",
      "/tmp/my dir/t.rb:3:8",
    ],
  ])("opens the spaced file of the RuboCop offense %j at its position", (line, text) => {
    const [link] = extractTerminalLinks(line);
    expect(link && { text: link.text, start: link.start, end: link.end }).toEqual({
      text,
      start: 0,
      end: text.length,
    });
  });

  it.each([
    [
      "my dir/a.py:1:0: C0114: Missing module docstring (missing-module-docstring)",
      "my dir/a.py:1:0",
    ],
    ["/tmp/my dir/a.py:1:0: W0611: Unused import os (unused-import)", "/tmp/my dir/a.py:1:0"],
    ["C:\\my dir\\a.py:1:0: C0114: Missing module docstring", "C:\\my dir\\a.py:1:0"],
    ["my file.py:3:4: E0602: Undefined variable 'x' (undefined-variable)", "my file.py:3:4"],
  ])("opens the spaced file of the pylint message %j at its position", (line, text) => {
    const [link] = extractTerminalLinks(line);
    expect(link && { text: link.text, start: link.start, end: link.end }).toEqual({
      text,
      start: 0,
      end: text.length,
    });
  });

  it.each([
    [
      "my dir/Dockerfile:1 DL3006 warning: Always tag the version of an image explicitly",
      "my dir/Dockerfile:1",
      ["dir/Dockerfile:1"],
    ],
    [
      "./my dir/Dockerfile:2 DL3003 warning: Use WORKDIR to switch to a directory",
      "./my dir/Dockerfile:2",
      ["./my", "dir/Dockerfile:2"],
    ],
    [
      "/tmp/my dir/Dockerfile:2 SC2164 warning: Use 'cd ... || exit' or 'cd ... || return' in case cd fails.",
      "/tmp/my dir/Dockerfile:2",
      ["/tmp/my", "dir/Dockerfile:2"],
    ],
  ])(
    "opens the spaced Dockerfile of the hadolint rule %j, with its bare paths as fallbacks",
    (line, text, inner) => {
      expect(
        extractTerminalLinks(line).map((link) => [
          link.text,
          link.start,
          (link.inner ?? []).map((path) => path.text),
        ]),
      ).toEqual([[text, 0, inner]]);
    },
  );

  it.each([
    ["TestA#test_eq [t_test.rb:4]:", "t_test.rb:4", []],
    ["TestA#test_eq [my dir/t_test.rb:4]:", "my dir/t_test.rb:4", ["dir/t_test.rb:4"]],
    [
      "TestA#test_eq [/tmp/my dir/t_test.rb:4]:",
      "/tmp/my dir/t_test.rb:4",
      ["/tmp/my", "dir/t_test.rb:4"],
    ],
    ["A#test_0001_adds one [my dir/a_test.rb:6]:", "my dir/a_test.rb:6", ["dir/a_test.rb:6"]],
  ])("opens the Ruby test of the minitest failure %j at its line", (line, text, inner) => {
    expect(
      extractTerminalLinks(line).map((link) => [
        link.text,
        link.start,
        (link.inner ?? []).map((path) => path.text),
      ]),
    ).toEqual([[text, line.indexOf(text), inner]]);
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
    [
      "troff:/tmp/a372/plain/ls.1:3: warning: name 'bogus' not defined [-w mac]",
      "/tmp/a372/plain/ls.1:3",
    ],
    ["pic:p.ms:3: error: newline in string", "p.ms:3"],
    ["eqn:e.ms:1: error: syntax error", "e.ms:1"],
    ["refer:r.ms:2: error: unknown command 'foo'", "r.ms:2"],
  ])("opens the document of the roff diagnostic %j at its line", (line, text) => {
    const start = line.indexOf(text);
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start, end: start + text.length },
    ]);
  });

  it.each([
    ["mandoc: my dir/ls.1:4:2: ERROR: skipping unknown macro: .BOGUS", "my dir/ls.1:4:2"],
    ["mandoc: /tmp/my dir/ls.1:4:2: ERROR: skipping unknown macro: .BOGUS", "/tmp/my dir/ls.1:4:2"],
  ])("opens the spaced document of the mandoc message %j at its line", (line, text) => {
    expect(
      extractTerminalLinks(line)
        .filter((match) => match.start === 8)
        .map(({ text, start, end }) => ({ text, start, end })),
    ).toEqual([{ text, start: 8, end: 8 + text.length }]);
  });

  it.each([
    ["troff:my dir/ls.1:3: warning: name 'bogus' not defined [-w mac]", "my dir/ls.1:3"],
    [
      "troff:/tmp/a372/my dir/ls.1:3: warning: name 'bogus' not defined [-w mac]",
      "/tmp/a372/my dir/ls.1:3",
    ],
    ["tbl:my dir/t.ms:4: error: unexpected end of input", "my dir/t.ms:4"],
    [
      "soelim:./my dir/s.ms:1: error: cannot open 'nosuch.ms': No such file or directory",
      "./my dir/s.ms:1",
    ],
  ])("opens the spaced document of the groff message %j at its line", (line, text) => {
    const start = line.indexOf(":") + 1;
    expect(
      extractTerminalLinks(line)
        .filter((match) => match.start === start)
        .map(({ text, start, end }) => ({ text, start, end })),
    ).toEqual([{ text, start, end: start + text.length }]);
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
    [
      "Warning 26 in my dir/doc.tex line 3: You ought to remove spaces in front of punctuation.",
      "my dir/doc.tex",
    ],
    ["Warning 1 in /w/my dir/doc.tex line 4: Command terminated with space.", "/w/my dir/doc.tex"],
  ])("opens the LaTeX file of the ChkTeX message %j at its line", (line, path) => {
    const row = /line (\d+)/u.exec(line)?.[1];
    expect(extractTerminalLinks(line)).toMatchObject([
      {
        kind: "path",
        text: `${path}:${row}`,
        start: line.indexOf(path),
        end: line.indexOf(path) + path.length,
      },
    ]);
  });

  it.each([
    ["  from my dir/r.cr:2:3 in 'f'", "my dir/r.cr:2:3"],
    ["  from /w/my dir/r.cr:2:3 in 'f'", "/w/my dir/r.cr:2:3"],
  ])("opens the spaced source of the Crystal stack frame %j at its position", (line, text) => {
    expect(
      extractTerminalLinks(line).map(({ text, start, end }) => ({ text, start, end })),
    ).toEqual([{ text, start: 7, end: 7 + text.length }]);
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

  it.each([
    [
      "my dir/a.cc:2:  Line ends in whitespace.  Consider deleting these extra spaces.  [whitespace/end_of_line] [4]",
      "my dir/a.cc:2",
    ],
    ["./my dir/a.cc:3:  Missing space after ,  [whitespace/comma] [3]", "./my dir/a.cc:3"],
    ["/tmp/my dir/a.cc:3:  Missing space before {  [whitespace/braces] [5]", "/tmp/my dir/a.cc:3"],
  ])("opens the spaced file of the cpplint error %j at its line", (line, text) => {
    expect(
      extractTerminalLinks(line)
        .filter((match) => match.start === 0)
        .map(({ text, start, end }) => ({ text, start, end })),
    ).toEqual([{ text, start: 0, end: text.length }]);
  });

  it.each([
    [
      "/tmp/my dir/t.swift:1:5: error: Identifier Name Violation: Variable name 'x' should be between 3 and 40 characters long (identifier_name)",
      "/tmp/my dir/t.swift:1:5",
    ],
    [
      "/tmp/my dir/t.swift:1:11: warning: Trailing Semicolon Violation: Lines should not have trailing semicolons (trailing_semicolon)",
      "/tmp/my dir/t.swift:1:11",
    ],
  ])("opens the spaced file of the SwiftLint violation %j at its position", (line, text) => {
    expect(
      extractTerminalLinks(line).map(({ text, start, end }) => ({ text, start, end })),
    ).toEqual([{ text, start: 0, end: text.length }]);
  });

  it.each([
    ["a_test.cc:3: Failure", "a_test.cc:3"],
    ["c_test.cpp:2", "c_test.cpp:2"],
    ["d_test.cpp:3:", "d_test.cpp:3"],
    ["bad.c:3: error: ';' expected (got \"return\")", "bad.c:3"],
  ])("opens the C or C++ source of the test or tcc failure %j at its line", (line, text) => {
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start: 0, end: text.length },
    ]);
  });

  it.each([
    ["my dir/a_test.cc:3: Failure", "my dir/a_test.cc:3", ["dir/a_test.cc:3"]],
    ["/tmp/my dir/a_test.cc:3: Failure", "/tmp/my dir/a_test.cc:3", ["/tmp/my", "dir/a_test.cc:3"]],
    [
      "my dir/d_test.cpp:4: ERROR: CHECK( 1 == 2 ) is NOT correct!",
      "my dir/d_test.cpp:4",
      ["dir/d_test.cpp:4"],
    ],
    ["my tests/t.cpp:4: FAILED:", "my tests/t.cpp:4", ["tests/t.cpp:4"]],
    ["/tmp/my tests/t.cpp:4: FAILED:", "/tmp/my tests/t.cpp:4", ["/tmp/my", "tests/t.cpp:4"]],
    [
      "/tmp/my tests/t.cpp:4: failed: x == 2 for: 1 == 2",
      "/tmp/my tests/t.cpp:4",
      ["/tmp/my", "tests/t.cpp:4"],
    ],
  ])(
    "opens the spaced source of the test failure %j, with its bare paths as fallbacks",
    (line, text, inner) => {
      expect(
        extractTerminalLinks(line).map((link) => [
          link.text,
          link.start,
          (link.inner ?? []).map((path) => path.text),
        ]),
      ).toEqual([[text, 0, inner]]);
    },
  );

  it.each([
    ["see src/a.cc:3", "src/a.cc:3"],
    ["see docs/team’s-notes.md:3", "docs/team’s-notes.md:3"],
    ["my dir/file.zig:5", "dir/file.zig:5"],
  ])(
    "offers both readings when the first word might be part of the folder in %j",
    (text, shorter) => {
      expect(extractTerminalLinks(text)).toEqual([
        {
          kind: "path",
          text,
          start: 0,
          end: text.length,
          inner: [{ kind: "path", text: shorter, start: text.indexOf(shorter), end: text.length }],
        },
      ]);
    },
  );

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
    [
      'my dir/README.rst:4: (ERROR/3) Content block expected for the "note" directive; none found.',
      "my dir/README.rst:4",
    ],
    [
      'my dir/README.rst:4: D000 Content block expected for the "note" directive; none found.',
      "my dir/README.rst:4",
    ],
    [
      '/tmp/my dir/README.rst:4: (ERROR/3) Content block expected for the "note" directive; none found.',
      "/tmp/my dir/README.rst:4",
    ],
  ])("opens the spaced file of the Docutils or doc8 message %j at its line", (line, text) => {
    expect(
      extractTerminalLinks(line)
        .filter((match) => match.start === 0)
        .map(({ text, start, end }) => ({ text, start, end })),
    ).toEqual([{ text, start: 0, end: text.length }]);
  });

  it.each([
    ["my dir/bad.py:1 at module level:", "my dir/bad.py:1"],
    ["my dir/bad.py:1 in public function `f`:", "my dir/bad.py:1"],
    ["/tmp/my dir/bad.py:1 in public function `f`:", "/tmp/my dir/bad.py:1"],
    ["my file.py:1 at module level:", "my file.py:1"],
  ])("opens the spaced file of the pydocstyle message %j at its line", (line, text) => {
    expect(
      extractTerminalLinks(line)
        .filter((match) => match.start === 0)
        .map(({ text, start, end }) => ({ text, start, end })),
    ).toEqual([{ text, start: 0, end: text.length }]);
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
    ["m2.i:2: Error: Syntax error in input(1).", "m2.i:2"],
    ["ex.i:3: Warning 401: Nothing known about base class 'Foo'. Ignored.", "ex.i:3"],
  ])("opens the file of the SWIG message %j at its line", (line, text) => {
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start: 0, end: text.length },
    ]);
  });

  it.each([
    ["my dir/m.i:3: Error: Syntax error in input(1).", "my dir/m.i:3", ["dir/m.i:3"]],
    ["./my dir/m.i:3: Error: Syntax error in input(1).", "./my dir/m.i:3", ["./my", "dir/m.i:3"]],
    [
      "/tmp/my dir/ex.i:2: Warning 401: Nothing known about base class 'Bar'. Ignored.",
      "/tmp/my dir/ex.i:2",
      ["/tmp/my", "dir/ex.i:2"],
    ],
  ])(
    "opens the spaced file of the SWIG message %j, with its bare paths as fallbacks",
    (line, text, inner) => {
      expect(
        extractTerminalLinks(line).map((link) => [
          link.text,
          link.start,
          (link.inner ?? []).map((path) => path.text),
        ]),
      ).toEqual([[text, 0, inner]]);
    },
  );

  it.each([
    ["my dir/u.c:4:7", ["dir/u.c:4:7"]],
    ["./my dir/u.c:4:7", ["./my", "dir/u.c:4:7"]],
    ["/tmp/my dir/u.c:4:7", ["/tmp/my", "dir/u.c:4:7"]],
  ])(
    "opens the spaced source of the UBSan error %j, with its bare paths as fallbacks",
    (text, inner) => {
      const line = `${text}: runtime error: signed integer overflow: 2147483647 + 1 cannot be represented`;
      expect(
        extractTerminalLinks(line).map((link) => [
          link.text,
          link.start,
          (link.inner ?? []).map((path) => path.text),
        ]),
      ).toEqual([[text, 0, inner]]);
    },
  );

  it.each([
    [
      "SUMMARY: AddressSanitizer: heap-use-after-free my dir/a.c:5 in main",
      "my dir/a.c:5",
      ["dir/a.c:5"],
    ],
    [
      "SUMMARY: UndefinedBehaviorSanitizer: undefined-behavior /tmp/my dir/u.c:4:7 in ",
      "/tmp/my dir/u.c:4:7",
      ["/tmp/my", "dir/u.c:4:7"],
    ],
  ])(
    "opens the spaced source of the sanitizer summary %j, with its bare paths as fallbacks",
    (line, text, inner) => {
      expect(
        extractTerminalLinks(line).map((link) => [
          link.text,
          link.start,
          (link.inner ?? []).map((path) => path.text),
        ]),
      ).toEqual([[text, line.indexOf(text), inner]]);
    },
  );

  it.each([
    ["my dir/T.hs:2:7-9: Warning: Redundant bracket", "my dir/T.hs:2:7", ["dir/T.hs:2:7"]],
    [
      "/tmp/my dir/T.hs:3:9-22: Suggestion: Avoid lambda",
      "/tmp/my dir/T.hs:3:9",
      ["/tmp/my", "dir/T.hs:3:9"],
    ],
    ["src/my dir/T.hs:4:1: Error: Parse error", "src/my dir/T.hs:4:1", ["src/my", "dir/T.hs:4:1"]],
  ])(
    "opens the spaced Haskell file of the HLint hint %j, with its bare paths as fallbacks",
    (line, text, inner) => {
      expect(
        extractTerminalLinks(line).map((link) => [
          link.text,
          link.start,
          (link.inner ?? []).map((path) => path.text),
        ]),
      ).toEqual([[text, line.indexOf(text), inner]]);
    },
  );

  it.each([
    [
      "my dir/a.js:2:1 lint/style/useConst  FIXABLE  ━━━━━━━━━━━━━━━━━━━━",
      "my dir/a.js:2:1",
      ["dir/a.js:2:1"],
    ],
    [
      "/tmp/my dir/p.js:1:7 parse ━━━━━━━━━━━━━━━━━━━━",
      "/tmp/my dir/p.js:1:7",
      ["/tmp/my", "dir/p.js:1:7"],
    ],
    ["src/my dir/f.ts format ━━━━━━━━━━━━━━━━━━━━", "src/my dir/f.ts", ["src/my", "dir/f.ts"]],
  ])(
    "opens the spaced file of the Biome diagnostic header %j, with its bare paths as fallbacks",
    (line, text, inner) => {
      const [link] = extractTerminalLinks(line);
      expect([link?.text, link?.start, (link?.inner ?? []).map((path) => path.text)]).toEqual([
        text,
        line.indexOf(text),
        inner,
      ]);
    },
  );

  it.each([
    ["./spec/my dir/a_spec.rb:2", ["./spec/my", "dir/a_spec.rb:2"]],
    ["/tmp/spec/my dir/a_spec.rb:2", ["/tmp/spec/my", "dir/a_spec.rb:2"]],
  ])("opens the spaced spec of the RSpec rerun line for %j at its line", (text, inner) => {
    expect(
      extractTerminalLinks(`rspec ${text} # A eq`).map((link) => [
        link.text,
        link.start,
        (link.inner ?? []).map((path) => path.text),
      ]),
    ).toEqual([[text, 6, inner]]);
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

  it.each([
    [
      "possible bashism in my dir/b.sh line 3 ('function' is useless):",
      "my dir/b.sh",
      ["dir/b.sh:3"],
    ],
    [
      "possible bashism in ./my dir/b.sh line 3 ($RANDOM):",
      "./my dir/b.sh",
      ["./my", "dir/b.sh:3"],
    ],
    [
      "possible bashism in /tmp/my dir/b.sh line 3 ('function' is useless):",
      "/tmp/my dir/b.sh",
      ["/tmp/my", "dir/b.sh:3"],
    ],
  ])(
    "opens the spaced script of the checkbashisms warning %j, with its bare paths as fallbacks",
    (line, path, inner) => {
      expect(
        extractTerminalLinks(line).map((link) => [
          link.text,
          link.start,
          (link.inner ?? []).map((match) => match.text),
        ]),
      ).toEqual([[`${path}:3`, 20, inner]]);
    },
  );

  it("opens the source file of a flawfinder hit at its line", () => {
    expect(extractTerminalLinks("bad.c:2:  [5] (buffer) gets:")).toEqual([
      { kind: "path", text: "bad.c:2", start: 0, end: 7 },
    ]);
  });

  it.each([
    ["my app/bad.c:2:  [5] (buffer) gets:", "my app/bad.c:2", ["app/bad.c:2"]],
    ["/tmp/my app/bad.c:2:  [2] (buffer) char:", "/tmp/my app/bad.c:2", ["/tmp/my", "app/bad.c:2"]],
    ["worker - src/bad.c:2:  [5] (buffer) gets:", "worker - src/bad.c:2", ["src/bad.c:2"]],
  ])(
    "opens the spaced source path of the flawfinder hit %j, with its bare paths as fallbacks",
    (line, text, inner) => {
      expect(
        extractTerminalLinks(line).map((link) => [
          link.text,
          link.start,
          (link.inner ?? []).map((path) => path.text),
        ]),
      ).toEqual([[text, 0, inner]]);
    },
  );

  it.each([
    [" my app/bad.c:2:  [5] (buffer) gets:", 1],
    ["my app/bad.c:2: [5] (buffer) gets:", 0],
  ])("keeps the whole path regardless of diagnostic indentation in %j", (line, start) => {
    expect(extractTerminalLinks(line)).toMatchObject([
      {
        kind: "path",
        text: "my app/bad.c:2",
        start,
        end: start + 14,
        inner: [{ text: "app/bad.c:2", start: start + 3, end: start + 14 }],
      },
    ]);
  });

  it.each([
    ["bad.v:3: syntax error", "bad.v:3"],
    ["top.sv:2: error: Could not find variable ``x'' in ``top''", "top.sv:2"],
    ["my dir/bad.v:3: syntax error", "my dir/bad.v:3"],
    ["my dir/undecl.sv:2: error: Could not find variable ``y'' in ``t''", "my dir/undecl.sv:2"],
  ])("opens the Verilog file of the Icarus Verilog error %j at its line", (line, text) => {
    expect(
      extractTerminalLinks(line).map(({ kind, text, start, end }) => ({ kind, text, start, end })),
    ).toEqual([{ kind: "path", text, start: 0, end: text.length }]);
  });

  it.each<[string, string, string?]>([
    ["Error: g.dot: syntax error in line 3 near '->'", "g.dot"],
    ["Error: graphs/g.gv: syntax error in line 3 near '->'", "graphs/g.gv"],
    ["Error: my app/g.dot: syntax error in line 3 near ';'", "my app/g.dot"],
    ["Error: /tmp/my app/g.dot: syntax error in line 3 near ';'", "/tmp/my app/g.dot"],
    [
      "Error: /work/My App/diagrams/my graph.dot: syntax error in line 3 near ';'",
      "/work/My App/diagrams/my graph.dot",
      "/work/My App",
    ],
  ])("opens the graph file of the Graphviz error %j at its line", (line, path, folder) => {
    expect(extractTerminalLinks(line, folder)).toMatchObject([
      { kind: "path", text: `${path}:3`, start: 7, end: 7 + path.length },
    ]);
  });

  it.each([
    "Error: <stdin>: syntax error in line 3 near ';'",
    "Error:  g.dot: syntax error in line 3 near ';'",
  ])("does not open a Graphviz error line without a plain leading file name %j", (line) => {
    expect(extractTerminalLinks(line)).toEqual([]);
  });

  it.each([
    ["error: parse error near line 3 of file /home/dev/a.m", "/home/dev/a.m", "3"],
    ["error: parse error near line 3 of file /my dir/a.m", "/my dir/a.m", "3"],
    [
      String.raw`error: parse error near line 3 of file C:\my dir\a.m`,
      String.raw`C:\my dir\a.m`,
      "3",
    ],
    ["I was expecting a `,' or a `}'---line 3 of file refs.bib", "refs.bib", "3"],
    ["--line 5 of file bib/refs.bib", "bib/refs.bib", "5"],
  ])("opens the file of the Octave or BibTeX error %j at its line", (line, path, row) => {
    const start = line.length - path.length;
    expect(extractTerminalLinks(line)).toMatchObject([
      { kind: "path", text: `${path}:${row}`, start, end: line.length },
    ]);
  });

  it.each([
    ["a.groovy: 3: unexpected token: = @ line 3, column 13.", "a.groovy"],
    ["src/a.groovy: 3: unexpected token: = @ line 3, column 13.", "src/a.groovy"],
    ["/home/dev/a.groovy: 3: unexpected token: = @ line 3, column 13.", "/home/dev/a.groovy"],
  ])("opens the script of the groovyc error %j at its line", (line, path) => {
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text: `${path}:3`, start: 0, end: path.length },
    ]);
  });

  it.each([
    ["my dir/a.groovy: 3: Unexpected input: '(' @ line 3, column 8.", "my dir/a.groovy"],
    [
      "/home/dev/my app/a.groovy: 3: Unexpected input: '(' @ line 3, column 8.",
      "/home/dev/my app/a.groovy",
    ],
  ])("opens the spaced script of the groovyc error %j at its line", (line, path) => {
    expect(extractTerminalLinks(line)[0]).toMatchObject({
      kind: "path",
      text: `${path}:3`,
      start: 0,
      end: path.length,
    });
  });

  it("leaves a bare name before `: 3: ` without Groovy's own line unlinked", () => {
    expect(extractTerminalLinks("notes.txt: 3: meet @ line 4, column 1.")).toEqual([]);
  });

  it.each([
    ["fatal: bad config line 10 in file .git/config", ".git/config", "10"],
    ["fatal: bad config line 2 in file .gitmodules", ".gitmodules", "2"],
    ["fatal: bad config line 1 in file /home/dev/.gitconfig", "/home/dev/.gitconfig", "1"],
    ["fatal: bad config line 1 in file my dir/cfg", "my dir/cfg", "1"],
    ["fatal: bad config line 1 in file /home/my home/.gitconfig", "/home/my home/.gitconfig", "1"],
    ["fatal: bad config line 1 in file C:/Users/A B/.gitconfig", "C:/Users/A B/.gitconfig", "1"],
    [
      String.raw`fatal: bad config line 1 in file C:\Users\A B\.gitconfig`,
      String.raw`C:\Users\A B\.gitconfig`,
      "1",
    ],
  ])("opens the file of the Git config error %j at its line", (line, path, row) => {
    const start = line.length - path.length;
    expect(extractTerminalLinks(line)).toMatchObject([
      { kind: "path", text: `${path}:${row}`, start, end: line.length },
    ]);
  });

  it("does not read a line from prose that ends in `in file`", () => {
    const line = "Found literal --line 5 in file src/a.ts";
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text: "src/a.ts", start: line.length - "src/a.ts".length, end: line.length },
    ]);
  });

  it.each([
    ["notes.md:3: parser error in the plan", "notes.md:3"],
    ["Makefile:2: warning: overriding recipe", "Makefile:2"],
    ["Makefile:2: warning: overriding recipe for target 'all", "Makefile:2"],
  ])("recognizes a location independently of the message in %j", (line, text) => {
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start: 0, end: text.length },
    ]);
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
    ["a.texi:6: unknown command `foo'", "a.texi:6"],
    ["manual.texinfo:3: @xref reference to nonexistent node `Nowhere'", "manual.texinfo:3"],
    ["a.txi:4: unmatched `@end itemize'", "a.txi:4"],
  ])("opens the Texinfo manual in %j at its line", (line, text) => {
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start: 0, end: text.length },
    ]);
  });

  it("leaves a Texinfo manual name without a line message unlinked", () => {
    expect(extractTerminalLinks("see a.texi:6 for details")).toEqual([]);
  });

  it("opens the ninja build file at its line", () => {
    expect(
      extractTerminalLinks("ninja: error: build.ninja:4: expected '=', got identifier"),
    ).toEqual([{ kind: "path", text: "build.ninja:4", start: 14, end: 27 }]);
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
    ["lua: my dir/t.lua:2: boom", "my dir/t.lua:2", ["dir/t.lua:2"]],
    ["luac: my dir/s.lua:1: unexpected symbol near '='", "my dir/s.lua:1", ["dir/s.lua:1"]],
    ["luajit: my dir/t.lua:2: boom", "my dir/t.lua:2", ["dir/t.lua:2"]],
    ["lua: /tmp/my dir/t.lua:2: boom", "/tmp/my dir/t.lua:2", ["/tmp/my", "dir/t.lua:2"]],
    ["\tmy dir/t.lua:2: in main chunk", "my dir/t.lua:2", ["dir/t.lua:2"]],
    ["        my dir/t.lua:2: in main chunk", "my dir/t.lua:2", ["dir/t.lua:2"]],
    ["lua: my file.lua:3: boom", "my file.lua:3", ["file.lua:3"]],
    ["\tmy file.lua:3: in function 'f'", "my file.lua:3", ["file.lua:3"]],
  ])("opens the spaced Lua script in %j, with its bare paths as fallbacks", (line, text, inner) => {
    expect(
      extractTerminalLinks(line).map((link) => [
        link.text,
        link.start,
        (link.inner ?? []).map((path) => path.text),
      ]),
    ).toEqual([[text, line.indexOf(text), inner]]);
  });

  it.each([
    [
      "thread 'tests::eq' (13029533) panicked at my crate/src/lib.rs:6:9:",
      "my crate/src/lib.rs:6:9",
      ["crate/src/lib.rs:6:9"],
    ],
    [
      "thread 'main' panicked at /tmp/my crate/src/main.rs:2:5:",
      "/tmp/my crate/src/main.rs:2:5",
      ["/tmp/my", "crate/src/main.rs:2:5"],
    ],
    [
      "thread 'main' panicked at 'boom', my dir/src/main.rs:12:5",
      "my dir/src/main.rs:12:5",
      ["dir/src/main.rs:12:5"],
    ],
    ["thread 'main' panicked at my file.rs:6:9:", "my file.rs:6:9", ["file.rs:6:9"]],
  ])(
    "opens the spaced Rust source of the panic %j, with its bare paths as fallbacks",
    (line, text, inner) => {
      expect(
        extractTerminalLinks(line).map((link) => [
          link.text,
          link.start,
          (link.inner ?? []).map((path) => path.text),
        ]),
      ).toEqual([[text, line.indexOf(text), inner]]);
    },
  );

  it.each([
    ["Main.hx:3: characters 5-8 : Unknown identifier : foo", "Main.hx:3"],
    ["Main.hx:5: hello", "Main.hx:5"],
  ])("opens the Haxe file in %j at its line", (line, text) => {
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start: 0, end: text.length },
    ]);
  });

  it.each([
    ["    t.exs:4: (file)", "t.exs:4"],
    ["    foo.ex:3: Foo.run/1", "foo.ex:3"],
  ])("opens the Elixir script in the stack frame %j at its line", (line, text) => {
    const start = line.indexOf(text);
    expect(extractTerminalLinks(line)).toContainEqual({
      kind: "path",
      text,
      start,
      end: start + text.length,
    });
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
    [
      "m4:my dir/a.m4:3: cannot open `nope.m4': No such file or directory",
      "my dir/a.m4:3",
      ["dir/a.m4:3"],
    ],
    [
      "m4:/tmp/my dir/a.m4:4: non-numeric argument to builtin `divert'",
      "/tmp/my dir/a.m4:4",
      ["/tmp/my", "dir/a.m4:4"],
    ],
    ["m4:my macros.m4:3: cannot open", "my macros.m4:3", ["macros.m4:3"]],
  ])("opens the spaced m4 input in %j, with its bare paths as fallbacks", (line, text, inner) => {
    expect(
      extractTerminalLinks(line).map((link) => [
        link.text,
        link.start,
        (link.inner ?? []).map((path) => path.text),
      ]),
    ).toEqual([[text, line.indexOf(text), inner]]);
  });

  it("leaves m4's standard input unlinked", () => {
    expect(extractTerminalLinks("m4:stdin:1: non-numeric argument to builtin `divert'")).toEqual(
      [],
    );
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

  it("opens the Scala file in a scalac error at its line", () => {
    expect(extractTerminalLinks("b.scala:2: error: type mismatch;")).toEqual([
      { kind: "path", text: "b.scala:2", start: 0, end: 9 },
    ]);
  });

  it("leaves a Java file name without a line message unlinked", () => {
    expect(extractTerminalLinks("see Main.java:3 for details")).toEqual([]);
  });

  it.each([
    ["app.rb:12:in 'Object#greet': undefined local variable or method 'x'", "app.rb:12"],
    ["\tfrom deploy.rake:3:in 'block in <top (required)>'", "deploy.rake:3"],
    ["app.rb:12: warning: assigned but unused variable - x", "app.rb:12"],
    ["page.erb:2:in '<main>': undefined local variable or method 'nosuch' for main", "page.erb:2"],
    ["page.erb:2: syntax error found (SyntaxError)", "page.erb:2"],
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

  it.each(["see Makefile:2: *** missing separator", "make[1]: *** [Makefile:2: all] Error 1"])(
    "leaves the makefile in %j unlinked",
    (line) => {
      expect(extractTerminalLinks(line)).toEqual([]);
    },
  );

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
    ['sh -c "$ cat src/a.ts"', [["$ cat src/a.ts", ["src/a.ts"]]]],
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
    ["https://example.com/wiki/Dune_(2021)", "https://example.com/wiki/Dune_(2021)"],
    ["[(https://example.com/docs).]", "https://example.com/docs"],
    ["(note: (./src/app.ts).)", "./src/app.ts"],
    ["[https://example.com/a)b(c).]", "https://example.com/a)b(c)"],
  ])("trims only unbalanced closing delimiters from %s", (raw, text) => {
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
    [
      "[a](https://example.com/a)[b](https://example.com/b)",
      [
        { kind: "url", text: "https://example.com/a", start: 4, end: 25 },
        { kind: "url", text: "https://example.com/b", start: 30, end: 51 },
      ],
    ],
    [
      "[a](https://en.wikipedia.org/wiki/Foo_(bar))[b](src/b.ts)",
      [
        { kind: "url", text: "https://en.wikipedia.org/wiki/Foo_(bar)", start: 4, end: 43 },
        { kind: "path", text: "src/b.ts", start: 48, end: 56 },
      ],
    ],
    [
      "[a](https://example.com/?q[0]=1)[b](https://example.com/b)",
      [
        { kind: "url", text: "https://example.com/?q[0]=1", start: 4, end: 31 },
        { kind: "url", text: "https://example.com/b", start: 36, end: 57 },
      ],
    ],
    [
      "[a](<https://example.com/a)b>)[b](https://example.com/b)",
      [
        { kind: "url", text: "https://example.com/a)b", start: 5, end: 28 },
        { kind: "url", text: "https://example.com/b", start: 34, end: 55 },
      ],
    ],
    [
      "[a]( <https://example.com/a)b>)[b](https://example.com/b)",
      [
        { kind: "url", text: "https://example.com/a)b", start: 6, end: 29 },
        { kind: "url", text: "https://example.com/b", start: 35, end: 56 },
      ],
    ],
    [
      "[a](https://example.com/[x](y))[b](https://example.com/b)",
      [
        { kind: "url", text: "https://example.com/[x](y)", start: 4, end: 30 },
        { kind: "url", text: "https://example.com/b", start: 35, end: 56 },
      ],
    ],
    [
      "[p](C:\\proj\\app\\(marketing)\\page.tsx)[q](C:\\proj\\app\\(shop)\\layout.tsx)",
      [
        { kind: "path", text: "C:\\proj\\app\\(marketing)\\page.tsx", start: 4, end: 36 },
        { kind: "path", text: "C:\\proj\\app\\(shop)\\layout.tsx", start: 41, end: 70 },
      ],
    ],
  ])("finds adjacent Markdown links separately in %s", (line, expected) => {
    expect(extractTerminalLinks(line)).toEqual(expected);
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
    "file:///tmp/report.html#chapter:2",
    "file:///tmp/asset.png?size=large:2",
    "file:///tmp/asset.png?size=large",
  ])("keeps an ordinary file URL's query and fragment in %s", (url) => {
    const links = extractTerminalLinks(`open ${url}`);
    expect(links).toEqual([{ kind: "path", text: url, start: 5, end: 5 + url.length }]);
    expect(resolveTerminalLinkTarget(url, "/repo")).toBe(url);
  });

  it.each([
    [
      "    at load (/tmp/queue:old/source dir/index.js:14:6)",
      [
        [
          "/tmp/queue:old/source dir/index.js:14:6",
          13,
          52,
          "/tmp/queue:old/source",
          "dir/index.js:14:6",
        ],
      ],
    ],
    [
      "    at /tmp/a.js: see /tmp/b.js:3:4",
      [
        ["/tmp/a.js", 7, 16],
        ["/tmp/b.js:3:4", 22, 35],
      ],
    ],
    [
      "    at file:///tmp/a.mjs:1:2 /tmp/b.js:3:4",
      [
        ["file:///tmp/a.mjs#L1C2", 7, 28],
        ["/tmp/b.js:3:4", 29, 42],
      ],
    ],
  ])(
    "reads a colon in the Node stack frame %j as part of its path unless it ends one",
    (line, links) => {
      expect(
        extractTerminalLinks(line).map((link) => [
          link.text,
          link.start,
          link.end,
          ...(link.inner ?? []).map((path) => path.text),
        ]),
      ).toEqual(links);
    },
  );

  it.each([
    ["\t", "/tmp/my app/internal/store.go:7", " +0x1d"],
    ["        ", "/tmp/my app/internal/store.go:7", ""],
    ["\t", "C:/Program Files/Go/src/runtime/panic.go:770", " +0x132"],
  ])("opens the Go stack frame %j%s%s at its line", (prefix, frame, suffix) => {
    const links = extractTerminalLinks(`${prefix}${frame}${suffix}`, "/tmp/my app/cmd/server");
    expect(links.map(({ text, start, end }) => ({ text, start, end }))).toEqual([
      { text: frame, start: prefix.length, end: prefix.length + frame.length },
    ]);
  });

  it("keeps two paths separated by an arrow independently clickable", () => {
    expect(
      extractTerminalLinks("    /tmp/old.go -> /tmp/new.go:7").map((link) => link.text),
    ).toEqual(["/tmp/old.go", "/tmp/new.go:7"]);
  });

  it("keeps a quoted path whole on an indented line that ends like a Go frame", () => {
    expect(
      extractTerminalLinks('    /usr/bin/code -g "/tmp/my app/a.go" /tmp/b.go:7', "/repo").map(
        (link) => link.text,
      ),
    ).toEqual(["/usr/bin/code", "/tmp/my app/a.go", "/tmp/b.go:7"]);
  });

  it.each([
    "src/app/[id]/page.tsx:3:10",
    "node_modules/.pnpm/react@18.3.1/node_modules/react/index.js:12:5",
    "main.c:1:25",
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
      ["typecheck src/a.ts:3:7", "src/a.ts:3:7"],
    ],
    [
      String.raw`C:\Users\Jo Ann\Program.cs(3,5): error CS1002: ; expected`,
      String.raw`C:\Users\Jo Ann\Program.cs(3,5)`,
      [String.raw`C:\Users\Jo`, String.raw`Ann\Program.cs(3,5)`],
    ],
    [
      String.raw`    C:\Users\Jo Ann\Program.cs(3,5): error CS1002: ; expected`,
      String.raw`C:\Users\Jo Ann\Program.cs(3,5)`,
      [String.raw`C:\Users\Jo`, String.raw`Ann\Program.cs(3,5)`],
    ],
    [
      "src/my dir/foo.cpp(10): error C2065: 'x': undeclared identifier",
      "src/my dir/foo.cpp(10)",
      ["src/my", "dir/foo.cpp(10)"],
    ],
    ["Found 1 error in my file.ts:3", "my file.ts:3", ["file.ts:3"]],
    ["Found 1 error in src/my file.ts:3", "src/my file.ts:3", ["src/my"]],
    [
      "Found 2 errors in the same file, starting at: src/my file.ts:3",
      "src/my file.ts:3",
      ["src/my"],
    ],
    ["     2  src/my file.ts:3", "src/my file.ts:3", ["src/my"]],
  ])(
    "links the spaced compiler path in %j whole and keeps the paths inside it as fallbacks",
    (line, text, inner) => {
      expect(extractTerminalLinks(line).map((link) => [link.text, innerTexts(link)])).toEqual([
        [text, inner],
      ]);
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
    ["./src/data.csv:12:5:100", "./src/data.csv:12:5:100", "./src/data.csv:12:5"],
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
    [
      "core.exception.ArrayIndexError@",
      "app.d(3)",
      ": index [3] is out of bounds for array of length 0",
    ],
    ["core.exception.AssertError@", "/home/dev/my app/source/app.d(2)", ": Assertion failure"],
  ])("links the source of the uncaught D exception %s%s at its line", (name, text, rest) => {
    expect(extractTerminalLinks(`${name}${text}${rest}`)).toMatchObject([
      {
        kind: "path",
        text,
        start: name.length,
        end: name.length + text.length,
        fallback: {
          text: text.replace(/\((\d+)\)$/u, ":$1"),
          end: name.length + text.length,
        },
      },
    ]);
  });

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

  it.each([
    ['my dir/b.sh: 2: Syntax error: "then" unexpected', "my dir/b.sh", ["dir/b.sh:2"]],
    ["./my dir/c.sh: 2: foo_not_cmd: not found", "./my dir/c.sh", ["./my", "dir/c.sh:2"]],
    ["/tmp/my dir/c.sh: 2: foo_not_cmd: not found", "/tmp/my dir/c.sh", ["/tmp/my", "dir/c.sh:2"]],
  ])(
    "opens the spaced script of the dash error %j at its line, with its bare paths as fallbacks",
    (line, path, inner) => {
      expect(
        extractTerminalLinks(line).map((link) => [
          link.text,
          link.start,
          (link.inner ?? []).map((match) => match.text),
        ]),
      ).toEqual([[`${path}:2`, 0, inner]]);
    },
  );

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

  it("reads no Rollup position from a row the viewport cuts off", () => {
    expect(extractTerminalLinks("src/main.js (1:9)", undefined, true)).toEqual([
      { kind: "path", text: "src/main.js", start: 0, end: 11 },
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
    ["Breakpoint 1 at 0x112d: file my app/main.c, line 2.", "my app/main.c"],
    ["Temporary breakpoint 2 at 0x112d: file /work/my app/main.c, line 2.", "/work/my app/main.c"],
    ["Breakpoint 1 at 0x401530: file C:/work/my app/main.c, line 2.", "C:/work/my app/main.c"],
    [
      "Breakpoint 1 at 0x401530: file C:\\work\\my app\\main.c, line 2.",
      "C:\\work\\my app\\main.c",
    ],
  ])("opens the spaced source path of the gdb breakpoint %j at its line", (line, path) => {
    const start = line.indexOf(path);
    expect(extractTerminalLinks(line, "/work")).toMatchObject([
      { kind: "path", text: `${path}:2`, start, end: start + path.length },
    ]);
  });

  it.each([
    [
      "Fatal error: Could not open: file foo.txt not found: file App.swift, line 42",
      "App.swift",
      "42",
    ],
    ["Assertion failed: (x), function f, file a.c not found, file b.c, line 3.", "b.c", "3"],
    [
      "Fatal error: Unexpectedly found nil: file App/My Views/ContentView.swift, line 42",
      "App/My Views/ContentView.swift",
      "42",
    ],
  ])("links only the source path of the runtime error %j", (line, path, row) => {
    const start = line.lastIndexOf(path);
    expect(extractTerminalLinks(line, "/work")).toMatchObject([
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

  it("opens the spaced module of a webpack error at its line", () => {
    expect(
      extractTerminalLinks("ERROR in ./src/my dir/a.js 5:0-30").map((link) => [
        link.text,
        (link.inner ?? []).map((path) => path.text),
      ]),
    ).toEqual([["./src/my dir/a.js:5", ["./src/my", "dir/a.js"]]]);
  });

  it("opens the spaced script of a Node uncaught error header at its line", () => {
    const line = "/w/my dir/scripts/build.cjs:12";
    expect(
      extractTerminalLinks(line).map(({ text, start, end }) => ({ text, start, end })),
    ).toEqual([{ text: line, start: 0, end: line.length }]);
    expect(extractTerminalLinks(line, "/w").map((link) => link.text)).toEqual([line]);
  });

  it("reads no Node error header from a sentence that holds a second path", () => {
    expect(extractTerminalLinks("/usr/bin/node is at /w/a.js:1").map((link) => link.text)).toEqual([
      "/usr/bin/node",
      "/w/a.js:1",
    ]);
    expect(extractTerminalLinks("see /x/my dir/a.js:3")).toMatchObject([
      { text: "/x/my dir/a.js:3", start: 4, inner: [{ text: "/x/my" }, { text: "dir/a.js:3" }] },
    ]);
    expect(
      extractTerminalLinks("/usr/bin/node failed in 'my dir/a.js' from src/b.js:1").map(
        (link) => link.text,
      ),
    ).toEqual(["/usr/bin/node", "my dir/a.js", "src/b.js:1"]);
  });

  it("reads no Node error header from a spaced row the viewport cuts off", () => {
    expect(
      extractTerminalLinks("/w/my dir/a.js:1", undefined, true).map((link) => link.text),
    ).toEqual(["/w/my", "dir/a.js:1"]);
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

  it.each([
    ["./deploy.ksh[4]: f: line 2: foo: not found", "./deploy.ksh[4]", "./deploy.ksh:4"],
    ["/opt/app/run.ksh[12]: foo: not found", "/opt/app/run.ksh[12]", "/opt/app/run.ksh:12"],
  ])("offers the line in ksh's bracketed location %j as the fallback", (line, text, fallback) => {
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

  it.each([["**https://example.com/docs**", "https://example.com/docs", 2]])(
    "ends a URL before the Markdown emphasis marks around it, and only those, in %s",
    (line, text, start) => {
      expect(extractTerminalLinks(line)).toEqual([
        { kind: "url", text, start, end: start + text.length },
      ]);
    },
  );

  it.each([["./main.go:10:5: undefined: x", "./main.go:10:5"]])(
    "drops the colon that ends a compiler diagnostic location in %s",
    (line, text) => {
      const start = line.indexOf(text);
      expect(extractTerminalLinks(line)).toEqual([
        { kind: "path", text, start, end: start + text.length },
      ]);
    },
  );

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
    ['open "/tmp/Project [v1.0] backup/main.ts"', ["/tmp/Project [v1.0] backup/main.ts"]],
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
  it("links spaced ShellCheck finding file paths under a folder at their line", () => {
    const line = "In my dir/build.sh line 3:";
    expect(extractTerminalLinks(line)[0]).toMatchObject({
      kind: "path",
      text: "my dir/build.sh:3",
      start: 3,
      end: 18,
      inner: [{ kind: "path", text: "dir/build.sh:3", start: 6, end: 18 }],
    });
    expect(extractTerminalLinks("In file src/a.sh line 3:")[0]?.inner).toEqual([
      { kind: "path", text: "src/a.sh:3", start: 8, end: 16 },
    ]);
  });
  it("links spaced CMake error file paths at their line", () => {
    const line = "CMake Error at my dir/CMakeLists.txt:3 (project):";
    expect(extractTerminalLinks(line)).toMatchObject([
      { kind: "path", text: "my dir/CMakeLists.txt:3", start: 15, end: 38 },
    ]);
  });
  it("links spaced ksh bracketed script locations", () => {
    const line = "./my dir/deploy.ksh[4]: foo: not found";
    expect(extractTerminalLinks(line)).toEqual([
      {
        kind: "path",
        text: "./my dir/deploy.ksh[4]",
        start: 0,
        end: 22,
        fallback: { text: "./my dir/deploy.ksh:4", end: 22 },
        inner: [
          { kind: "path", text: "./my", start: 0, end: 4 },
          {
            kind: "path",
            text: "dir/deploy.ksh[4]",
            start: 5,
            end: 22,
            fallback: { text: "dir/deploy.ksh:4", end: 22 },
          },
        ],
      },
    ]);
  });
  it("keeps inner fallback for prefixed ksh lines and preserves escaped spaces", () => {
    expect(extractTerminalLinks("INFO ./scripts/deploy.ksh[4]: foo")[0]?.inner).toEqual([
      {
        kind: "path",
        text: "./scripts/deploy.ksh[4]",
        start: 5,
        end: 28,
        fallback: { text: "./scripts/deploy.ksh:4", end: 28 },
      },
    ]);
    expect(extractTerminalLinks("./my dir/deploy.ksh[4]: a\\ b")[0]?.text).toBe(
      "./my dir/deploy.ksh[4]",
    );
    expect(extractTerminalLinks("./my\\ dir/deploy.ksh[4]: foo")).toEqual([
      {
        kind: "path",
        text: "./my dir/deploy.ksh[4]",
        start: 0,
        end: 23,
        fallback: { text: "./my dir/deploy.ksh:4", end: 23 },
      },
    ]);
  });
  it("links spaced JSHint error file paths under a folder at their line", () => {
    const line = "my dir/a.js: line 3, col 5, Missing semicolon.";
    expect(extractTerminalLinks(line)).toEqual([
      {
        kind: "path",
        text: "my dir/a.js:3",
        start: 0,
        end: 11,
        inner: [{ kind: "path", text: "dir/a.js:3", start: 3, end: 11 }],
      },
    ]);
  });
  it("keeps the bare path inner fallback for prefixed JSHint-like lines", () => {
    const line = "worker - src/a.js: line 3, col 5, Missing semicolon.";
    expect(extractTerminalLinks(line)[0]?.inner).toEqual([
      { kind: "path", text: "src/a.js:3", start: 9, end: 17 },
    ]);
  });
  it("links spaced Prettier syntax error paths with line and column", () => {
    const line = "[error] my dir/bad.js: SyntaxError: Unexpected token (2:11)";
    expect(extractTerminalLinks(line)[0]).toMatchObject({
      kind: "path",
      text: "my dir/bad.js:2:11",
      start: 8,
      end: 21,
      inner: [{ kind: "path", text: "dir/bad.js", start: 11, end: 21 }],
    });
    const prefixed = extractTerminalLinks(
      "[error] Failed to compile src/bad.js: SyntaxError: Unexpected token (2:11)",
    );
    expect(innerTexts(prefixed[0]!)).toEqual([
      "to compile src/bad.js:2:11",
      "compile src/bad.js:2:11",
      "src/bad.js",
    ]);
  });
  it("links a spaced path after a message's at before a comma and line", () => {
    expect(
      extractTerminalLinks("jq: error: f/0 is not defined at /w/my dir/m.jq, line 3:").at(-1),
    ).toMatchObject({ kind: "path", text: "/w/my dir/m.jq:3", start: 33, end: 47 });
    expect(
      extractTerminalLinks(
        "jq: error: syntax error, unexpected ':' at C:\\my dir\\a.jq, line 3:",
      )[0],
    ).toMatchObject({ text: "C:\\my dir\\a.jq:3", start: 43 });
    expect(
      extractTerminalLinks(
        "jq: error: syntax error, unexpected ':' at my at work dir/a.jq, line 3:",
      )[0],
    ).toMatchObject({
      text: "my at work dir/a.jq:3",
      start: 43,
      end: 62,
      inner: [{ text: "at work dir/a.jq:3", inner: [{ text: "work dir/a.jq:3", start: 49 }] }],
    });
  });

  it("offers the path after at when a message could be its folder", () => {
    expect(
      extractTerminalLinks("jq: error: f/0 is not defined at my dir/a.jq, line 3:"),
    ).toMatchObject([
      {
        text: "f/0 is not defined at my dir/a.jq:3",
        start: 11,
        end: 44,
        inner: [
          { text: "f/0" },
          { text: "my dir/a.jq:3", start: 33, end: 44, inner: [{ text: "dir/a.jq:3" }] },
        ],
      },
    ]);
    expect(
      extractTerminalLinks("jq: error: f/0 is not defined at w/my dir/m.jq, line 3:")[0]
        ?.inner?.[1],
    ).toMatchObject({
      text: "w/my dir/m.jq:3",
      start: 33,
      inner: [{ text: "w/my" }, { text: "dir/m.jq:3" }],
    });
    expect(extractTerminalLinks("note: src/my at work dir/a.jq, line 3:")[0]?.inner).toMatchObject([
      { text: "src/my" },
      { text: "work dir/a.jq:3", start: 16 },
    ]);
  });

  it.each([
    "src/work in progress/a.jq",
    "my at work dir/a.jq",
    "note: src/my at work dir/a.jq",
    "note: C:\\my at work dir\\a.jq",
    "src/John's at work dir/a.jq",
  ])("keeps the whole of %s before a comma and line", (path) => {
    const start = path.startsWith("note: ") ? 6 : 0;
    expect(extractTerminalLinks(`${path}, line 3:`)[0]).toMatchObject({
      text: `${path.slice(start)}:3`,
      start,
      end: path.length,
    });
  });

  it("links spaced Ruby backtrace frame paths", () => {
    expect(extractTerminalLinks("\tfrom my dir/app.rb:3:in 'foo'")[0]).toMatchObject({
      kind: "path",
      text: "my dir/app.rb:3",
      start: 6,
      end: 21,
    });
    expect(extractTerminalLinks("\tfrom my dir/app.rb:3:in `foo'")[0]).toMatchObject({
      kind: "path",
      text: "my dir/app.rb:3",
      start: 6,
      end: 21,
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
});

describe("resolvePathLinkTarget", () => {
  it.each([["src/main.ts", "/repo/src/main.ts"]])(
    "preserves a TypeScript compiler location on %s",
    (path, target) => {
      const text = `${path}(42,7)`;
      const links = extractTerminalLinks(`${text}: error TS2322: Type mismatch`);
      expect(links).toEqual([{ kind: "path", text: `${path}:42:7`, start: 0, end: text.length }]);
      expect(resolveTerminalLinkTarget(links[0]?.text ?? "", "/repo")).toBe(`${target}:42:7`);
    },
  );
});
