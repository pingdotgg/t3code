import { describe, expect, it } from "@effect/vitest";
import { extractAppStackFrames, scrubFeedback, scrubModelId } from "./telemetryScrub.ts";

describe("scrubFeedback", () => {
  it.each([
    [
      "known values, longest first",
      "Reading /home/alice/acme as alice on alice-laptop",
      ["/home/alice", "/home/alice/acme", "alice", "alice-laptop"],
      "Reading [redacted] as [redacted] on [redacted]",
    ],
    [
      "known values only as whole words",
      "t2_feedback failed for t3 and Bob, not bobcat",
      ["t3", "Bob", "x"],
      "t2_feedback failed for t3 and [redacted], not bobcat",
    ],
    [
      "URLs with credentials before emails inside them",
      "clone https://user:hunter2@git.acme.dev/app.git, mail ops@acme.dev",
      [],
      "clone [redacted] mail [redacted]",
    ],
    [
      "key prefixes and JWTs",
      "sk-ant-api03-abcdefghijkl ghp_abcdefghijklmnop eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2ln",
      [],
      "[redacted] [redacted] [redacted]",
    ],
    [
      "long random runs, not long identifiers or paths",
      "aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW t2_environment_preferences_update apps/server/src/persistence/Migrations/088",
      [],
      "[redacted] t2_environment_preferences_update apps/server/src/persistence/Migrations/088",
    ],
    [
      "whole absolute paths",
      "/home/x/acme\n/tmp/a/b.ts\n~/acme/app\nfile:///srv/acme/x.ts\nC:\\Users\\x\\acme\\a.ts",
      [],
      "[redacted]\n[redacted]\n[redacted]\n[redacted]\n[redacted]",
    ],
    [
      "a known value that is a URL scheme",
      "Opened file:///home/alice/private.txt",
      ["file"],
      "Opened [redacted]",
    ],
    [
      "the tail of a known path",
      "Opened /home/alice/Develop/acme\nThen /Users/al/My Project/src/a.ts",
      ["/home/alice", "/Users/al/My Project"],
      "Opened [redacted]\nThen [redacted]",
    ],
    [
      "nothing that only looks like a path",
      "See https://github.com/org/repo for t2 thread send and t2_thread_read: 3/10 and/or a / b /mcp /compact /secret.env",
      [],
      "See https://github.com/org/repo for t2 thread send and t2_thread_read: 3/10 and/or a / b /mcp /compact /secret.env",
    ],
    [
      "quoted paths with spaces",
      `Read "/home/alice/My Project/secret.txt", 'C:\\Users\\My Name\\a.ts' and \`~/My Notes\` for '/compact'`,
      [],
      `Read "[redacted]", '[redacted]' and \`[redacted]\` for '/compact'`,
    ],
    [
      "unquoted paths with spaces",
      "Opened /home/alice/My Project/secret.txt then C:\\Users\\My Name\\a.ts today",
      [],
      "Opened [redacted]",
    ],
    [
      "a quoted path to its own closing quote",
      `Read "/home/alice/O'Brien/secret.txt" and \`/srv/it's here/a\``,
      [],
      'Read "[redacted]" and `[redacted]`',
    ],
    [
      "unquoted folders of several words, to the last separator on the line",
      "Read /home/alice/My Secret Project/secret.txt and C:\\Users\\My Big Folder\\a.ts. Then and/or stays",
      [],
      "Read [redacted]",
    ],
    [
      "a file name with a space at the end of a path",
      "Read /home/alice/Secret File.txt\nRead ~/Secret File.txt\nRead file:///srv/Secret File.txt\nRead C:\\Users\\Secret File.txt\nRead /home/alice/Secret File.txt",
      ["/home/alice"],
      "Read [redacted]\nRead [redacted]\nRead [redacted]\nRead [redacted]\nRead [redacted]",
    ],
    [
      "slash commands and spaced slashes, which a first segment with a space would swallow",
      "Ran /mcp /compact, then /goal, a / b / c",
      [],
      "Ran /mcp /compact, then /goal, a / b / c",
    ],
    [
      "a folder name holding a sentence break",
      "Read /home/alice/Secret. Project/secret.txt",
      [],
      "Read [redacted]",
    ],
    [
      "only the lines that hold a path",
      "Saw /home/a/b today\nand/or https://github.com/org/repo stays\nthen ~/x/y. Done",
      [],
      "Saw [redacted]\nand/or https://github.com/org/repo stays\nthen [redacted]",
    ],
    [
      "secrets before the known values inside them",
      "Mail alice@privatecompany.com with sk-proj-abcdefghij1234567890 from git@github.com:acme/app.git",
      ["alice", "proj", "git@github.com:acme/app.git"],
      "Mail [redacted] with [redacted] from [redacted]",
    ],
    [
      "a random run with a known value inside it",
      "Key AbCd1234EfGh5678-proj-QrSt9012UvWx3456 leaked",
      ["proj"],
      "Key [redacted] leaked",
    ],
    [
      "a run whose only digits are a known value",
      "Key AbCdEfGhIjKlMnOp-1234-QrStUvWxYzAbCdEf leaked",
      ["1234"],
      "Key [redacted] leaked",
    ],
    [
      "a random run right before a path",
      "AbCd1234EfGh5678-QrSt9012UvWx3456=C:\\Users\\private\\file.txt\nAbCd1234EfGh5678-QrSt9012UvWx3456=file:///home/private/file.txt",
      [],
      "[redacted]\n[redacted]",
    ],
    [
      "UNC paths",
      `Opened \\\\fileserver\\finance\\payroll.xlsx\nand "\\\\fs\\My Share\\a.txt" then`,
      [],
      'Opened [redacted]\nand "[redacted]" then',
    ],
    [
      "a two-letter username such as t3",
      "t2 thread send failed for t3",
      ["t3"],
      "t2 thread send failed for t3",
    ],
    ["a 1,200-character adversarial path", `/a/b${" x/".repeat(398)}`, [], "[redacted]"],
  ])("scrubs %s", (_, text, sensitive, expected) => {
    expect(scrubFeedback(text, sensitive)).toBe(expected);
  });

  it("keeps a valid input a valid report when redaction lengthens it", () => {
    const input = decodeInput({
      kind: "bug",
      subject: "",
      expected: "",
      actual: `${"😀".repeat(100)}${" bob".repeat(15)}`,
      workaround: "",
    });
    const actual = scrubFeedback(input.actual, ["bob"]);
    const report = {
      ...input,
      actual,
      id: "r",
      threadId: null,
      createdAt: "",
      source: "mcp",
      trace: null,
    };
    expect(decodeReport({ ...report, sent: true }).actual).toBe(actual);
    expect(Array.from(actual)).toHaveLength(265);
  });

  it("scrubs before capping at 300 characters", () => {
    expect(scrubFeedback(`${"a ".repeat(140)}ops@acme.dev`, [])).toBe(
      `${"a ".repeat(140)}[redacted]`,
    );
    expect(Array.from(scrubFeedback("😀".repeat(400), []))).toHaveLength(300);
    expect(scrubFeedback("a@".repeat(20_000), [])).toBe("[redacted]");
  });

  it("redacts a token the scan window cuts, whatever it holds past the window", () => {
    const url = `https://alice:${"a".repeat(5_000)}@example.com`;
    expect(scrubFeedback(`see ${url} now`, [], 1_000)).toBe("[redacted]");
    expect(scrubFeedback(`kept\nsee ${url} now`, [], 1_000)).toBe("kept\n[redacted]");
    expect(scrubFeedback(`${"b\n".repeat(2_000)}tail`, [], 1_000)).toBe("b\n".repeat(500));
  });

  it("redacts the whole line the scan window cuts, so no match across the cut survives", () => {
    expect(
      scrubFeedback(`sk-${"a".repeat(3_986)} Project Aurora tail`, ["Project Aurora"], 1_000),
    ).toBe("[redacted]");
    expect(
      scrubFeedback(`see "/My Documents/${"a ".repeat(2_500)}secret.txt" now`, [], 1_000),
    ).toBe("[redacted]");
    // A known value cannot span lines: each of its lines is a known value of its own.
    expect(scrubFeedback("Project\nAurora Labs, Aurora Labs", ["Project\nAurora Labs"])).toBe(
      "[redacted]\n[redacted], [redacted]",
    );
    expect(scrubFeedbackText("Q1\nX", ["Q1\nX"], 1_000).text).toBe("[redacted]\n[redacted]");
    expect(scrubFeedbackText("Aurora\nX", ["Aurora\nX"], 1_000).text).toBe(
      "[redacted]\n[redacted]",
    );
    // A standalone value under three characters still redacts nothing.
    expect(scrubFeedback("Q1 and X", ["Q1", "X"])).toBe("Q1 and X");
    const reply = Array.from({ length: 100 }, (_, index) => `Line ${index} of the reply.`).join(
      "\n",
    );
    expect(scrubFeedbackText(reply, [], 1_000)).toEqual({
      text: Array.from(reply).slice(0, 1_000).join(""),
      cut: true,
    });
  });

  it("reports a cut when redaction pushes the text past the cap", () => {
    expect(scrubFeedbackText("Bob ".repeat(249), ["Bob"], 1_000).cut).toBe(true);
    expect(scrubFeedbackText("Bob ".repeat(10), ["Bob"], 1_000)).toEqual({
      text: "[redacted] ".repeat(10),
      cut: false,
    });
  });
});

describe("scrubModelId", () => {
  it.each([
    ["openrouter/qwen/qwen3-coder", "openrouter/qwen/qwen3-coder"],
    ["acme-gpt@2026-01", "acme-gpt@2026-01"],
    ["/Users/sam/models/llama-3.gguf", "llama-3.gguf"],
    ["clients/acme/models/llama-3.gguf", "llama-3.gguf"],
    ["C:\\Users\\sam\\models\\phi.gguf", "phi.gguf"],
    ["https://sam:hunter2@models.acme.internal/v1", undefined],
    ["http://localhost:11434/llama3", undefined],
    ["my private model", undefined],
    ["sam@acme.com/model", undefined],
    ["proxy/sk-abcdefgh12345678", undefined],
    ["", undefined],
  ])("%s -> %s", (model, expected) => {
    expect(scrubModelId(model)).toBe(expected);
  });
});

describe("extractAppStackFrames", () => {
  it("keeps app frames with their line and drops everything else", () => {
    // A path the message quotes is not a frame, also on a line shaped like one: a tool can
    // print its own stack into the message.
    const message = [
      "cannot read /Users/sam/secret.txt",
      "could not open /home/test/project/apps/acme/src/accounts/quarterly.csv",
      "/home/test/project/apps/acme/src/accounts/quarterly.csv:12",
      "    at /home/test/project/apps/acme/src/accounts/quarterly.csv:12:3",
    ].join("\n");
    const stack = [
      `TypeError: ${message}`,
      "    at handler (/Users/sam/Code/t3code/apps/server/src/ws.ts:120:14)",
      "    at C:\\Users\\sam\\t3code\\packages\\shared\\src\\model.ts:8:2",
      "    at run (/Users/sam/Code/t3code/node_modules/effect/dist/Effect.js:10:1)",
      "    at main (/usr/lib/node_modules/t3/dist/bin.mjs:4411:9)",
      "    at render (https://app.t3.codes/assets/index-Ab12.js:1:9920)",
      "    at /Users/sam/notes/apps/../../etc/passwd:1:1",
    ].join("\n");
    const failure = (text: string) => Object.assign(new TypeError(message), { stack: text });
    const frames = stack.slice(stack.indexOf("    at handler"));
    // Safari and Firefox write only frames.
    expect(
      extractAppStackFrames(
        failure(frames.replace(/^\s+at .*\(|^\s+at /gmu, "run@").replaceAll(")", "")),
      ),
    ).toEqual(extractAppStackFrames(failure(stack)));
    // A header that does not hold the message cannot be told from frames.
    expect(extractAppStackFrames(failure(stack.replace("cannot read", "could not read")))).toEqual(
      [],
    );
    expect(extractAppStackFrames(failure(stack))).toEqual([
      "apps/server/src/ws.ts:120",
      "packages/shared/src/model.ts:8",
      "dist/bin.mjs:4411",
      "assets/index-Ab12.js:1",
    ]);
  });
});

describe("feedback text", () => {
  it("keeps a URL's address and drops its query and fragment", () => {
    expect(scrubFeedback("open https://example.test/login?project=private-name now", [])).toBe(
      "open https://example.test/login?[redacted] now",
    );
    expect(
      scrubFeedback("open https://example.test/search?filter=(open)&project=private-name", []),
    ).toBe("open https://example.test/search?[redacted]");
    expect(scrubFeedback("see https://example.test/docs#team's-private-name", [])).toBe(
      "see https://example.test/docs?[redacted]",
    );
    // A known address is replaced first. Its query goes with it.
    expect(
      scrubFeedback("open https://example.test?project=private-name", ["https://example.test"]),
    ).toBe("open [redacted]");
    expect(scrubFeedback("see https://example.test/docs#private-heading", [])).toBe(
      "see https://example.test/docs?[redacted]",
    );
    expect(scrubFeedback("see https://example.test/docs", [])).toBe(
      "see https://example.test/docs",
    );
  });
});
