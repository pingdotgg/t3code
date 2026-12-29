import { describe, expect, it } from "@effect/vitest";
import { scrubFeedback } from "./feedbackScrub.ts";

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
      "See https://github.com/org/repo for pipeline thread send and t3_thread_read: 3/10 and/or a / b /mcp /compact /secret.env",
      [],
      "See https://github.com/org/repo for pipeline thread send and t3_thread_read: 3/10 and/or a / b /mcp /compact /secret.env",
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
