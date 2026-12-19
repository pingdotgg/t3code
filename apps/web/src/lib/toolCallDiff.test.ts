import { describe, expect, it } from "vite-plus/test";
import { getDiffLineStat, getRenderablePatch, resolveFileDiffPath } from "./diffRendering";
import { toolCallDiff } from "./toolCallDiff";

describe("toolCallDiff", () => {
  it("builds a diff from the before and after snippets of a completed edit", () => {
    const { patch, content } = toolCallDiff(
      {
        fileName: "/workspace/src/file with spaces.ts",
        oldStr: "  validateRetries();\n  return options;",
        newStr: "  validateRetries();\n  validateAllowance();\n  return options;",
        status: "completed",
      },
      "/workspace",
    );
    expect(content).toEqual([]);
    const rendered = getRenderablePatch(patch);
    expect(rendered?.kind).toBe("files");
    if (rendered?.kind !== "files") throw new Error("Expected a file diff");
    expect(resolveFileDiffPath(rendered.files[0]!)).toBe("src/file with spaces.ts");
    expect(getDiffLineStat(rendered.files)).toEqual({ additions: 1, deletions: 0 });
  });

  it("renders recorded hunks without reading a repository, including renamed paths", () => {
    for (const changes of [
      undefined,
      [{ operation: "update", oldPath: "old.ts", path: "new.ts" }],
    ]) {
      const { patch } = toolCallDiff({
        fileName: "old.ts",
        diffStr: "@@ -1 +1 @@\n-before\n+after\n",
        ...(changes ? { changes } : {}),
      });
      const rendered = getRenderablePatch(patch);
      expect(rendered?.kind).toBe("files");
      if (rendered?.kind !== "files") throw new Error("Expected a file diff");
      expect(rendered.files).toHaveLength(1);
      expect(resolveFileDiffPath(rendered.files[0]!)).toBe(changes ? "new.ts" : "old.ts");
      expect(rendered.files[0]!.additionLines.join("")).toContain("after");
      expect(rendered.files[0]!.deletionLines.join("")).toContain("before");
    }
  });

  it("renders added and deleted file contents as a file diff", () => {
    for (const operation of ["add", "delete"]) {
      for (const [content, ending] of [
        ["first\nsecond", ""],
        ["@@ -0,0 +1 @@\n+content", "\n"],
        ["@@ -1 +0,0 @@\n-content", "\n"],
        ["first\nsecond", "\n"],
        ["--- notes\nsecond", "\n"],
        ["diff --git notes\nsecond", "\n"],
        ["--- a/embedded.ts\n+++ b/embedded.ts\n@@ -1 +1 @@\n-before\n+after", "\n"],
        [
          "diff --git a/embedded.ts b/embedded.ts\n--- a/embedded.ts\n+++ b/embedded.ts\n@@ -1 +1 @@\n-before\n+after",
          "\n",
        ],
      ] as const) {
        const recordedContent = `${content}${ending}`;
        const rendered = getRenderablePatch(
          toolCallDiff({
            fileName: "file with spaces.ts",
            diffStr: recordedContent,
            changes: [{ operation, path: "file with spaces.ts" }],
          }).patch,
        );
        expect(rendered?.kind).toBe("files");
        if (rendered?.kind !== "files") throw new Error("Expected a file diff");
        expect(resolveFileDiffPath(rendered.files[0]!)).toBe("file with spaces.ts");
        const file = rendered.files[0]!;
        expect(file.type).toBe(operation === "add" ? "new" : "deleted");
        const lines = content.split("\n").length;
        expect(file.additionLines).toHaveLength(operation === "add" ? lines : 0);
        expect(file.deletionLines).toHaveLength(operation === "delete" ? lines : 0);
        expect((operation === "add" ? file.additionLines : file.deletionLines).join("")).toBe(
          recordedContent,
        );
      }
    }
  });

  it("removes transport truncation markers before converting file contents", () => {
    const suffix = "\n… output truncated for transport";
    const diff = toolCallDiff({
      fileName: "a.ts",
      diffStr: `first\nsecond${suffix}`,
      changes: [{ operation: "add", path: "a.ts" }],
    });
    expect(diff.truncated).toBe(true);
    expect(diff.patch).not.toContain("output truncated");
    expect(getRenderablePatch(diff.patch)?.kind).toBe("files");
    expect(toolCallDiff({ fileName: "a.ts", newStr: `content${suffix}` })).toMatchObject({
      content: [{ label: "Recorded content after", text: "content" }],
      truncated: true,
    });
    expect(toolCallDiff({ fileName: "a.ts", oldStr: `before${suffix}`, newStr: "after" })).toEqual({
      patch: undefined,
      content: [
        { label: "Recorded content before", text: "before" },
        { label: "Recorded content after", text: "after" },
      ],
      truncated: true,
    });
  });

  it("names files under the workspace relative to it in headers only", () => {
    const root = "/Users/me/project";
    const paths = (patch: string | undefined) => {
      const rendered = getRenderablePatch(patch);
      if (rendered?.kind !== "files") throw new Error("Expected a file diff");
      return rendered.files.map((file) => resolveFileDiffPath(file));
    };
    // Claude's Edit: absolute headers; hunk lines that look like headers keep the root.
    const claude = `--- ${root}/docs/plan.md\n+++ ${root}/docs/plan.md\n@@ -2 +2 @@\n-- ${root}/x\n++ ${root}/y\n`;
    const { patch } = toolCallDiff({ fileName: `${root}/docs/plan.md`, diffStr: claude }, root);
    expect(paths(patch)).toEqual(["docs/plan.md"]);
    expect(patch).toContain(`\n-- ${root}/x\n++ ${root}/y\n`);
    // Synthesized headers, a trailing separator on the root, and a path outside it.
    const hunk = "@@ -1 +1 @@\n-x\n+y\n";
    expect(
      paths(toolCallDiff({ fileName: `${root}/src/a.ts`, diffStr: hunk }, `${root}/`).patch),
    ).toEqual(["src/a.ts"]);
    expect(paths(toolCallDiff({ fileName: "/elsewhere/b.ts", diffStr: hunk }, root).patch)).toEqual(
      ["/elsewhere/b.ts"],
    );
    // A relative path, and on POSIX a backslash that is part of a name, keep theirs.
    for (const [fileName, workspace] of [
      ["repo/src/a.ts", "/repo"],
      ["/repo/back/slash/a.ts", "/repo/back\\slash"],
    ] as const) {
      const diffStr = `--- ${fileName}\n+++ ${fileName}\n${hunk}`;
      expect(toolCallDiff({ fileName, diffStr }, workspace).patch).toBe(diffStr);
    }
    const backslash = toolCallDiff(
      { fileName: "/repo/back\\slash/a.ts", diffStr: hunk },
      "/repo/back\\slash",
    ).patch;
    expect(paths(backslash)).toEqual(["a.ts"]);
    // Each file of a multi-file patch; a path that merely contains the root keeps it.
    const twoFiles = [
      `diff --git a/${root}/a.ts b/${root}/a.ts`,
      `--- a/${root}/a.ts`,
      `+++ b/${root}/a.ts`,
      hunk.trimEnd(),
      `diff --git a/backup${root}/b.ts b/backup${root}/b.ts`,
      `--- a/backup${root}/b.ts`,
      `+++ b/backup${root}/b.ts`,
      hunk,
    ].join("\n");
    expect(
      paths(toolCallDiff({ fileName: `${root}/a.ts`, diffStr: twoFiles }, root).patch),
    ).toEqual(["a.ts", `backup${root}/b.ts`]);
    // ACP joins files with an empty line, not `diff --git`.
    const acp = `--- ${root}/a.ts\n+++ ${root}/a.ts\n${hunk}\n--- ${root}/b.ts\n+++ ${root}/b.ts\n${hunk}`;
    expect(paths(toolCallDiff({ fileName: `${root}/a.ts`, diffStr: acp }, root).patch)).toEqual([
      "a.ts",
      "b.ts",
    ]);
    // Windows line endings: the same headers change, and every line keeps its CRLF.
    for (const diffStr of [twoFiles, acp]) {
      const crlf = (text: string | undefined) => text?.replaceAll("\n", "\r\n");
      expect(toolCallDiff({ fileName: `${root}/a.ts`, diffStr: crlf(diffStr)! }, root).patch).toBe(
        crlf(toolCallDiff({ fileName: `${root}/a.ts`, diffStr }, root).patch),
      );
    }
    // Only where a name starts: a quoted name with a space before the root.
    expect(
      paths(toolCallDiff({ fileName: `${root}/docs ${root}/a.md`, diffStr: hunk }, root).patch),
    ).toEqual([`docs ${root}/a.md`]);
    expect(
      paths(toolCallDiff({ fileName: `/backup ${root}/a.md`, diffStr: hunk }, root).patch),
    ).toEqual([`/backup ${root}/a.md`]);
    // Windows paths, which a quoted header escapes, compared without case.
    const windows = toolCallDiff(
      { fileName: "C:\\repo\\src\\a.ts", diffStr: hunk },
      "c:\\repo",
    ).patch;
    expect(paths(windows)).toEqual(["src\\a.ts"]);
  });

  it("keeps multi-file OpenCode patches whole but wraps a lone added file's Index: contents", () => {
    // Captured from OpenCode 1.19.4 apply_patch.
    const file = (path: string, hunk = "") =>
      `Index: ${path}\n${"=".repeat(67)}\n--- ${path}\n+++ ${path}\n${hunk}\n`;
    const added = file("/w/new.txt", "@@ -0,0 +1,1 @@\n+new\n");
    const add = { operation: "add", path: "/w/new.txt" };
    for (const [diffStr, second] of [
      [added + file("/w/empty.txt"), { operation: "add", path: "/w/empty.txt" }],
      [
        added + file("/w/a.txt", "@@ -1 +1 @@\n-old\n+changed\n"),
        { operation: "move", path: "/w/b.txt", oldPath: "/w/a.txt" },
      ],
      [
        `${added}\nIndex: /w/cut.txt\n${"=".repeat(67)}\n--- /w/cut.txt\n+++ /w/c`,
        { operation: "add", path: "/w/cut.txt" },
      ],
    ] as const) {
      expect(toolCallDiff({ fileName: add.path, diffStr, changes: [add, second] }).patch).toBe(
        diffStr,
      );
    }
    expect(toolCallDiff({ fileName: add.path, diffStr: added, changes: [add] }).patch).toContain(
      "+Index: /w/new.txt\n",
    );
    const paths = (patch: string | undefined) => {
      const rendered = getRenderablePatch(patch);
      if (rendered?.kind !== "files") throw new Error("Expected a file diff");
      return rendered.files.map(resolveFileDiffPath);
    };
    const multi =
      file("/w/new.txt", "@@ -1 +1 @@\n--- /w/x\n+++ /w/y\n") +
      file("/w/second.txt", "@@ -1 +1 @@\n-old\n+new\n") +
      file("/w/empty.txt");
    const { patch: relPatch } = toolCallDiff(
      {
        fileName: add.path,
        diffStr: multi,
        changes: [
          add,
          { operation: "update", path: "/w/second.txt" },
          { operation: "add", path: "/w/empty.txt" },
        ],
      },
      "/w",
    );
    expect(paths(relPatch)).toEqual(["new.txt", "second.txt", "empty.txt"]);
    expect(relPatch).toContain("\n--- /w/x\n+++ /w/y\n");
  });

  it("uses top-level operation for a lone OpenCode Index: create or delete patch", () => {
    const file = (path: string, hunk = "", extra = "", before = path, after = path) =>
      `Index: ${path}\n${"=".repeat(67)}\n${extra}--- ${before}\n+++ ${after}\n${hunk}`;
    const statuses = (patch: string | undefined) => {
      const rendered = getRenderablePatch(patch);
      if (rendered?.kind !== "files") throw new Error("Expected a file diff");
      return rendered.files.map((f) => [resolveFileDiffPath(f), f.type]);
    };
    const created = file("/w/new file.txt", "@@ -0,0 +1,1 @@\n+new\n");
    const deleted = file("/w/old.txt", "@@ -1,1 +0,0 @@\n-old\n");
    const added = { operation: "added", path: "/w/new file.txt" } as const;
    const removed = { operation: "deleted", path: "/w/old.txt" } as const;
    const old = "/w/old.txt";
    const expectUnchanged = (
      fileName: string,
      diffStr: string,
      operation: "create" | "delete",
      changes?: readonly { operation: string; path: string; oldPath?: string }[],
    ) => expect(toolCallDiff({ fileName, diffStr, operation, changes }).patch).toBe(diffStr);

    // OpenCode 2 keeps one `added`/`deleted` entry alongside the top-level operation.
    for (const [fileName, diffStr, operation, changes, cwd, expected] of [
      ["/w/new file.txt", created, "create", undefined, "/w", [["new file.txt", "new"]]],
      [old, deleted, "delete", undefined, "/w", [["old.txt", "deleted"]]],
      ["/w/new file.txt", created, "create", [added], "/w", [["new file.txt", "new"]]],
      [old, deleted, "delete", [removed], "/w", [["old.txt", "deleted"]]],
      [
        "/w/empty.txt",
        file("/w/empty.txt"),
        "create",
        undefined,
        undefined,
        [["/w/empty.txt", "new"]],
      ],
    ] as const) {
      expect(statuses(toolCallDiff({ fileName, diffStr, operation, changes }, cwd).patch)).toEqual(
        expected,
      );
    }

    // Multi-file patches, renames, text with binary lines, and mixed hunks keep their parsed types.
    const multi = `${created}\n${file("/w/other.txt", "@@ -1,1 +1,1 @@\n-a\n+b\n")}`;
    const renamed = file("/w/b.txt", "@@ -1,1 +1,1 @@\n-a\n+b\n", "", "/w/a.txt", "/w/b.txt");
    const textBin = file("/w/notes.txt", "@@ -0,0 +1,1 @@\n+Binary files a and b differ\n");
    const modified = file("/w/a.txt", "@@ -1,1 +1,1 @@\n-old\n+new\n");
    for (const [fileName, diffStr, expected] of [
      [
        "/w/new file.txt",
        multi,
        [
          ["/w/new file.txt", "change"],
          ["/w/other.txt", "change"],
        ],
      ],
      ["/w/b.txt", renamed, [["/w/b.txt", "rename-changed"]]],
      ["/w/notes.txt", textBin, [["/w/notes.txt", "new"]]],
      ["/w/a.txt", modified, [["/w/a.txt", "change"]]],
    ] as const) {
      expect(statuses(toolCallDiff({ fileName, diffStr, operation: "create" }).patch)).toEqual(
        expected,
      );
    }

    // Explicit headers, `/dev/null` conflicts, binary patches, and conflicting `changes` pass through.
    expectUnchanged("/w/new file.txt", created, "create", [
      added,
      { operation: "added", path: "/w/other.txt" },
    ]);
    for (const [operation, before, after, hunk] of [
      ["create", old, "/dev/null", "@@ -1,1 +0,0 @@\n-old\n"],
      ["create", old, "/dev/null\t2026-01-01", ""],
      ["create", old, '"/dev/null"', ""],
      ["create", old, '  "/dev/null" \t2026-01-01', "@@ -0,0 +1,1 @@\n+new\n"],
      ["delete", "/dev/null\t2026-01-01", old, ""],
      ["delete", '"/dev/null"', old, "@@ -1,1 +0,0 @@\n-old\n"],
    ] as const) {
      expectUnchanged(old, file(old, hunk, "", before, after), operation);
    }
    for (const body of [
      "Binary files /w/img.png and /w/img.png differ\n",
      "GIT binary patch\nliteral 0\nHcmV?d00001\n",
    ]) {
      expectUnchanged("/w/img.png", file("/w/img.png", body), "create");
    }
    expectUnchanged(
      old,
      file(old, "@@ -1,1 +0,0 @@\n-old\n", "deleted file mode 100644\n"),
      "create",
    );
    for (const [operation, change] of [
      ["create", { operation: "modified", path: "/w/a.txt" }],
      ["create", { operation: "modify", path: "/w/a.txt" }],
      ["create", { operation: "rename", path: "/w/a.txt", oldPath: old }],
      ["delete", { operation: "added", path: "/w/a.txt" }],
    ] as const) {
      expectUnchanged("/w/a.txt", operation === "create" ? created : deleted, operation, [change]);
    }
  });

  it("preserves complete patches and unsupported provider output", () => {
    for (const operation of ["add", "delete"]) {
      const diffStr = [
        "diff --git a/a.ts b/a.ts",
        `--- ${operation === "add" ? "/dev/null" : "a/a.ts"}`,
        `+++ ${operation === "add" ? "b/a.ts" : "/dev/null"}`,
        operation === "add" ? "@@ -0,0 +1 @@" : "@@ -1 +0,0 @@",
        operation === "add" ? "+content" : "-content",
        "",
      ].join("\n");
      expect(
        toolCallDiff({ fileName: "a.ts", diffStr, changes: [{ operation, path: "a.ts" }] }).patch,
      ).toBe(diffStr);
    }
    for (const diffStr of [
      undefined,
      "",
      "provider output",
      "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b\n",
    ]) {
      expect(
        toolCallDiff({ fileName: "a.ts", ...(diffStr === undefined ? {} : { diffStr }) }).patch,
      ).toBe(diffStr);
    }
  });
});
