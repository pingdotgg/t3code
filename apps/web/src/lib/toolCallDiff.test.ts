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
        const lines = content.split("\n").length;
        expect(file.additionLines).toHaveLength(operation === "add" ? lines : 0);
        expect(file.deletionLines).toHaveLength(operation === "delete" ? lines : 0);
        expect((operation === "add" ? file.additionLines : file.deletionLines).join("")).toBe(
          recordedContent,
        );
      }
    }
  });

  it("keeps content-only writes out of the patch and preserves empty recorded content", () => {
    for (const operation of ["add", "delete"]) {
      expect(
        toolCallDiff({
          fileName: "empty.ts",
          diffStr: "",
          changes: [{ operation, path: "empty.ts" }],
        }).content,
      ).toEqual([
        {
          label: operation === "add" ? "Recorded content after" : "Recorded content before",
          text: "",
        },
      ]);
    }
    for (const status of ["running", "cancelled", "failed"] as const) {
      expect(toolCallDiff({ fileName: "a.ts", oldStr: "before", newStr: "", status })).toEqual({
        patch: undefined,
        content: [
          { label: "Recorded content before", text: "before" },
          { label: "Recorded content after", text: "" },
        ],
        truncated: false,
      });
    }
    expect(toolCallDiff({ fileName: "a.ts", newStr: "after" }).content).toEqual([
      { label: "Recorded content after", text: "after" },
    ]);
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

  it.each(['/repo"name', "/repo\tname"])("relativizes synthesized headers under %j", (root) => {
    const diffStr = "@@ -1 +1 @@\n-x\n+y\n";
    const { patch } = toolCallDiff({ fileName: `${root}/src/a.ts`, diffStr }, root);
    const rendered = getRenderablePatch(patch);
    if (rendered?.kind !== "files") throw new Error("Expected a file diff");
    expect(patch?.endsWith(diffStr)).toBe(true);
    expect(rendered.files.map(resolveFileDiffPath)).toEqual(["src/a.ts"]);
  });

  it("keeps a tab inside a quoted Claude Write filename", () => {
    const diffStr = '--- /dev/null\n+++ "/w/name\\tpart.txt"\n@@ -0,0 +1,1 @@\n+hello\n';
    const rendered = getRenderablePatch(
      toolCallDiff({ fileName: "/w/name\tpart.txt", diffStr }, "/w").patch,
    );
    if (rendered?.kind !== "files") throw new Error("Expected a file diff");
    expect(rendered.files.map((file) => resolveFileDiffPath(file))).toEqual(["name\tpart.txt"]);
    expect(getDiffLineStat(rendered.files)).toEqual({ additions: 1, deletions: 0 });
  });

  it("preserves a multi-file patch whose first change is an empty file", () => {
    const diffStr = [
      'diff --git "a/empty.ts" "b/empty.ts"',
      "--- /dev/null",
      '+++ "b/empty.ts"',
      'diff --git "a/c.ts" "b/c.ts"',
      '--- "a/c.ts"',
      '+++ "b/c.ts"',
      "@@ -1 +1 @@",
      "-before",
      "+after",
      'diff --git "a/gone.ts" "b/gone.ts"',
      '--- "a/gone.ts"',
      "+++ /dev/null",
      "",
    ].join("\n");
    const { patch } = toolCallDiff({
      fileName: "empty.ts",
      diffStr,
      changes: [
        { operation: "add", path: "empty.ts" },
        { operation: "update", path: "c.ts" },
        { operation: "delete", path: "gone.ts" },
      ],
    });
    expect(patch).toBe(diffStr);
  });

  it("keeps both files of a multi-file add whose first path has a control character", () => {
    const diffStr = [
      'diff --git "a//w/odd\\aname.txt" "b//w/odd\\aname.txt"',
      "--- /dev/null",
      '+++ "b//w/odd\\aname.txt"',
      "@@ -0,0 +1,1 @@",
      "+hello",
      'diff --git "a//w/z-normal.txt" "b//w/z-normal.txt"',
      "--- /dev/null",
      '+++ "b//w/z-normal.txt"',
      "@@ -0,0 +1,1 @@",
      "+hello",
      "",
    ].join("\n");
    const { patch } = toolCallDiff(
      {
        fileName: "/w/odd\u0007name.txt",
        diffStr,
        status: "completed",
        changes: [
          { operation: "add", path: "/w/odd\u0007name.txt" },
          { operation: "add", path: "/w/z-normal.txt" },
        ],
      },
      "/w",
    );
    const rendered = getRenderablePatch(patch);
    if (rendered?.kind !== "files") throw new Error("Expected a file diff");
    expect(rendered.files.map(resolveFileDiffPath)).toEqual(["odd\u0007name.txt", "z-normal.txt"]);
    expect(rendered.files.map((file) => file.additionLines)).toEqual([["hello\n"], ["hello\n"]]);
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

  it("keeps a truncated multi-file git patch's complete files when cut inside a later file header", () => {
    for (const operation of ["add", "delete"] as const) {
      const firstFile = [
        'diff --git "a/first.ts" "b/first.ts"',
        `--- ${operation === "add" ? "/dev/null" : '"a/first.ts"'}`,
        `+++ ${operation === "add" ? '"b/first.ts"' : "/dev/null"}`,
        operation === "add" ? "@@ -0,0 +1,1 @@" : "@@ -1,1 +0,0 @@",
        operation === "add" ? "+first" : "-first",
        "",
      ].join("\n");
      const { patch } = toolCallDiff({
        fileName: "first.ts",
        diffStr: `${firstFile}diff --git "a/second.ts" "b/sec\n… output truncated for transport`,
        changes: [
          { operation, path: "first.ts" },
          { operation: "update", path: "second.ts" },
        ],
      });
      expect(patch).toBe(firstFile);
    }
  });

  it("wraps one added file whose content repeats its own hunk-less header", () => {
    const diffStr = ["diff --git a/a.patch b/a.patch", "diff --git a/a.patch b/a.patch", ""].join(
      "\n",
    );
    const { patch } = toolCallDiff({
      fileName: "a.patch",
      diffStr,
      changes: [{ operation: "add", path: "a.patch" }],
    });
    expect(patch).toContain("@@ -0,0 +1,2 @@\n+diff --git a/a.patch b/a.patch\n");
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
