import { describe, expect, it } from "vite-plus/test";

import { ThreadId, TurnItemId, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { mSource, type M } from "gt-i18n";

import {
  contextCompactionTokenCounts,
  liveThoughtLine,
  pluginContextInspection,
  resolveWorkEntryToolPresentation,
  summarizeToolGroup,
  toolItemForDisplay,
  type WorkLogPresentationEntry,
  workEntryIndicatesToolFailure,
  workEntryDisplayIndicatesToolFailure,
  workEntriesViewedImages,
} from "./presentation.js";

describe("contextCompactionTokenCounts", () => {
  it("formats both counts in the given locale", () => {
    expect(
      contextCompactionTokenCounts(
        { status: "completed", beforeTokenCount: 45_600, afterTokenCount: 12_500 },
        "de",
      ),
    ).toEqual({ before: "45,6K", after: "12,5K" });
  });
});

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
    ["**First**\n\nBody.\n\n**Second**\n\nMore.\n\n**Third**\n", "Third"],
    ["**First**\r\n\r\nBody.\r\n\r\n**Second**\r\n", "Second"],
    ["**First**\n\n**Note:**", "First"],
    ["**First**\n\n```md\n**Not a heading**\n```\n", "First"],
    ["**First**\n\n````\n```\n**Still code**\n````\n\n**Second**\n", "Second"],
    ["**First**\n\n```inline```\n\n**Second**\n", "Second"],
  ])("follows the latest completed heading outside fenced code in %j", (thought, expected) => {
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

describe("summarizeToolGroup follow-on clauses", () => {
  const entry = (id: string, itemType: "command_execution" | "file_search", title: string) =>
    ({
      id,
      createdAt: "2026-11-27T00:00:00.000Z",
      label: title,
      tone: "tool",
      itemType,
      toolTitle: title,
      toolLifecycleStatus: "completed",
    }) satisfies WorkLogPresentationEntry;
  const german: Record<string, string> = {
    "Ran 1 command": "1 Befehl ausgeführt",
    "Searched code 1 time": "Code 1-mal durchsucht",
  };
  const resolve: M = (message, options) => {
    const english = mSource(message, options);
    return (german[String(english)] ?? english) as typeof english;
  };
  const entries = [
    entry("cmd", "command_execution", "ls"),
    entry("find", "file_search", "Searched files"),
  ];

  it("keeps German nouns capitalized after the first clause", () => {
    expect(summarizeToolGroup(entries, resolve, "de-DE").summary).toBe(
      "1 Befehl ausgeführt and Code 1-mal durchsucht",
    );
    expect(summarizeToolGroup(entries, resolve).summary).toBe(
      "1 Befehl ausgeführt and code 1-mal durchsucht",
    );
  });
});
describe("pluginContextInspection", () => {
  const record = (
    fields: Partial<Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>>,
  ): OrchestrationV2TurnItem => ({
    id: TurnItemId.make("plugin-context"),
    threadId: ThreadId.make("thread"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    type: "dynamic_tool",
    status: "completed",
    title: "Added context from Notes",
    toolName: "plugin_context",
    toolSource: { key: "plugin:acme.notes", name: "Notes", kind: "integration" },
    input: { plugin: { id: "acme.notes", name: "Notes" } },
    startedAt: null,
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-10-01T00:00:00.000Z"),
    ...fields,
  });

  it("shows the context the provider received, attributed to its plugin", () => {
    expect(
      pluginContextInspection(
        record({
          output: {
            context: [
              { title: "Conventions", text: "Use tabs." },
              { title: "Codename", text: "PERIWINKLE-42" },
            ],
          },
        }),
      ),
    ).toEqual({
      source: "Notes (acme.notes)",
      blocks: [
        { label: "Conventions", text: "Use tabs." },
        { label: "Codename", text: "PERIWINKLE-42" },
      ],
    });
    expect(pluginContextInspection(record({ output: { context: [] } }))?.blocks).toEqual([
      { label: "Context", text: "None." },
    ]);
  });

  it("shows why context was not added for failed and interrupted records", () => {
    for (const status of ["failed", "interrupted"] as const) {
      expect(
        pluginContextInspection(
          record({
            status,
            title: "Context from Notes not added",
            output: { reason: "Notes did not answer within 5 seconds." },
          }),
        ),
      ).toEqual({
        source: "Notes (acme.notes)",
        blocks: [{ label: "Not added", text: "Notes did not answer within 5 seconds." }],
      });
    }
    expect(
      pluginContextInspection(record({ status: "cancelled", output: undefined }))?.blocks,
    ).toEqual([{ label: "Not added", text: "No reason was recorded." }]);
  });

  it("covers the overflow record, a pending call, and context the client did not receive", () => {
    expect(
      pluginContextInspection(
        record({
          status: "failed",
          toolSource: { key: "plugins", name: "Plugins", kind: "integration" },
          input: { notCalled: 3 },
          output: { reason: "At most 4 plugins add context to one run; 3 more were not called." },
        }),
      ),
    ).toEqual({
      source: "Plugins",
      blocks: [
        {
          label: "Not added",
          text: "At most 4 plugins add context to one run; 3 more were not called.",
        },
      ],
    });
    expect(pluginContextInspection(record({ status: "running" }))?.blocks).toEqual([]);
    expect(pluginContextInspection(record({ output: undefined }))?.blocks).toEqual([
      { label: "Context", text: "The saved context is not available here." },
    ]);
  });

  it("leaves every other tool to its own presentation", () => {
    expect(pluginContextInspection(record({ toolName: "search" }))).toBeNull();
    expect(
      pluginContextInspection(
        record({ toolSource: { key: "github", name: "GitHub", kind: "integration" } }),
      ),
    ).toBeNull();
    expect(
      pluginContextInspection(
        record({
          nativeItemRef: { driver: "claudeAgent", nativeId: "tool-1", strength: "strong" },
        } as never),
      ),
    ).toBeNull();
  });
});
