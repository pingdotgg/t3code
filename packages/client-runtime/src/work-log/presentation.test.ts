import { describe, expect, it } from "vite-plus/test";

import { ThreadId, TurnItemId, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { compactT3McpToolOutput } from "@t3tools/shared/toolOutput";

import {
  liveThoughtLine,
  resolveViewedImageAsset,
  resolveWorkEntryToolPresentation,
  summarizeToolGroup,
  toolGroupSummaryKind,
  toolItemForDisplay,
  type WorkLogPresentationEntry,
  workEntryIndicatesToolFailure,
  workEntryDisplayIndicatesToolFailure,
  workEntriesViewedImagePaths,
  workEntriesViewedImages,
  workEntryViewedImagePath,
} from "./presentation.js";

describe("liveThoughtLine", () => {
  it.each(["The area is 3 * 4 * 5 cubic units.", "Matching glob * and the * literal."])(
    "preserves literal markers in %s",
    (thought) => {
      expect(liveThoughtLine(thought)).toBe(thought);
    },
  );

  it("strips emphasis without removing spaced underscores", () => {
    expect(liveThoughtLine("*em* and _a b_ leave _ these _ alone.")).toBe(
      "em and a b leave _ these _ alone.",
    );
  });

  it.each([
    ["Search glob **/*.ts next.", "Search glob **/*.ts next."],
    [
      "Compare **/*.ts, packages/**/src/**/*.ts, and dist/**.",
      "Compare **/*.ts, packages/**/src/**/*.ts, and dist/**.",
    ],
    ["Ignore `**/node_modules/**` and dist.", "Ignore **/node_modules/** and dist."],
    ["Search **/foo/** next.", "Search **/foo/** next."],
    ["**/**", "**/**"],
    ["**/foo/**\n\nDetails.", "**/foo/** Details."],
    ["**\\foo\\**\n\nDetails.", "**\\foo\\** Details."],
    [
      "Ignore **\\node_modules and build\\** in watch.",
      "Ignore **\\node_modules and build\\** in watch.",
    ],
    ["Check **the `**/*.ts` glob** now.", "Check the **/*.ts glob now."],
    ["packages/**, **bold**", "packages/**, bold"],
    ["packages/**", "packages/**"],
    ["Redacted ****1234", "Redacted ****1234"],
    [
      "Compute 2**3 = 8, A**2, x**n, and 2**3 + 2**4 = 24.",
      "Compute 2**3 = 8, A**2, x**n, and 2**3 + 2**4 = 24.",
    ],
    [
      "(a+b)**n = (a+b)**(n-1) * (a+b) and arr[i]**2 + arr[j]**2",
      "(a+b)**n = (a+b)**(n-1) * (a+b) and arr[i]**2 + arr[j]**2",
    ],
    ["Compute (a + b)**2 and (c + d)**(n) = 16.", "Compute (a + b)**2 and (c + d)**(n) = 16."],
    [
      "Check **2**3, a**N, x**n, and (a+b)**(n-1)** now.",
      "Check 2**3, a**N, x**n, and (a+b)**(n-1) now.",
    ],
    ["**Exploring apps/web/**\n\nI need to look at the timeline rows.", "Exploring apps/web/"],
    ["I updated **`apps/web/`** and the tests.", "I updated apps/web/ and the tests."],
    ["The **src/** directory holds it.", "The src/ directory holds it."],
    [
      "Use **bold**, (**a*b**), ***both***, _**both**_, 这是**重点**内容, See **bold**/path, **Read**/**Write**, **1**/**2**, **甲**/**乙**, and 2**3.",
      "Use bold, (a*b), both, both, 这是重点内容, See bold/path, Read/Write, 1/2, 甲/乙, and 2**3.",
    ],
    ["**bold *and italic***", "bold and italic"],
    ["***bold and* italic**", "bold and italic"],
    ["这是**重点**内容，packages/**", "这是重点内容，packages/**"],
    ["**Inspecting the repo", "Inspecting the repo"],
    ["I will **carefully check the", "I will carefully check the"],
    ["I will **", "I will"],
    ["**Line one\nnext", "Line one next"],
    ["**Inspecting the repo\nCheck packages/**", "Inspecting the repo Check packages/**"],
    ["2 ** 3 = 8", "2 ** 3 = 8"],
  ])("strips bold markers without removing literal double asterisks: %j", (thought, expected) => {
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
    });
  });

  it("still decodes a file URL", () => {
    expect(
      resolveViewedImageAsset("file:///repo/my%20shot.png", { threadId: ThreadId.make("thread") })
        ?.resource.path,
    ).toBe("/repo/my shot.png");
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
      workEntriesViewedImagePaths([
        read("first", "/repo/a.png", "inProgress"),
        read("other", "/repo/b.png", "completed"),
        read("again", "/repo/a.png", "completed"),
      ]),
    ).toEqual(["/repo/a.png", "/repo/b.png"]);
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
