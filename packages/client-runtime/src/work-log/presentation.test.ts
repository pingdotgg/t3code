import { describe, expect, it } from "vite-plus/test";

import { ThreadId, TurnItemId, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  liveThoughtLine,
  resolveViewedImageAsset,
  resolveWorkEntryToolPresentation,
  summarizeToolGroup,
  toolItemForDisplay,
  type WorkLogPresentationEntry,
  workEntryIndicatesToolFailure,
  workEntryDisplayIndicatesToolFailure,
  workEntriesViewedImages,
} from "./presentation.js";
import { extractToolActivityPresentation } from "./toolPresentation.js";

describe("liveThoughtLine", () => {
  it.each([
    [
      "Use **bold**, ***both***, 这是**重点**内容 and **Read**/**Write**.",
      "Use bold, both, 这是重点内容 and Read/Write.",
    ],
    ["Use foo**bar**baz now.", "Use foobarbaz now."],
    [
      "Use **API**s, (**a note**) and **npm test**(ci) now.",
      "Use APIs, (a note) and npm test(ci) now.",
    ],
    ["Check **/usr/bin/** now.", "Check /usr/bin/ now."],
    ["Check **/usr/bin** now.", "Check /usr/bin now."],
    [
      "Check **/path with spaces/** now, then **/my dir/**.",
      "Check /path with spaces/ now, then /my dir/.",
    ],
    ["**Exploring apps/web/**\n\nI need to look at the rows.", "Exploring apps/web/"],
    ["Use **multiple\nlines** now.", "Use multiple lines now."],
    ["**Inspecting the repo\n\nCheck packages/**", "Inspecting the repo Check packages/**"],
    [
      "Compare **/*.ts, packages/**/src/**/*.ts, and dist/**.",
      "Compare **/*.ts, packages/**/src/**/*.ts, and dist/**.",
    ],
    [
      "Compare **/*.ts, **/foo/**, and dist/**, then verify **bold**/path and (a+b)**2 = 4.",
      "Compare **/*.ts, **/foo/**, and dist/**, then verify bold/path and (a+b)**2 = 4.",
    ],
    ["Ignore **\\node_modules and build\\** here.", "Ignore **\\node_modules and build\\** here."],
    [
      "Compute 2**3 = 8, (a+b)**(n-1), arr[i]**2, and 2 ** 3.",
      "Compute 2**3 = 8, (a+b)**(n-1), arr[i]**2, and 2 ** 3.",
    ],
    [
      "Square (a+b)**2 and (c)**(d), then f(**opts).",
      "Square (a+b)**2 and (c)**(d), then f(**opts).",
    ],
    ["Redacted ****1234 here.", "Redacted ****1234 here."],
    ["Search `**/foo/**` and `2**3` next.", "Search **/foo/** and 2**3 next."],
    ["Check **the `**/*.ts` glob** in dist/** now.", "Check the **/*.ts glob in dist/** now."],
  ])("strips bold markers and keeps literal double asterisks in %j", (thought, expected) => {
    expect(liveThoughtLine(thought)).toBe(expected);
  });

  it.each([
    ["See [Foo](https://en.wikipedia.org/wiki/Foo_(bar)) now.", "See Foo now."],
    ["See [Foo](https://example.com/a\\)b) now.", "See Foo now."],
    ["See ![diagram](img_(1).png) and [docs](https://x.dev).", "See diagram and docs."],
  ])("keeps only the label of a markdown link in %j", (thought, expected) => {
    expect(liveThoughtLine(thought)).toBe(expected);
  });
});

function commandItem(
  fields: Partial<Extract<OrchestrationV2TurnItem, { type: "command_execution" }>> = {},
): Extract<OrchestrationV2TurnItem, { type: "command_execution" }> {
  return {
    id: TurnItemId.make("command"),
    threadId: ThreadId.make("thread"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-09-08T00:00:00.000Z"),
    type: "command_execution",
    input: 'rg "command not found"',
    ...fields,
  };
}

describe("workEntryIndicatesToolFailure", () => {
  const base = {
    id: "w1",
    createdAt: "2026-01-01T00:00:00.000Z",
    label: "Read",
  };

  it.each([
    [{ exitCode: 2 }, true],
    [{ output: "sh: missing-command: command not found" }, true],
  ] as const)(
    "preserves command failure state after removing displayed output: %j",
    (fields, failed) => {
      const structuredPayload = commandItem(fields);
      const entry: WorkLogPresentationEntry = {
        ...base,
        tone: "tool",
        itemType: "command_execution",
        toolLifecycleStatus: "completed",
        structuredPayload,
      };
      expect(workEntryDisplayIndicatesToolFailure(entry)).toBe(failed);
      expect(JSON.stringify(toolItemForDisplay(structuredPayload))).not.toContain('"output":');
    },
  );

  it.each(["logs/app.log:12: Error: ENOENT: no such file or directory"])(
    "trusts a zero exit code over failure text in the output and command: %s",
    (output) => {
      const entry: WorkLogPresentationEntry = {
        ...base,
        tone: "tool",
        itemType: "command_execution",
        toolLifecycleStatus: "completed",
        command: 'rg -n "ENOENT|exit code" logs fixtures',
        structuredPayload: commandItem({ output, exitCode: 0, outputIndicatesFailure: true }),
      };
      expect(workEntryIndicatesToolFailure(entry)).toBe(false);
      expect(workEntryDisplayIndicatesToolFailure(entry)).toBe(false);
    },
  );
});

describe("resolveWorkEntryToolPresentation", () => {
  it("shows returned MCP errors as failures even in the live activity row", () => {
    const entry: WorkLogPresentationEntry = {
      id: "clone",
      createdAt: "2026-09-19T00:00:00.000Z",
      tone: "tool",
      label: "T3-code.t3_project_clone",
      toolLifecycleStatus: "inProgress",
      itemType: "dynamic_tool",
      toolData: { output: { isError: true } },
    };
    expect(resolveWorkEntryToolPresentation(entry)?.displayName).toBe(
      "Failed to clone a repository",
    );
    expect(workEntryDisplayIndicatesToolFailure(entry)).toBe(true);
    const childFailure = {
      ...entry,
      label: "T3-code.task_status",
      toolLifecycleStatus: "completed" as const,
      toolData: { output: { taskId: "child", status: "failed", summary: "command not found" } },
    };
    expect(workEntryDisplayIndicatesToolFailure(childFailure)).toBe(false);
  });
  it.each(["mcp__t3-code__preview_click", "T3-code.preview_click"])(
    "recognizes browser tool names across providers: %s",
    (label) => {
      expect(resolveWorkEntryToolPresentation({ label })).toEqual({
        displayName: "Clicking in the preview browser",
        icon: "browser",
      });
    },
  );
});

describe("resolveViewedImageAsset", () => {
  it("uses the snapshotted attachment resource and keeps the source path", () => {
    expect(
      resolveViewedImageAsset("file:///repo/my%20shot.png", {
        threadId: ThreadId.make("thread"),
        workspaceRoot: "/repo",
        attachmentId: "_viewed-thread-11111111-2222-3333-4444-555555555555",
      }),
    ).toEqual({
      resource: {
        _tag: "attachment",
        attachmentId: "_viewed-thread-11111111-2222-3333-4444-555555555555",
        fileName: "my shot.png",
      },
      alt: "my shot.png",
      srcFragment: "",
      sourcePath: "/repo/my shot.png",
    });

    for (const invalidId of ["", "   ", "thread-11111111-2222-3333-4444-555555555555"]) {
      expect(
        resolveViewedImageAsset("/repo/shot.png", {
          threadId: ThreadId.make("thread"),
          workspaceRoot: "/repo",
          attachmentId: invalidId,
        })?.resource,
      ).toEqual({
        _tag: "media-file",
        threadId: ThreadId.make("thread"),
        path: "/repo/shot.png",
      });
    }
  });

  it("extracts valid viewed-image snapshot ids only alongside valid image paths", () => {
    expect(
      extractToolActivityPresentation({
        viewedImagePath: " /workspace/reference.webp ",
        viewedImageAttachmentId: " _viewed-thread-11111111-2222-3333-4444-555555555555 ",
      }),
    ).toEqual({
      viewedImagePath: "/workspace/reference.webp",
      viewedImageAttachmentId: "_viewed-thread-11111111-2222-3333-4444-555555555555",
    });
    expect(
      extractToolActivityPresentation({
        viewedImagePath: "/workspace/reference.webp",
        viewedImageAttachmentId: "thread-1-11111111-2222-3333-4444-555555555555",
      }),
    ).toEqual({ viewedImagePath: "/workspace/reference.webp" });
  });
});

describe("workEntriesViewedImages", () => {
  const read = (
    id: string,
    path: string,
    toolLifecycleStatus: NonNullable<WorkLogPresentationEntry["toolLifecycleStatus"]>,
  ): WorkLogPresentationEntry => ({
    id,
    createdAt: "2026-01-01T00:00:00.000Z",
    label: "Read",
    tone: "tool",
    itemType: "dynamic_tool",
    viewedImagePath: path,
    toolLifecycleStatus,
  });

  it("marks an image pending until a Read of it finishes", () => {
    expect(
      workEntriesViewedImages([
        read("done", "/repo/a.png", "completed"),
        read("running", "/repo/b.png", "inProgress"),
        read("missing", "/repo/c.png", "failed"),
        read("again", "/repo/a.png", "inProgress"),
      ]),
    ).toEqual([
      { path: "/repo/a.png", pending: false },
      { path: "/repo/b.png", pending: true },
    ]);
    expect(
      workEntriesViewedImages([
        read("running", "/repo/b.png", "inProgress"),
        read("done", "/repo/b.png", "completed"),
      ]),
    ).toEqual([{ path: "/repo/b.png", pending: false }]);
  });
  it("dedupes by path in first-seen order and keeps the latest snapshot id", () => {
    const withSnapshot = (
      id: string,
      path: string,
      status: NonNullable<WorkLogPresentationEntry["toolLifecycleStatus"]>,
      attachmentId?: string,
    ): WorkLogPresentationEntry => ({
      ...read(id, path, status),
      ...(attachmentId === undefined ? {} : { viewedImageAttachmentId: attachmentId }),
    });

    expect(
      workEntriesViewedImages([
        withSnapshot("pending", "/repo/a.png", "inProgress"),
        withSnapshot("unsnapshotted", "/repo/c.png", "completed"),
        withSnapshot("other", "/repo/b.png", "completed", "_viewed-thread-b"),
        withSnapshot("done1", "/repo/a.png", "completed", "_viewed-thread-a1"),
        withSnapshot("upgraded-c", "/repo/c.png", "completed", "_viewed-thread-c1"),
        withSnapshot("late-no-id-c", "/repo/c.png", "completed"),
        withSnapshot("done2", "/repo/a.png", "completed", "_viewed-thread-a2"),
      ]),
    ).toEqual([
      { path: "/repo/a.png", pending: false, attachmentId: "_viewed-thread-a2" },
      { path: "/repo/c.png", pending: false, attachmentId: "_viewed-thread-c1" },
      { path: "/repo/b.png", pending: false, attachmentId: "_viewed-thread-b" },
    ]);
  });
});

describe("summarizeToolGroup read counts", () => {
  const read = (id: string, filePath: string, offset?: number): WorkLogPresentationEntry => ({
    id,
    createdAt: "2026-11-27T00:00:00.000Z",
    label: "Read",
    tone: "tool",
    itemType: "dynamic_tool",
    toolTitle: "Read",
    toolLifecycleStatus: "completed",
    structuredPayload: {
      id: TurnItemId.make(id),
      threadId: ThreadId.make("thread"),
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: null,
      startedAt: null,
      completedAt: null,
      updatedAt: DateTime.makeUnsafe("2026-11-27T00:00:00.000Z"),
      type: "dynamic_tool",
      toolName: "Read",
      input: offset === undefined ? { file_path: filePath } : { file_path: filePath, offset },
    },
  });

  it("counts a file read in several chunks once, as edits do", () => {
    expect(
      summarizeToolGroup([
        read("a1", "/repo/src/a.ts"),
        read("a2", "/repo/src/a.ts", 200),
        read("b", "/repo/src/b.ts"),
      ]).summary,
    ).toBe("Read 2 files");
  });
});
