import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import {
  MAX_TOOL_OUTPUT_IMAGES,
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
  toolOutputImages,
} from "@t3tools/shared/toolOutput";

import { openCodeCommandFailed, openCodeToolOutput, openCodeToolTurnItem } from "./toolItems.ts";

describe("openCodeToolOutput", () => {
  it("preserves inline raster file content and leaves other files unserved", () => {
    const output = openCodeToolOutput("Preview complete", [
      { uri: "https://example.com/preview.png", mime: "image/png" },
      { uri: "file:///tmp/preview.png", mime: "image/png" },
      { uri: "data:image/svg+xml;base64,AAAA", mime: "image/svg+xml" },
      { uri: "data:image/png;base64,AAAA", mime: "image/jpeg" },
      { uri: "data:image/png;base64,", mime: "image/png" },
      { uri: "data:image/png;base64,iVBORw0KGgo=", mime: "image/png" },
    ]);
    expect(toolOutputImages(output)).toEqual([{ mimeType: "image/png", data: "iVBORw0KGgo=" }]);
    expect(output).toEqual({
      content: [
        { type: "text", text: "Preview complete" },
        { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
      ],
    });
    expect(openCodeToolOutput("Text result")).toBe("Text result");
    const oversized = "A".repeat(MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH + 4);
    const bounded = openCodeToolOutput(
      "Preview complete",
      Array.from({ length: MAX_TOOL_OUTPUT_IMAGES + 2 }, (_, index) => ({
        uri: `data:image/png;base64,${index === 0 ? oversized : "AQ=="}`,
        mime: "image/png",
      })),
    );
    expect(typeof bounded === "object" ? bounded.content.length : 0).toBe(
      MAX_TOOL_OUTPUT_IMAGES + 1,
    );
    const images = toolOutputImages(bounded);
    expect(images[0]?.data?.length).toBe(oversized.length);
    expect(images[1]?.data).toBe("AQ==");
  });
});

describe("openCodeToolTurnItem", () => {
  const project = (
    name: string,
    input: Record<string, unknown>,
    status: "running" | "completed" | "failed" | "interrupted" = "completed",
    completedMetadata?: unknown,
  ) =>
    openCodeToolTurnItem(
      {
        id: TurnItemId.make("tool-item"),
        threadId: ThreadId.make("thread"),
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status,
        title: null,
        startedAt: null,
        completedAt: null,
        updatedAt: DateTime.makeUnsafe("2026-12-16T00:00:00Z"),
      },
      {
        name,
        input,
        output: status === "failed" ? "Could not apply edit\n" : undefined,
        completedMetadata,
      },
    );

  it("only interprets native tools as commands, searches or file changes", () => {
    const input = { path: "README", query: "needle", command: "test" };
    const metadata = { exitCode: 1, files: [{ file: "README", status: "modified" }] };
    for (const name of [
      "openviking_write",
      "openviking_search",
      "github_edit_issue",
      "github_update_patch",
      "dispatch_job",
      "credit_check",
      "rewrite_prompt",
      "crm_shell_info",
      "newsroom_webhook",
      "remote_bash",
      "remote_grep",
      "remote_glob",
      "remote_lsp",
      "custom",
    ]) {
      expect(project(name, input, "completed", metadata)).toMatchObject({
        type: "dynamic_tool",
        toolName: name,
        input,
      });
      expect(openCodeCommandFailed(name, metadata)).toBe(false);
    }
    for (const name of ["shell", "bash"]) {
      expect(openCodeCommandFailed(name, metadata)).toBe(true);
    }
  });

  it.each(["edit", "write", "patch", "apply_patch"])("requires a local target for %s", (name) => {
    expect(project(name, {}, "running")).toMatchObject({
      type: "dynamic_tool",
      title: name.replace("_", " "),
      toolName: name,
    });
    for (const status of ["running", "failed", "interrupted", "completed"] as const) {
      for (const path of [
        undefined,
        "  ",
        "viking://~/doc",
        "https://example.org/doc",
        "x://remote/doc",
        "data:,x",
        "file:///tmp/encoded%2fseparator",
        "file:///tmp/name%0a",
      ]) {
        expect(project(name, { path }, status)).toMatchObject({
          type: "dynamic_tool",
          toolName: name,
        });
      }
    }
    for (const path of ["patch", "openviking_edit", "README"]) {
      expect(project(name, { path })).toMatchObject({ type: "file_change", fileName: path });
    }
  });

  it.each([
    {
      name: "deletion",
      toolName: "edit",
      input: { oldString: "old\n", newString: "", newText: "fallback" },
      expected: { oldStr: "old\n", newStr: "" },
    },
  ])("preserves exact file content for $name", ({ toolName, input, expected }) => {
    const item = project(toolName, { filePath: "src/index.ts", ...input });
    expect(item).toMatchObject({ type: "file_change", fileName: "src/index.ts", ...expected });
  });

  it.each([
    ["running", "patch", "*** Update File: src/my file.ts\r\n@@\r\n-old\r\n+new", "src/my file.ts"],
    ["failed", "patch", "*** Add File: new.ts\n+new", "new.ts"],
    ["running", "apply_patch", "*** Delete File: old.ts", "old.ts"],
    ["running", "patch", "*** Delete File: a.ts\n*** Add File: b.ts\n+new", "a.ts"],
    ["completed", "patch", "*** Add File: file:///tmp/a%20b\n+*** Delete File: b", "/tmp/a b"],
  ] as const)("labels a %s %s without file metadata for %s", (status, name, body, fileName) => {
    const item = project(name, { patchText: `*** Begin Patch\n${body}\n*** End Patch\n` }, status);
    expect(item).toMatchObject({ type: "file_change", fileName });
    if (status === "failed") expect(item).toHaveProperty("diffStr", "Could not apply edit\n");
  });

  it("keeps ordered targets and pairs a move with its update, even without metadata", () => {
    const patchText = [
      "*** Begin Patch",
      "*** Update File: patch",
      "*** Move to: openviking_edit",
      "@@",
      "-*** Delete File: fake",
      "+*** Add File: fake",
      "*** End of File",
      "*** Delete File: README",
      "*** Add File: 文 件.md",
      "+body",
      "*** End Patch",
    ].join("\r\n");
    for (const status of ["running", "failed", "completed"] as const) {
      expect(project("patch", { patchText }, status)).toMatchObject({
        type: "file_change",
        fileName: "openviking_edit",
        changes: [
          { operation: "move", oldPath: "patch", path: "openviking_edit" },
          { operation: "delete", path: "README" },
          { operation: "add", path: "文 件.md" },
        ],
      });
    }
    const input = {
      patchText: "*** Begin Patch\n*** Update File: a.ts\n*** Move to: b.ts\n*** End Patch",
    };
    const move = {
      type: "file_change",
      fileName: "b.ts",
      changes: [{ operation: "move", oldPath: "a.ts", path: "b.ts" }],
    };
    expect(project("apply_patch", input, "running")).toMatchObject(move);
    expect(
      project("patch", input, "completed", { files: [{ file: "b.ts", status: "modified" }] }),
    ).toMatchObject(move);
    expect(
      project(
        "patch",
        {
          patchText: "*** Begin Patch\n*** Update File: C:/old\n*** Move to: C:/new\n*** End Patch",
        },
        "completed",
        { files: [{ file: "C:\\new", status: "modified" }] },
      ),
    ).toMatchObject({ changes: [{ operation: "move", oldPath: "C:/old", path: "C:/new" }] });
    expect(
      project("apply_patch", input, "completed", {
        files: [{ filePath: "a.ts", movePath: "b.ts", type: "update" }],
      }),
    ).toMatchObject(move);
  });

  it("retains the input and error instead of guessing a partial patch target", () => {
    for (const patchText of [
      "invalid",
      "*** Begin Patch\n*** Delete File: README",
      "*** Update File: README\n*** End Patch",
      ...[
        "*** Update File:",
        "*** Move to: alone",
        "*** Add File: a\n*** Move to: b",
        "*** Update File: a\n*** Move to: b\n*** Move to: c",
        "*** Update File: a\n@@\n+body\n*** Move to: b",
        "*** Update File: a\n*** Move to: viking://~/b",
        "*** Delete File: a\n*** Update File: https://example.org/b",
        "*** Delete File: a\n*** Malformed File: b",
      ].map((body) => `*** Begin Patch\n${body}\n*** End Patch`),
    ]) {
      expect(project("patch", { patchText }, "failed")).toMatchObject({
        type: "dynamic_tool",
        toolName: "patch",
        input: { patchText },
        output: "Could not apply edit\n",
      });
    }
  });

  it("uses reported targets before input paths and never pairs a diff with a resource URI", () => {
    const input = { path: "requested" };
    const file = { file: "file:///tmp/reported", status: "modified", patch: "actual diff" };
    expect(project("edit", input, "completed", { files: [file] })).toMatchObject({
      type: "file_change",
      fileName: "/tmp/reported",
      diffStr: "actual diff\n",
    });
    for (const other of [{ file: "data:,x" }, { movePath: "viking://~/doc" }]) {
      expect(
        project("patch", input, "completed", { files: [file, { ...file, ...other }] }),
      ).toMatchObject({
        type: "dynamic_tool",
        toolName: "patch",
      });
    }
  });

  it("lists the files of an OpenCode 2 patch", () => {
    const patch = (name: string) =>
      `Index: ${name}\n${"=".repeat(67)}\n--- ${name}\n+++ ${name}\n@@ -1,1 +1,2 @@\n keep\n+${name}\n`;
    const item = openCodeToolTurnItem(
      {
        id: TurnItemId.make("patch-item"),
        threadId: ThreadId.make("thread"),
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "completed",
        title: "patch",
        startedAt: null,
        completedAt: null,
        updatedAt: DateTime.makeUnsafe("2026-11-04T00:00:00Z"),
      },
      // Shape of OpenCode 2.5 `patch` metadata.
      {
        name: "patch",
        input: { patchText: "*** Begin Patch" },
        output: "Success.",
        completedMetadata: {
          files: [
            { file: "a.ts", status: "modified", additions: 1, deletions: 0, patch: patch("a.ts") },
            { file: "b.ts", status: "added", additions: 2, deletions: 1, patch: patch("b.ts") },
          ],
        },
      },
    );
    expect(item).toMatchObject({
      type: "file_change",
      fileName: "a.ts",
      changes: [
        { operation: "modified", path: "a.ts" },
        { operation: "added", path: "b.ts" },
      ],
    });
  });

  it.each([
    { names: ["first", "second"], listed: true },
    { names: ["first"], listed: false },
  ])("names the files an apply_patch added: $names", ({ names, listed }) => {
    const patch = (name: string) =>
      `Index: /workspace/${name}.txt\n${"=".repeat(67)}\n--- /workspace/${name}.txt\n+++ /workspace/${name}.txt\n@@ -0,0 +1,1 @@\n+${name}\n`;
    const diff = `${names.map(patch).join("\n")}\n`;
    const item = openCodeToolTurnItem(
      {
        id: TurnItemId.make("patch-item"),
        threadId: ThreadId.make("thread"),
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "completed",
        title: "apply_patch",
        startedAt: null,
        completedAt: null,
        updatedAt: DateTime.makeUnsafe("2026-11-04T00:00:00Z"),
      },
      // Captured from OpenCode 1.19.4.
      {
        name: "apply_patch",
        input: { patchText: names.map((name) => `*** Add File: ${name}.txt\n+${name}`).join("\n") },
        output: "Success. Updated the following files",
        completedMetadata: {
          diff,
          files: names.map((name) => ({ filePath: `/workspace/${name}.txt`, type: "add" })),
        },
      },
    );
    const changes = names.map((name) => ({ operation: "add", path: `/workspace/${name}.txt` }));
    expect(item).toMatchObject({ fileName: "/workspace/first.txt", diffStr: diff });
    expect(item.type === "file_change" && item.changes).toEqual(listed ? changes : undefined);
  });

  it.each([
    {
      toolName: "edit",
      input: { filePath: "sample.txt", oldString: "line6", newString: "line six" },
    },
    {
      toolName: "apply_patch",
      input: {
        patchText:
          "*** Begin Patch\n*** Update File: sample.txt\n@@\n-line6\n+line six\n*** End Patch\n",
      },
    },
  ])("keeps the OpenCode 2 patch of a $toolName call", ({ toolName, input }) => {
    const patch = `Index: /workspace/sample.txt\n${"=".repeat(67)}\n--- /workspace/sample.txt\n+++ /workspace/sample.txt\n@@ -4,5 +4,5 @@\n line4\n line5\n-line6\n+line six\n line7\n line8\n`;
    const item = openCodeToolTurnItem(
      {
        id: TurnItemId.make("edit-item"),
        threadId: ThreadId.make("thread"),
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "completed",
        title: toolName,
        startedAt: null,
        completedAt: null,
        updatedAt: DateTime.makeUnsafe("2026-12-16T00:00:00Z"),
      },
      // Shape captured from OpenCode 2.5.1.
      {
        name: toolName,
        input,
        output: "Success. Updated the following files:\nM sample.txt",
        completedMetadata: {
          files: [{ file: "sample.txt", patch, status: "modified", additions: 1, deletions: 1 }],
          truncated: false,
        },
      },
    );
    expect(item).toMatchObject({
      type: "file_change",
      fileName: "sample.txt",
      operation: "edit",
      diffStr: patch,
      additions: 1,
      deletions: 1,
    });
  });

  it("splits grep output into one result per matched line", () => {
    const item = openCodeToolTurnItem(
      {
        id: TurnItemId.make("grep-item"),
        threadId: ThreadId.make("thread"),
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "completed",
        title: "grep",
        startedAt: null,
        completedAt: null,
        updatedAt: DateTime.makeUnsafe("2026-11-04T00:00:00Z"),
      },
      {
        name: "grep",
        input: { pattern: "export const \\w+", path: "/repo/src" },
        // Captured from OpenCode 2.4.1.
        output:
          'Found 2 matches\n/repo/src/one.ts:\n  Line 1: export const heading = "intro";\n\n\n/repo/src/two.ts:\n  Line 1: export const second = 2;',
        completedMetadata: undefined,
      },
    );
    expect(item).toMatchObject({
      type: "file_search",
      pattern: "export const \\w+",
      results: [
        { fileName: "/repo/src/one.ts", line: 1, preview: 'export const heading = "intro";' },
        { fileName: "/repo/src/two.ts", line: 1, preview: "export const second = 2;" },
      ],
    });
  });
});
