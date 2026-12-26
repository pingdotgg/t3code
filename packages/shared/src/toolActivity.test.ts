import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyToolActivity,
  collectToolFilePaths,
  commandNotificationLabel,
  fileChangeOperation,
  mergeToolActivityData,
  truncatedCommandNotificationPrefix,
} from "./toolActivity.ts";
import { dynamicToolTitle } from "./toolActivityCopy.ts";

describe("toolActivity", () => {
  it("collects only file targets, decoding file URLs once", () => {
    const paths = [".env", "README", "C:\\dir\\a", "\\\\host\\share\\b", "~/c"];
    expect(
      collectToolFilePaths({
        input: { uri: "file:///tmp/resource", query: "needle", path: "viking://~/doc" },
        changes: [
          { oldPath: "https://example.org/a", path: "data:,body" },
          { path: "file:///tmp/nul%00", filePath: "file:///tmp/%FF" },
          ...paths.map((path) => ({ path })),
          { path: "file://localhost/tmp/a%20b%2520" },
          { path: "file:///C:/some%20file" },
          { path: "file://server/share/doc" },
        ],
      }),
    ).toEqual([...paths, "/tmp/a b%20", "C:/some file", "\\\\server\\share\\doc"]);
  });

  it("labels ordinary dynamic tools with a compact resource or query, without URL credentials", () => {
    expect(dynamicToolTitle("openviking_edit", {})).toBe("openviking_edit");
    expect(dynamicToolTitle("lookup", { query: "needle" }, "Find issues")).toBeUndefined();
    expect(
      dynamicToolTitle("openviking_edit", { uri: "viking://~/scratch/doc.md", old_string: "body" }),
    ).toBe("openviking_edit · viking://~/scratch/doc.md");
    expect(dynamicToolTitle("openviking_edit", { uri: "viking://~/scratch/文 件.md" })).toBe(
      "openviking_edit · viking://~/scratch/文 件.md",
    );
    expect(
      dynamicToolTitle("openviking_search", { query: "时间线", target_uri: "viking://~/docs" }),
    ).toBe("openviking_search · 时间线");
    expect(
      dynamicToolTitle("lookup", { uri: "https://user:secret@example.org/doc?token=abc#xyz" }),
    ).toBe("lookup · https://example.org/doc");
    expect(dynamicToolTitle("lookup", { uri: "data:,private" })).toBeUndefined();
    expect(
      dynamicToolTitle("lookup", { query: "see https://user:secret@example.org/" }),
    ).toBeUndefined();
    expect(dynamicToolTitle("lookup", { query: "x".repeat(10_000) })?.length).toBeLessThan(200);
  });

  it("classifies from kind and toolName without sniffing titles", () => {
    expect(classifyToolActivity({ data: { kind: "read" } })).toBe("read");
    expect(classifyToolActivity({ data: { toolName: "Grep" } })).toBe("search");
    expect(classifyToolActivity({ data: { toolName: "Read" } })).toBe("read");
    for (const toolName of ["github.read_file", "mongodb.find", "mcp__github__read_file"]) {
      expect(classifyToolActivity({ data: { toolName } })).toBe("other");
    }
    expect(classifyToolActivity({ title: "Find", data: {} })).toBe("other");
  });

  it("keeps the previous rawInput when a later update is empty and replaces it otherwise", () => {
    expect(
      mergeToolActivityData({ rawInput: { path: "src/a.ts" } }, { rawInput: {}, kind: "read" }),
    ).toEqual({
      rawInput: { path: "src/a.ts" },
      kind: "read",
    });
    expect(
      mergeToolActivityData({ rawInput: { path: "src/a.ts" } }, { rawInput: { startLine: 4 } }),
    ).toEqual({ rawInput: { startLine: 4 } });
  });

  it("parses only single-command notifications and rejects multi-command summaries", () => {
    const command = (summary: string) => ({ source: { kind: "command" as const }, summary });

    for (const summary of [
      'Command "npm test" and command "npm run lint" finished',
      'Command "npm test" failed (exit 1) and command "npm run lint" finished',
      'Command "a" failed (exit 1), command was stopped (exit -15) and command "c" finished',
    ]) {
      expect(commandNotificationLabel(command(summary))).toBeUndefined();
      expect(truncatedCommandNotificationPrefix(command(summary))).toBeUndefined();
    }

    expect(commandNotificationLabel(command('Command "echo "a" and command" finished'))).toEqual({
      label: 'Command "echo "a" and command',
      command: 'echo "a" and command',
      suffix: '" finished',
    });
    expect(
      truncatedCommandNotificationPrefix(command('Command "pnpm test --filter…" failed (exit -1)')),
    ).toBe("pnpm test --filter");

    const counted = (commandCount: number) => ({
      source: { kind: "command" as const, commandCount },
      summary: 'Command "alpha" and command "beta…" finished',
    });
    expect(commandNotificationLabel(counted(1))?.suffix).toBe('" finished');
    expect(truncatedCommandNotificationPrefix(counted(1))).toBe('alpha" and command "beta');
    expect(commandNotificationLabel(counted(2))).toBeUndefined();
  });

  it("maps OpenCode 2 single-file patch statuses and leaves multi-file changes undefined", () => {
    const fileChange = (
      extra: Pick<
        Extract<OrchestrationV2TurnItem, { type: "file_change" }>,
        "operation" | "changes"
      >,
    ): Extract<OrchestrationV2TurnItem, { type: "file_change" }> => ({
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
      updatedAt: DateTime.makeUnsafe("2026-12-16T00:00:00Z"),
      type: "file_change",
      fileName: "sample.txt",
      ...extra,
    });

    expect(
      fileChangeOperation(
        fileChange({ operation: "create", changes: [{ operation: "added", path: "sample.txt" }] }),
      ),
    ).toBe("create");
    expect(
      fileChangeOperation(
        fileChange({ operation: "edit", changes: [{ operation: "modified", path: "sample.txt" }] }),
      ),
    ).toBe("edit");
    expect(
      fileChangeOperation(
        fileChange({
          operation: "delete",
          changes: [{ operation: "deleted", path: "sample.txt" }],
        }),
      ),
    ).toBe("delete");
    expect(
      fileChangeOperation(
        fileChange({
          changes: [{ operation: "modified", path: "new.txt", oldPath: "old.txt" }],
        }),
      ),
    ).toBe("move");
    expect(
      fileChangeOperation(
        fileChange({
          operation: "edit",
          changes: [
            { operation: "modified", path: "a.ts" },
            { operation: "added", path: "b.ts" },
          ],
        }),
      ),
    ).toBeUndefined();
  });
});
