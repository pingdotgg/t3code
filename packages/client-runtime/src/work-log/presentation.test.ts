import { describe, expect, it } from "vite-plus/test";

import { ThreadId, TurnItemId, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { compactT3McpToolOutput } from "@t3tools/shared/toolOutput";

import {
  resolveViewedImageAsset,
  resolveWorkEntryToolPresentation,
  summarizeToolGroup,
  toolGroupSummaryKind,
  toolItemForDisplay,
  type WorkLogPresentationEntry,
  workEntryIndicatesToolFailure,
  workEntryDisplayIndicatesToolFailure,
  workEntriesViewedImages,
  workEntryViewedImagePath,
} from "./presentation.js";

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
    [{ output: `${"x".repeat(32_768)} command not found` }, false],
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

  it.each([
    "logs/app.log:12: Error: ENOENT: no such file or directory",
    "fixtures/ci.txt:3: Process exited with exit code 2",
  ])("trusts a zero exit code over failure text in the output and command: %s", (output) => {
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
  });

  it("ignores failure phrases in reasoning text", () => {
    const entry: WorkLogPresentationEntry = {
      ...base,
      label: "Thinking",
      tone: "thinking",
      itemType: "reasoning",
      toolLifecycleStatus: "completed",
      detail: "That exit code 2 is just from listing the deleted directory, which is expected.",
    };
    expect(workEntryIndicatesToolFailure(entry)).toBe(false);
    expect(workEntryDisplayIndicatesToolFailure(entry)).toBe(false);
  });

  it("does not treat error text in a command as rendered failure", () => {
    const entry = {
      ...base,
      label: "Ran command",
      tone: "tool",
      toolLifecycleStatus: "completed",
      command: 'rg "file not found"',
      detail: "Found 3 matches",
    } satisfies WorkLogPresentationEntry;

    expect(workEntryDisplayIndicatesToolFailure(entry)).toBe(false);

    expect(workEntryIndicatesToolFailure(entry)).toBe(true);
    expect(workEntryDisplayIndicatesToolFailure({ ...entry, detail: "File not found" })).toBe(true);
  });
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
  it.each([
    "mcp__t3-code__preview_click",
    "mcp__t3_code__preview_click",
    "mcp__t3code__preview_click",
    "T3-code.preview_click",
    "t3-code · preview_click completed",
    "t3_code/preview_click",
    "preview_click",
  ])("recognizes browser tool names across providers: %s", (label) => {
    expect(resolveWorkEntryToolPresentation({ label })).toEqual({
      displayName: "Clicking in the preview browser",
      icon: "browser",
    });
  });

  it("uses structured MCP identity when the provider supplies a custom title", () => {
    expect(
      resolveWorkEntryToolPresentation({
        label: "Tool call complete",
        toolTitle: "Inspect the current page",
        toolData: { server: "t3-code", tool: "preview_snapshot", result: { title: "Example" } },
      }),
    ).toEqual({ displayName: "Taking a snapshot of the preview page", icon: "browser" });
  });

  it("names the reported outcome when it contradicts the row's verb", () => {
    const row = (tool: string, output: unknown) =>
      resolveWorkEntryToolPresentation({
        label: `T3-code.${tool}`,
        toolLifecycleStatus: "completed",
        toolData: { output: compactT3McpToolOutput(`t3-code.${tool}`, output) },
      })?.displayName;
    expect(row("pull_request_create", { number: 470, created: false })).toBe(
      "Found 1 open pull request",
    );
    expect(row("pull_request_create", { number: 470, created: true })).toBe(
      "Opened a pull request",
    );
    expect(row("ci_rerun", { number: 883, checks: [] })).toBe("Found no failed checks to re-run");
    expect(row("ci_rerun", { number: 883, checks: [{ name: "ci", rerun: true }] })).toBe(
      "Re-ran CI",
    );
    expect(row("pull_request_merge", { number: 1, state: "open" })).toBe(
      "Queued 1 pull request to merge",
    );
  });

  it("distinguishes pull request searches from unqueried lists in rows and groups", () => {
    const list: WorkLogPresentationEntry = {
      id: "pull-request-list",
      createdAt: "2026-01-01T00:00:00.000Z",
      label: "T3-code.pull_request_list",
      tone: "tool",
      itemType: "dynamic_tool",
      toolLifecycleStatus: "completed",
      toolData: { input: { state: "open" } },
    };
    const search = {
      ...list,
      id: "pull-request-search",
      toolData: { input: { query: "is:pr is:open gitlab" }, output: { pullRequests: [] } },
    };
    expect(resolveWorkEntryToolPresentation(list)?.displayName).toBe("Listed pull requests");
    expect(resolveWorkEntryToolPresentation(search)?.displayName).toBe("Searched pull requests");
    expect(
      resolveWorkEntryToolPresentation({
        ...search,
        toolData: { input: { args: search.toolData.input } },
      })?.displayName,
    ).toBe("Searched pull requests");
    expect(
      resolveWorkEntryToolPresentation({
        ...search,
        toolLifecycleStatus: "failed",
      })?.displayName,
    ).toBe("Failed to search pull requests");
    expect(summarizeToolGroup([search, { ...search, id: "second-query" }]).summary).toBe(
      "Searched pull requests 2 times",
    );
  });

  it("uses the summary's state only when the provider omitted a lifecycle status", () => {
    const entry = { label: "T3-code.preview_click" };
    expect(resolveWorkEntryToolPresentation(entry, "inProgress")?.displayName).toBe(
      "Clicking in the preview browser",
    );
    expect(resolveWorkEntryToolPresentation(entry, "completed")?.displayName).toBe(
      "Clicked in the preview browser",
    );
    expect(
      resolveWorkEntryToolPresentation({ ...entry, toolLifecycleStatus: "completed" }, "inProgress")
        ?.displayName,
    ).toBe("Clicked in the preview browser");
    expect(
      resolveWorkEntryToolPresentation({ ...entry, toolLifecycleStatus: "failed" }, "completed")
        ?.displayName,
    ).toBe("Failed to click in the preview browser");
  });

  it.each([
    ["https://github.com/acme/web/pull/7", "PR #7"],
    ["https://gitlab.com/acme/web/-/merge_requests/7", "MR #7"],
  ])("names a linked change request with its host's term (%s)", (url, target) => {
    expect(
      resolveWorkEntryToolPresentation({
        label: "T3-code.link_pull_request",
        toolLifecycleStatus: "completed",
        toolData: { arguments: { url } },
      })?.displayName,
    ).toMatch(new RegExp(` ${target}$`));
  });

  it("does not brand unknown tools or another server's matching tool name", () => {
    for (const label of [
      "mcp__github__preview_click",
      "t3-code.unknown_tool",
      "t3-code.toString",
      "Search files",
    ]) {
      expect(resolveWorkEntryToolPresentation({ label })).toBeNull();
    }
    expect(
      resolveWorkEntryToolPresentation({
        label: "preview_click",
        toolData: { server: "another-server", tool: "preview_click" },
      }),
    ).toBeNull();
  });
});

describe("resolveViewedImageAsset", () => {
  it("requests the file the agent read when its name holds %, # or ?", () => {
    const path = "/Users/me/.grok/sessions/%2FUsers%2Fme%2Fproject/shot #1?/1.jpg";
    expect(
      resolveViewedImageAsset(path, { threadId: ThreadId.make("thread"), workspaceRoot: "/repo" }),
    ).toEqual({
      resource: { _tag: "media-file", threadId: ThreadId.make("thread"), path },
      alt: "1.jpg",
      srcFragment: "",
      sourcePath: path,
    });
  });

  it("still decodes a file URL", () => {
    expect(
      resolveViewedImageAsset("file:///repo/my%20shot.png", { threadId: ThreadId.make("thread") })
        ?.resource,
    ).toEqual({
      _tag: "media-file",
      threadId: ThreadId.make("thread"),
      path: "/repo/my shot.png",
    });
  });

  it("uses the snapshotted attachment resource with normalized sourcePath and bounded fileName", () => {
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

    const longName = `${"a".repeat(260)}.svg`;
    expect(
      resolveViewedImageAsset(`/tmp/${longName}`, {
        threadId: ThreadId.make("thread"),
        workspaceRoot: "/repo",
        attachmentId: "_viewed-thread-11111111-2222-3333-4444-555555555555",
      })?.resource,
    ).toEqual({
      _tag: "attachment",
      attachmentId: "_viewed-thread-11111111-2222-3333-4444-555555555555",
      fileName: `${"a".repeat(251)}.svg`,
    });

    // Truncating a long filename with surrogate pairs must never emit a lone surrogate.
    const emojiName = `${"a".repeat(250)}😀extra.png`;
    const emojiResource = resolveViewedImageAsset(`/tmp/${emojiName}`, {
      threadId: ThreadId.make("thread"),
      workspaceRoot: "/repo",
      attachmentId: "_viewed-thread-11111111-2222-3333-4444-555555555555",
    })?.resource;
    expect(emojiResource?._tag).toBe("attachment");
    if (emojiResource?._tag === "attachment") {
      expect(emojiResource.fileName).toBe(`${"a".repeat(250)}.png`);
      expect(() => encodeURIComponent(emojiResource.fileName!)).not.toThrow();
    }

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
});

describe("workEntryViewedImagePath", () => {
  it("withholds a Read's image preview until the Read has finished", () => {
    const read: WorkLogPresentationEntry = {
      id: "read",
      createdAt: "2026-01-01T00:00:00.000Z",
      label: "Read",
      tone: "tool",
      itemType: "dynamic_tool",
      viewedImagePath: "/repo/out/later3.png",
    };

    expect(workEntryViewedImagePath({ ...read, toolLifecycleStatus: "inProgress" })).toBeNull();
    expect(workEntryViewedImagePath({ ...read, toolLifecycleStatus: "completed" })).toBe(
      "/repo/out/later3.png",
    );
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

  it("orders the finished images like the strip shows them", () => {
    expect(
      workEntriesViewedImages([
        read("first", "/repo/a.png", "inProgress"),
        read("other", "/repo/b.png", "completed"),
        read("again", "/repo/a.png", "completed"),
      ]),
    ).toEqual([
      { path: "/repo/a.png", pending: false },
      { path: "/repo/b.png", pending: false },
    ]);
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

it("distinguishes saved file globs from content searches in a tool group", () => {
  const search = (pattern: string, title: string): WorkLogPresentationEntry => ({
    id: pattern,
    createdAt: "2026-09-08T00:00:00.000Z",
    label: title,
    tone: "tool",
    itemType: "file_search",
    structuredPayload: { ...commandItem(), type: "file_search", pattern, title },
  });
  const glob = search("**/*.ts", "Searched files **/*.ts in src");
  const grep = search("files TODO", "Searched files TODO");

  expect(toolGroupSummaryKind([glob])).toBe("file-search");
  expect(toolGroupSummaryKind([grep])).toBe("code-search");
  expect(summarizeToolGroup([glob, grep]).summary).toBe("Searched files and searched code 1 time");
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

  it("counts filenames that differ only by trailing whitespace as separate files", () => {
    expect(
      summarizeToolGroup([
        read("a", "report.txt"),
        read("b", "report.txt "),
        read("c", "report.txt "),
      ]).summary,
    ).toBe("Read 2 files");
  });
});

describe("summarizeToolGroup approvals", () => {
  const command: WorkLogPresentationEntry = {
    id: "command",
    createdAt: "2026-11-27T00:00:00.000Z",
    label: "pwd",
    tone: "tool",
    itemType: "command_execution",
    command: "pwd",
    toolLifecycleStatus: "completed",
  };
  const approval: WorkLogPresentationEntry = {
    id: "approval",
    createdAt: "2026-11-27T00:00:00.000Z",
    label: "Approval requested",
    tone: "tool",
    itemType: "approval_request",
    requestKind: "command",
    toolLifecycleStatus: "completed",
  };

  it("does not count the approval for a step as a tool of its own", () => {
    expect(summarizeToolGroup([command, approval]).summary).toBe("Ran 1 command");
    expect(toolGroupSummaryKind([command, approval])).toBe("command");
  });

  it("still summarizes a group that only holds an approval", () => {
    expect(summarizeToolGroup([approval]).summary).toBe("Used 1 tool");
  });
});
