import {
  ChatAttachmentId,
  CheckpointId,
  CheckpointScopeId,
  MessageId,
  NodeId,
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2TurnItem,
  PlanId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  buildThreadExportFilename,
  formatThreadExport,
  type ThreadExportDocument,
  type ThreadExportProjectionInput,
} from "./threadExport.ts";

const t0 = DateTime.makeUnsafe("2026-06-01T10:00:00.000Z");
const t1 = DateTime.makeUnsafe("2026-06-01T10:01:00.000Z");
const t2 = DateTime.makeUnsafe("2026-06-01T10:02:00.000Z");
const t3 = DateTime.makeUnsafe("2026-06-01T10:03:00.000Z");

const decodeAppThread = Schema.decodeSync(OrchestrationV2AppThread);
const decodeConversationMessage = Schema.decodeSync(OrchestrationV2ConversationMessage);
const decodeTurnItem = Schema.decodeUnknownSync(OrchestrationV2TurnItem);

const baseThread = decodeAppThread({
  id: ThreadId.make("thread-export-1"),
  projectId: ProjectId.make("project-1"),
  title: "Fix export edge cases",
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: "feat/thread-export",
  worktreePath: "/repo/worktrees/thread-export",
  activeProviderThreadId: null,
  lineage: {
    rootThreadId: ThreadId.make("thread-export-1"),
    parentThreadId: null,
    relationshipToParent: null,
  },
  forkedFrom: null,
  createdBy: "user",
  creationSource: "web",
  createdAt: t0,
  updatedAt: t3,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
});

function projected(
  position: number,
  item: OrchestrationV2TurnItem,
): OrchestrationV2ProjectedTurnItem {
  return {
    position,
    visibility: "local",
    sourceThreadId: baseThread.id,
    sourceItemId: item.id,
    item,
  };
}

function makeItem(input: Record<string, unknown>): OrchestrationV2TurnItem {
  return decodeTurnItem({
    threadId: baseThread.id,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    status: "completed",
    title: null,
    startedAt: t1,
    completedAt: t1,
    updatedAt: t1,
    ...input,
  });
}

describe("formatThreadExport", () => {
  it("exports an empty thread cleanly in Markdown and JSON", () => {
    const projection: ThreadExportProjectionInput = {
      thread: baseThread,
      visibleTurnItems: [],
      updatedAt: t3,
    };

    const md = formatThreadExport(projection, { format: "md" });
    expect(md.format).toBe("md");
    expect(md.filename).toBe("fix-export-edge-cases.md");
    expect(md.mimeType).toBe("text/markdown; charset=utf-8");
    expect(md.content).toContain("# Fix export edge cases");
    expect(md.content).toContain("- **Thread ID:** `thread-export-1`");
    expect(md.content).toContain("- **Provider:** `codex`");
    expect(md.content).toContain("- **Model:** `gpt-5.4`");
    expect(md.content).toContain("- **Branch:** `feat/thread-export`");
    expect(md.content).toContain("_No messages._");

    const json = formatThreadExport(projection, { format: "json" });
    expect(json.format).toBe("json");
    expect(json.filename).toBe("fix-export-edge-cases.json");
    expect(json.mimeType).toBe("application/json; charset=utf-8");
    const parsed = JSON.parse(json.content) as ThreadExportDocument;
    expect(parsed).toEqual({
      version: 1,
      thread: {
        id: "thread-export-1",
        title: "Fix export edge cases",
        projectId: "project-1",
        provider: "codex",
        model: "gpt-5.4",
        branch: "feat/thread-export",
        worktreePath: "/repo/worktrees/thread-export",
        createdAt: "2026-06-01T10:00:00.000Z",
        updatedAt: "2026-06-01T10:03:00.000Z",
        archivedAt: null,
      },
      includeTools: false,
      entries: [],
    });
  });

  it("orders messages and toggles tool calls and diffs with includeTools", () => {
    const userItem = makeItem({
      id: TurnItemId.make("item-0"),
      ordinal: 0,
      type: "user_message",
      createdBy: "user",
      creationSource: "web",
      messageId: MessageId.make("msg-1"),
      inputIntent: "turn_start",
      text: "",
      textOmitted: true,
      attachments: [
        {
          type: "file",
          id: ChatAttachmentId.make("att-1"),
          name: "spec.md",
          mimeType: "text/markdown",
          sizeBytes: 128,
        },
      ],
      startedAt: t1,
      completedAt: t1,
      updatedAt: t1,
    });
    const cmdItem = makeItem({
      id: TurnItemId.make("item-1"),
      ordinal: 1,
      type: "command_execution",
      title: "Run tests",
      input: "pnpm test",
      output: "All 3 tests passed.",
      exitCode: 0,
      startedAt: t2,
      completedAt: t2,
      updatedAt: t2,
    });
    const fileItem = makeItem({
      id: TurnItemId.make("item-2"),
      ordinal: 2,
      type: "file_change",
      fileName: "src/app.ts",
      additions: 2,
      deletions: 1,
      diffStr: "@@ -1 +1,2 @@\n-const a = 1;\n+const a = 2;\n+export { a };",
      startedAt: t2,
      completedAt: t2,
      updatedAt: t2,
    });
    const assistantItem = makeItem({
      id: TurnItemId.make("item-3"),
      ordinal: 3,
      type: "assistant_message",
      messageId: MessageId.make("msg-2"),
      text: "Updated `src/app.ts` and verified tests.",
      streaming: false,
      startedAt: t3,
      completedAt: t3,
      updatedAt: t3,
    });
    const checkpointItem = makeItem({
      id: TurnItemId.make("item-4"),
      ordinal: 4,
      type: "checkpoint",
      checkpointId: CheckpointId.make("cp-1"),
      scopeId: CheckpointScopeId.make("scope-1"),
      files: [{ path: "src/app.ts", kind: "modified", additions: 2, deletions: 1 }],
      startedAt: t3,
      completedAt: t3,
      updatedAt: t3,
    });
    const planItem = makeItem({
      id: TurnItemId.make("item-5"),
      ordinal: 5,
      type: "proposed_plan",
      planId: PlanId.make("plan-1"),
      markdown: "# Plan\n\n```ts\nconsole.log('hi');\n```",
      streaming: false,
      startedAt: t3,
      completedAt: t3,
      updatedAt: t3,
    });
    const subagentItem = makeItem({
      id: TurnItemId.make("item-6"),
      ordinal: 6,
      type: "subagent",
      subagentId: NodeId.make("node-1"),
      origin: "app_owned",
      driver: "codex",
      providerInstanceId: ProviderInstanceId.make("codex"),
      childThreadId: ThreadId.make("child-1"),
      prompt: "Check edge cases",
      result: "No issues found.",
      startedAt: t3,
      completedAt: t3,
      updatedAt: t3,
    });

    const messages = [
      decodeConversationMessage({
        id: MessageId.make("msg-1"),
        threadId: baseThread.id,
        runId: null,
        nodeId: null,
        role: "user",
        createdBy: "user",
        creationSource: "web",
        text: "Please update app.ts and run tests.",
        attachments: [],
        streaming: false,
        createdAt: t1,
        updatedAt: t1,
      }),
    ];

    // Supply rows out of position order to confirm sorting by position.
    const projection: ThreadExportProjectionInput = {
      thread: baseThread,
      messages,
      visibleTurnItems: [
        projected(3, assistantItem),
        projected(1, cmdItem),
        projected(0, userItem),
        projected(2, fileItem),
        projected(4, checkpointItem),
        projected(5, planItem),
        projected(6, subagentItem),
      ],
      updatedAt: t3,
    };

    const withoutToolsJson = JSON.parse(
      formatThreadExport(projection, { format: "json", includeTools: false }).content,
    ) as ThreadExportDocument;
    expect(withoutToolsJson.includeTools).toBe(false);
    expect(withoutToolsJson.entries.map((entry) => entry.id)).toEqual(["item-0", "item-3"]);
    expect(withoutToolsJson.entries[0]).toMatchObject({
      kind: "message",
      role: "user",
      text: "Please update app.ts and run tests.",
      attachments: [{ id: "att-1", name: "spec.md", mimeType: "text/markdown", sizeBytes: 128 }],
    });

    const withoutToolsMd = formatThreadExport(projection, { format: "md", includeTools: false });
    expect(withoutToolsMd.content).toContain("Please update app.ts and run tests.");
    expect(withoutToolsMd.content).toContain("`spec.md`");
    expect(withoutToolsMd.content).not.toContain("Tool: Command");
    expect(withoutToolsMd.content).not.toContain("Tool: File Change");

    const withToolsJson = JSON.parse(
      formatThreadExport(projection, { format: "json", includeTools: true }).content,
    ) as ThreadExportDocument;
    expect(withToolsJson.includeTools).toBe(true);
    expect(withToolsJson.entries.map((entry) => entry.id)).toEqual([
      "item-0",
      "item-1",
      "item-2",
      "item-3",
      "item-4",
      "item-5",
      "item-6",
    ]);
    expect(withToolsJson.entries[1]).toMatchObject({
      kind: "tool",
      toolType: "command_execution",
      command: "pnpm test",
      output: "All 3 tests passed.",
      exitCode: 0,
    });
    expect(withToolsJson.entries[2]).toMatchObject({
      kind: "tool",
      toolType: "file_change",
      fileName: "src/app.ts",
      additions: 2,
      deletions: 1,
      diff: "@@ -1 +1,2 @@\n-const a = 1;\n+const a = 2;\n+export { a };",
    });

    const withToolsMd = formatThreadExport(projection, { format: "md", includeTools: true });
    expect(withToolsMd.content).toContain("### Tool: Command: Run tests");
    expect(withToolsMd.content).toContain("```sh\npnpm test\n```");
    expect(withToolsMd.content).toContain("### Tool: File Change: `src/app.ts` (+2 / -1)");
    expect(withToolsMd.content).toContain("```diff\n@@ -1 +1,2 @@");
    expect(withToolsMd.content).toContain("### Tool: Checkpoint `cp-1`");
    expect(withToolsMd.content).toContain(
      "````markdown\n# Plan\n\n```ts\nconsole.log('hi');\n```\n````",
    );
    expect(withToolsMd.content).toContain("### Tool: Subagent");
  });

  it("handles nested code fences and special characters safely", () => {
    const specialThread = decodeAppThread({
      ...baseThread,
      title: "Fix `backticks` & <tags>\nsecond line — café 界",
      branch: "fix/`quoted`",
    });
    const commandWithNestedFences = makeItem({
      id: TurnItemId.make("item-fence"),
      ordinal: 0,
      type: "command_execution",
      input: "cat README.md",
      output: "Outer:\r\n````md\r\n```ts\r\nconst x = `hi`;\r\n```\r\n````",
      exitCode: 0,
    });
    const dynamicToolWithSpecialChars = makeItem({
      id: TurnItemId.make("item-dyn"),
      ordinal: 1,
      type: "dynamic_tool",
      toolName: "read`file",
      input: { path: "a/b`c.ts", quote: '"hello"' },
      output: '```json\n{"ok": true}\n```',
    });

    const md = formatThreadExport(
      {
        thread: specialThread,
        visibleTurnItems: [
          projected(0, commandWithNestedFences),
          projected(1, dynamicToolWithSpecialChars),
        ],
        updatedAt: t3,
      },
      { format: "md", includeTools: true },
    );

    expect(md.content).toContain("# Fix `backticks` & <tags> second line — café 界");
    expect(md.content).toContain("- **Branch:** `` fix/`quoted` ``");
    // Output contains a 4-backtick fence, so the outer fence must use 5 backticks.
    expect(md.content).toContain(
      "`````text\nOuter:\n````md\n```ts\nconst x = `hi`;\n```\n````\n`````",
    );
    expect(md.content).toContain("### Tool: ``read`file``");
    expect(md.content).toContain('````text\n```json\n{"ok": true}\n```\n````');
  });

  it("sanitizes filenames and falls back cleanly for non-ASCII titles", () => {
    expect(
      buildThreadExportFilename(
        { id: ThreadId.make("thread-1"), title: "../../../etc/passwd — Café!" },
        "md",
      ),
    ).toBe("etc-passwd-cafe.md");
    expect(
      buildThreadExportFilename({ id: ThreadId.make("abc_123"), title: "界界界" }, "json"),
    ).toBe("thread-abc_123.json");
  });

  it("includes inherited messages and error details while skipping non-tool metadata items", () => {
    const inheritedUser = makeItem({
      id: TurnItemId.make("item-inherited"),
      ordinal: 0,
      type: "user_message",
      createdBy: "user",
      creationSource: "web",
      messageId: MessageId.make("msg-inherited"),
      inputIntent: "turn_start",
      text: "From parent thread",
      attachments: [],
    });
    const reasoningItem = makeItem({
      id: TurnItemId.make("item-reasoning"),
      ordinal: 1,
      type: "reasoning",
      text: "Internal thought",
      streaming: false,
    });
    const errorItem = makeItem({
      id: TurnItemId.make("item-error"),
      ordinal: 2,
      type: "error",
      status: "failed",
      title: "Rate limit",
      failure: {
        class: "usage_limit",
        message: "Quota reached",
        code: "rate_limit_exceeded",
        retryable: true,
      },
    });

    const projection: ThreadExportProjectionInput = {
      thread: baseThread,
      visibleTurnItems: [
        {
          position: 0,
          visibility: "inherited",
          sourceThreadId: ThreadId.make("parent-thread"),
          sourceItemId: inheritedUser.id,
          item: inheritedUser,
        },
        projected(1, reasoningItem),
        projected(2, errorItem),
      ],
      updatedAt: t3,
    };

    const md = formatThreadExport(projection, { format: "md", includeTools: true });
    expect(md.content).toContain("From parent thread");
    expect(md.content).not.toContain("Internal thought");
    expect(md.content).toContain(
      "### Error: Rate limit (usage_limit, code: `rate_limit_exceeded`,",
    );
    expect(md.content).toContain("Quota reached");
  });
});
