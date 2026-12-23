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
      "t3_feedback failed for t3 and Bob, not bobcat",
      ["t3", "Bob", "x"],
      "t3_feedback failed for t3 and [redacted], not bobcat",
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
      "aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW t3_environment_preferences_update apps/server/src/persistence/Migrations/088",
      [],
      "[redacted] t3_environment_preferences_update apps/server/src/persistence/Migrations/088",
    ],
    [
      "whole absolute paths",
      "/home/x/acme\n/tmp/a/b.ts\n~/acme/app\nfile:///srv/acme/x.ts\nC:\\Users\\x\\acme\\a.ts",
      [],
      "[redacted]\n[redacted]\n[redacted]\n[redacted]\n[redacted]",
    ],
    [
      "the tail of a known path",
      "Opened /home/alice/Develop/acme\nThen /Users/al/My Project/src/a.ts",
      ["/home/alice", "/Users/al/My Project"],
      "Opened [redacted]\nThen [redacted]",
    ],
    [
      "nothing that only looks like a path",
      "See https://github.com/org/repo for t3 thread send and t3_thread_read: 3/10 and/or a / b /mcp /compact /secret.env",
      [],
      "See https://github.com/org/repo for t3 thread send and t3_thread_read: 3/10 and/or a / b /mcp /compact /secret.env",
    ],
    [
      "quoted paths with spaces",
      `Read "/home/alice/My Project/secret.txt", 'C:\\Users\\My Name\\a.ts' and \`~/My Notes\` for '/compact'`,
      [],
      `Read "[redacted]", '[redacted]' and \`[redacted]\` for '/compact'`,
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
      "UNC paths",
      `Opened \\\\fileserver\\finance\\payroll.xlsx\nand "\\\\fs\\My Share\\a.txt" then`,
      [],
      'Opened [redacted]\nand "[redacted]" then',
    ],
    [
      "Windows home paths",
      `Opened ~\\acme\\secret.txt\nRead "~\\My Notes\\a.txt" for ~ and a~b\\c`,
      [],
      'Opened [redacted]\nRead "[redacted]" for ~ and a~b\\c',
    ],
  ])("scrubs %s", (_, text, sensitive, expected) => {
    expect(scrubFeedback(text, sensitive)).toBe(expected);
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

  it("keeps the app frames above a frame with no file", () => {
    const root = "/Users/sam/Code/t3code/";
    const stack = [
      "Error: failed",
      // What a message shortened after its stack was captured leaves behind.
      "    at /home/test/project/apps/acme/src/accounts/quarterly.csv:12:3",
      "    at /Users/sam/Code/t3code/../../../home/test/apps/acme/src/plan.ts:1:1",
      "    at handler (file:///Users/sam/Code/t3code/apps/server/src/ws.ts:120:14)",
      "    at Array.map (<anonymous>)",
      "    at new Promise (<anonymous>)",
      "    at async Promise.all (index 0)",
      "    at async file:///Users/sam/Code/t3code/apps/server/src/bin.ts:8:1",
    ].join("\n");
    const failure = (text: string) => Object.assign(new Error("failed"), { stack: text });
    expect(extractAppStackFrames(failure(stack), 8, root)).toEqual([
      "apps/server/src/ws.ts:120",
      "apps/server/src/bin.ts:8",
    ]);
    // Where T3 Code runs from is unknown: nothing at or above the last such frame counts, and a
    // bare async location is such a frame.
    expect(extractAppStackFrames(failure(stack), 8, undefined)).toEqual([]);
    const awaited = [
      "Error: failed",
      "    at async /home/test/project/apps/acme/src/accounts/quarterly.csv:12:3",
      "    at handler (file:///Users/sam/Code/t3code/apps/server/src/ws.ts:120:14)",
      "    at async file:///Users/sam/Code/t3code/apps/server/src/bin.ts:8:1",
    ].join("\n");
    expect(extractAppStackFrames(failure(awaited), 8, root)).toEqual([
      "apps/server/src/ws.ts:120",
      "apps/server/src/bin.ts:8",
    ]);
    expect(extractAppStackFrames(failure(awaited), 8, undefined)).toEqual([]);
    const quotedAsync = "Error: failed\n    at async /home/test/apps/acme/src/plan.ts:1:1";
    for (const message of ["failed", ""]) {
      const error = Object.assign(new Error(message), { stack: quotedAsync });
      expect(extractAppStackFrames(error, 8, root)).toEqual([]);
    }
    const safari = [
      "parse@[native code]",
      "read@https://app.t3.codes/assets/index-Ab12.js:1:9920",
      "map@[native code]",
      "run@https://app.t3.codes/assets/index-Ab12.js:4:12",
    ].join("\n");
    expect(extractAppStackFrames(failure(safari), 8, "https://app.t3.codes/")).toEqual([
      "assets/index-Ab12.js:1",
      "assets/index-Ab12.js:4",
    ]);
  });

  it("finds where it runs from in a real stack", () => {
    const quoted = "    at /home/test/project/apps/acme/src/accounts/quarterly.csv:12:3";
    const [error] = [0].map(() => new Error(`failed\n${quoted}`));
    expect(error!.stack).toContain(`${quoted}\n`);
    error!.message = "failed";
    const [frame, ...rest] = extractAppStackFrames(error);
    expect(frame).toMatch(/^packages\/shared\/src\/telemetryScrub\.test\.ts:\d+$/u);
    expect(rest.join()).not.toContain("quarterly");
  });

  it("keeps a quoted path out of a real stack that ends in a bare async location", async () => {
    const quoted = "    at /home/test/project/apps/acme/src/accounts/quarterly.csv:12:3";
    const fail = async () => {
      await Promise.resolve();
      throw new Error(`failed\n${quoted}`);
    };
    const error = await (async () => await fail())().catch((cause: Error) => cause);
    expect(error.stack).toMatch(/\n\s+at async \S+$/u);
    error.message = "failed";
    const frames = extractAppStackFrames(error);
    expect(frames[0]).toMatch(/^packages\/shared\/src\/telemetryScrub\.test\.ts:\d+$/u);
    expect(frames.join()).not.toContain("quarterly");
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
