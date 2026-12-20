import { describe, expect, it } from "@effect/vitest";

import { parseIgnoreFile } from "./IgnorePatterns.ts";

const decide = (contents: string, path: string, isFolder = false) =>
  parseIgnoreFile(contents).decide(path, isFolder);

describe("parseIgnoreFile", () => {
  it("lets the last matching pattern decide, including negations", () => {
    expect(decide("*keep*\n!*keep*\n", "sub/keep-link.ts")).toBe("included");
    expect(decide("!*keep*\n*keep*\n", "sub/keep-link.ts")).toBe("ignored");
    expect(decide("# comment\n\nother\n", "keep.ts")).toBeUndefined();
  });

  it("anchors patterns that contain a slash and matches bare names at any depth", () => {
    expect(decide("link", "a/b/link")).toBe("ignored");
    expect(decide("/link", "a/link")).toBeUndefined();
    expect(decide("/link", "link")).toBe("ignored");
    expect(decide("a/link", "x/a/link")).toBeUndefined();
    expect(decide("a/*.ts", "a/b/c.ts")).toBeUndefined();
    expect(decide("link", "blink")).toBeUndefined();
    expect(decide("link", "a/blink")).toBeUndefined();
  });

  it("supports globstars, classes, escapes, and folder-only patterns", () => {
    expect(decide("**/gen/*.ts", "gen/a.ts")).toBe("ignored");
    expect(decide("***/gen/*.ts", "x/y/gen/a.ts")).toBe("ignored");
    expect(decide("a/**/b", "a/x/y/b")).toBe("ignored");
    expect(decide("a/***/b", "a/x/y/b")).toBe("ignored");
    expect(decide("a/***/b", "a/b")).toBe("ignored");
    expect(decide("a/**/b", "a/b")).toBe("ignored");
    expect(decide("foo/**/bar", "foo/xbar")).toBeUndefined();
    expect(decide("foo/**/bar", "foo/x/ybar")).toBeUndefined();
    expect(decide("a/***b/c", "a/x/yb/c")).toBeUndefined();
    expect(decide("out/**", "out/x/y")).toBe("ignored");
    expect(decide("out/***", "out/x/y")).toBe("ignored");
    expect(decide("link-[0-9]", "link-7")).toBe("ignored");
    expect(decide("link-[!0-9]", "link-7")).toBeUndefined();
    expect(decide("link-?", "link-/")).toBeUndefined();
    expect(decide("link-?", "link-ø")).toBeUndefined();
    expect(decide("link-??", "link-ø")).toBe("ignored");
    expect(decide("link-ø", "link-ø")).toBe("ignored");
    expect(decide("/link-ø*", "link-ø.txt")).toBe("ignored");
    expect(decide("\\!bang\n\\#hash\nstar\\*", "!bang")).toBe("ignored");
    expect(decide("\\!bang\n\\#hash\nstar\\*", "#hash")).toBe("ignored");
    expect(decide("\\!bang\n\\#hash\nstar\\*", "starx")).toBeUndefined();
    expect(decide("dist/", "dist")).toBeUndefined();
    expect(decide("dist/", "dist", true)).toBe("ignored");
    expect(decide("dir\\\\/", "dir\\", true)).toBe("ignored");
    expect(decide("dir\\\\/", "dir\\")).toBeUndefined();
  });

  it("matches Git's ASCII named classes inside bracket expressions", () => {
    expect(decide("run-[[:digit:]].log", "out/run-7.log")).toBe("ignored");
    expect(decide("run-[[:digit:]].log", "out/run-٧.log")).toBeUndefined();
    expect(decide("[[:digit:]A-Z_].log", "F.log")).toBe("ignored");
    expect(decide("[[:digit:]A-Z_].log", "f.log")).toBeUndefined();
    expect(decide("[![:xdigit:]].log", "b.log")).toBeUndefined();
  });

  it("matches literal and extension rules at segment boundaries in non-ASCII paths", () => {
    expect(decide("*.log", "docs/線性代數/café.log")).toBe("ignored");
    expect(decide("/*.log", "sub/app.log")).toBeUndefined();
    expect(decide("**/a/b", "x/a/b")).toBe("ignored");
    expect(decide("**/a/b", "xa/b")).toBeUndefined();
    expect(decide("notes.md", "docs/線性代數/notes.md")).toBe("ignored");
    expect(decide("notes.md", "docs/線性代數notes.md")).toBeUndefined();
    expect(decide("*.log\n*keep*\n!sub/keep.log", "sub/keep.log")).toBe("included");
    expect(decide("*.log\n*keep*\n!sub/keep.log", "sub/keep.ts")).toBe("ignored");
  });

  it("matches adversarial patterns in linear time", () => {
    // A backtracking regex takes seconds to reject this pair; the vitest timeout catches that.
    const pattern = `${"a*".repeat(20)}b\n`;
    expect(decide(pattern, `${"a".repeat(200)}c`)).toBeUndefined();
    expect(decide(pattern.repeat(50), `${"a".repeat(1_000)}c`)).toBeUndefined();
    expect(decide(pattern, `${"a".repeat(200)}b`)).toBe("ignored");
  });

  it("matches patterns with more states than the shared pool holds", () => {
    const pattern = `${"a*".repeat(2_100)}b`;
    expect(decide(pattern, `${"a".repeat(2_100)}b`)).toBe("ignored");
    expect(decide(pattern, `${"a".repeat(2_099)}b`)).toBeUndefined();
    expect(decide("a*b", "aab")).toBe("ignored");
  });

  it("matches basename wildcards with and without ASCII prefixes only against the last segment", () => {
    const rules = [
      ".env.*",
      "!.env.example",
      "npm-debug.log*",
      "tsconfig.*.json",
      "build-*/",
      "foo**bar",
      "**baz",
      "\\#hash*",
      "\\!bang*",
      "café*",
      "線性*",
      "[[:digit:]]*-tmp",
    ].join("\n");

    expect(decide(rules, "packages/web/.env.local")).toBe("ignored");
    expect(decide(rules, "packages/web/.env.example")).toBe("included");
    expect(decide(rules, ".env./notes.txt")).toBeUndefined();
    expect(decide(rules, "apps/cli/npm-debug.log.1")).toBe("ignored");
    expect(decide(rules, "npm-debug.log/keep.ts")).toBeUndefined();
    expect(decide(rules, "apps/web/tsconfig.build.json")).toBe("ignored");
    expect(decide(rules, "tsconfig./app.json")).toBeUndefined();
    expect(decide(rules, "out/build-prod", true)).toBe("ignored");
    expect(decide(rules, "out/build-prod", false)).toBeUndefined();
    expect(decide(rules, "build-prod/index.ts", true)).toBeUndefined();
    expect(decide(rules, "dir/fooXXbar")).toBe("ignored");
    expect(decide(rules, "foo/bar")).toBeUndefined();
    expect(decide(rules, "dir/x-baz")).toBe("ignored");
    expect(decide(rules, "dir/x-bazy")).toBeUndefined();
    expect(decide(rules, "dir/#hash-1")).toBe("ignored");
    expect(decide(rules, "#hash-1/file.ts")).toBeUndefined();
    expect(decide(rules, "dir/!bang-1")).toBe("ignored");
    expect(decide(rules, "!bang-1/file.ts")).toBeUndefined();
    expect(decide(rules, "docs/café-notes.md")).toBe("ignored");
    expect(decide(rules, "café/notes.md")).toBeUndefined();
    expect(decide(rules, "docs/線性代數")).toBe("ignored");
    expect(decide(rules, "docs/線性/notes.md")).toBeUndefined();
    expect(decide(rules, "tmp/4a-tmp")).toBe("ignored");
    expect(decide(rules, "tmp/a4-tmp")).toBeUndefined();
    expect(decide("foo*\\ ", "dir/foo1 ")).toBe("ignored");
    expect(decide("foo*\\ ", "dir/foo1")).toBeUndefined();
  });
});
