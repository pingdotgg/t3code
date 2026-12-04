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
    'error: "something went wrong"',
    'error: "something went wrong."',
    "see README.md, Node.js v22 on 127.0.0.1:3000",
    "README.md(42,7): see details",
    "run.sh: line 3",
    "my run.sh: line 3: foo: command not found",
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
    ["[(https://example.com/path)]", "https://example.com/path", 2],
    ["[(https://example.com/wiki/Dune_(2021))]", "https://example.com/wiki/Dune_(2021)", 2],
    ["{[(/tmp/docs)]}", "/tmp/docs", 3],
  ])("trims mixed nested wrapper delimiters from %s", (raw, text, start) => {
    expect(extractTerminalLinks(raw)).toEqual([
      { kind: isTerminalUrl(text) ? "url" : "path", text, start, end: start + text.length },
    ]);
  });

  it.each([
    ["https://example.com/a(b)c)", "https://example.com/a(b)c"],
    ["https://example.com/(docs)", "https://example.com/(docs)"],
    ["https://example.com/wiki/Dune_(2021)", "https://example.com/wiki/Dune_(2021)"],
    ["https://example.com/docs)}])", "https://example.com/docs"],
    ["https://example.com/docs):", "https://example.com/docs):"],
    ["https://example.com/docs.)", "https://example.com/docs"],
    ["/tmp/a[b]c]", "/tmp/a[b]c"],
    ["/tmp/docs)}])", "/tmp/docs"],
    ["/tmp/docs):", "/tmp/docs"],
    ["./src/index.ts:12.)", "./src/index.ts:12"],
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
      "src/Program.cs(12,5): error CS1002: ; expected",
      "src/Program.cs(12,5)",
      "src/Program.cs:12:5",
    ],
    ["Program.cs(12,5): error CS1002: ; expected", "Program.cs(12,5)", "Program.cs:12:5"],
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
    ['  File "/home/dev/app/x.py", line 12, in f', "/home/dev/app/x.py"],
    [String.raw`  File "C:\app\x.py", line 12, in <module>`, String.raw`C:\app\x.py`],
    ["Build file '/home/dev/app/build.gradle' line: 12", "/home/dev/app/build.gradle"],
  ])("opens the quoted path at the line that follows it in %s", (line, path) => {
    const start = line.indexOf(path);
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text: `${path}:12`, start, end: start + path.length },
    ]);
  });

  it.each([
    ["/home/dev/app/run.sh: line 3: foo: command not found", "/home/dev/app/run.sh"],
    ["run.sh: line 3: foo: command not found", "run.sh"],
    ["PHP Warning:  x in /home/dev/app/index.php on line 12", "/home/dev/app/index.php"],
    ['syntax error at /home/dev/app/job.pl line 7, near "}"', "/home/dev/app/job.pl"],
  ])("opens the path at the line the words after it name in %s", (line, path) => {
    const start = line.indexOf(path);
    const row = /line (\d+)/.exec(line)?.[1];
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text: `${path}:${row}`, start, end: start + path.length },
    ]);
  });

  it("keeps the position a quoted traceback path already carries", () => {
    expect(extractTerminalLinks('  File "/home/dev/app/x.py:5", line 12')).toEqual([
      { kind: "path", text: "/home/dev/app/x.py:5", start: 8, end: 28 },
    ]);
  });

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

  it.each([
    ["**https://example.com/docs**", "https://example.com/docs", 2],
    ["see **https://example.com/docs**.", "https://example.com/docs", 6],
    ["https://example.com/search?q=*", "https://example.com/search?q=*", 0],
    ["**https://example.com/files/***", "https://example.com/files/*", 2],
    ["(**https://example.com/docs**)", "https://example.com/docs", 3],
    ["**https://example.com/search?q=**)**", "https://example.com/search?q=**", 2],
    ["**(https://example.com/docs)**", "https://example.com/docs", 3],
    ["**[https://example.com/docs]**.", "https://example.com/docs", 3],
    ["**see (https://example.com/docs)**", "https://example.com/docs", 7],
    ["**see https://example.com**", "https://example.com", 6],
    ["**see https://example.com.**", "https://example.com", 6],
    ["(**see https://example.com**)", "https://example.com", 7],
    ["*see `https://example.com/?q=*`*", "https://example.com/?q=*", 6],
    ["a ` stray **see (https://example.com)**", "https://example.com", 17],
    ["https://example.com/search?q=)*", "https://example.com/search?q=)*", 0],
    ["**see** (https://example.com/q=)*", "https://example.com/q=)*", 9],
    ["**see**: https://example.com/search?q=)**", "https://example.com/search?q=)**", 9],
    ["`**`: https://example.com/search?q=)**", "https://example.com/search?q=)**", 6],
    ["2*3 https://example.com/search?q=)*", "https://example.com/search?q=)*", 4],
    ["a*b (https://example.com/q=)*", "https://example.com/q=)*", 5],
  ])(
    "ends a URL before the Markdown emphasis marks around it, and only those, in %s",
    (line, text, start) => {
      expect(extractTerminalLinks(line)).toEqual([
        { kind: "url", text, start, end: start + text.length },
      ]);
    },
  );

  it.each([
    ["see **/etc/hosts** now", "/etc/hosts", 6],
    ["(**./src/main.ts:12:3**)", "./src/main.ts:12:3", 3],
    ["**~/notes/todo.md**.", "~/notes/todo.md", 2],
    ["**see ./src/app.ts**", "./src/app.ts", 6],
    ["**(see ./src/app.ts)**", "./src/app.ts", 7],
    ["(**see ./src/app.ts**)", "./src/app.ts", 7],
  ])("ends a path before the Markdown emphasis marks around it in %s", (line, text, start) => {
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start, end: start + text.length },
    ]);
  });

  it("keeps a trailing colon on URLs", () => {
    expect(extractTerminalLinks("GET https://example.test/items/foo:")).toEqual([
      { kind: "url", text: "https://example.test/items/foo:", start: 4, end: 35 },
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
    "    at main (file:///Users/jane/app/src/index.mjs:3:7)",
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
    ["src/Program.cs(3,10): error CS1002: x", "/repo/src/Program.cs(3,10)"],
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
