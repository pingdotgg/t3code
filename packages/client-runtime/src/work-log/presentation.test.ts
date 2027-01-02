import { describe, expect, it, vi } from "vite-plus/test";

import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  TOOL_STOPPED_AWAITING_APPROVAL,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { compactDynamicToolOutput } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import { mSource, type M } from "gt-i18n";

import {
  commandExecutionFoundNoMatches,
  contextCompactionTokenCounts,
  liveThoughtLine,
  resolveWorkEntryToolPresentation,
  summarizeToolGroup,
  toolItemForDisplay,
  turnItemToolLifecycleStatus,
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

  it("tracks completed headings across streamed fences and corrections to earlier lines", () => {
    const start = "**First**\n" + "Still working.\n".repeat(700);
    const fenced = start + "```md\n**Example**\n";
    expect(liveThoughtLine(fenced)).toBe("First");
    expect(liveThoughtLine(fenced + "```\n**Next**")).toBe("First");
    expect(liveThoughtLine(fenced + "```\n**Next**\n")).toBe("Next");
    expect(liveThoughtLine(start + "Intro\n**Example**\n```\n**Next**\nMore")).toBe("Example");
  });

  it("extends a long unfinished sentence and drops it when an earlier line is rewritten", () => {
    const lines = "still working\n".repeat(700);
    const text = "still working ".repeat(700);
    expect(liveThoughtLine(lines + "on it")).toBe(text + "on it");
    expect(liveThoughtLine(lines + "on it\n- now. Later")).toBe(text + "on it now.");
    expect(liveThoughtLine("Now " + lines + "on it")).toBe("Now " + text + "on it");
  });

  it.each([
    ["an early one with an identifier", "I checked user_id.\n"],
    ["a late one", "still working\n".repeat(200) + "I checked user_id.\n"],
  ])("does not rescan a growing thought after its first sentence: %s", (_name, start) => {
    const thought = start + "Checking [field] references\n".repeat(2000);
    const expected = start.trim().replaceAll("\n", " ");
    using replace = vi.spyOn(String.prototype, "replace");
    for (let end = 200; end < thought.length; end += 200) {
      const line = liveThoughtLine(thought.slice(0, end));
      if (end >= start.length) expect(line).toBe(expected);
    }
    const scanned = replace.mock.contexts.map((text) => String(text).length);
    expect(Math.max(...scanned)).toBeLessThanOrEqual(4096);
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
    [{ output: "sh: missing-command: command not found", outputIndicatesFailure: false }, false],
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

  it.each([
    ["file_search", "ENOENT"],
    ["subagent", "Fixed the bug where process exited with exit code 1"],
  ] as const)("reads %s failure from its status, not from its detail", (itemType, detail) => {
    const completed: WorkLogPresentationEntry = {
      ...base,
      tone: "tool",
      itemType,
      detail,
      toolLifecycleStatus: "completed",
    };
    expect(workEntryDisplayIndicatesToolFailure(completed)).toBe(false);
    expect(
      workEntryDisplayIndicatesToolFailure({ ...completed, toolLifecycleStatus: "failed" }),
    ).toBe(true);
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
  it.each(["merged", "closed"])("does not claim a watch on a pull request already %s", (state) => {
    const input = { url: "https://github.com/pingdotgg/t3code/pull/12" };
    // Clients only receive the compact form of a tool's output.
    const watchCall = (output: Record<string, unknown>) =>
      resolveWorkEntryToolPresentation({
        label: "mcp__t3-code__watch_pull_request",
        toolLifecycleStatus: "completed",
        toolData: { input, output: compactDynamicToolOutput(output) },
      })?.displayName;
    expect(watchCall({ watching: true })).toBe("Watching PR #12");
    expect(watchCall({ watching: false, state })).not.toMatch(/^Watching/);
    const group = summarizeToolGroup([
      {
        id: "watch",
        createdAt: "2026-01-01T00:00:00.000Z",
        label: "mcp__t3-code__watch_pull_request",
        tone: "tool",
        toolLifecycleStatus: "completed",
        toolData: { input, output: compactDynamicToolOutput({ watching: false, state }) },
      },
    ]);
    expect(group.summary).toBe("Did not watch 1 pull request");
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

describe("summarizeToolGroup steps that did not happen", () => {
  type Status = NonNullable<WorkLogPresentationEntry["toolLifecycleStatus"]>;
  const step = (
    itemType: "file_change" | "command_execution",
    toolLifecycleStatus: Status | undefined,
    extra: Partial<WorkLogPresentationEntry> = {},
  ): WorkLogPresentationEntry => ({
    id: "step",
    createdAt: "2026-12-24T00:00:00.000Z",
    label: "Step",
    tone: "tool",
    itemType,
    ...(toolLifecycleStatus && { toolLifecycleStatus }),
    ...extra,
  });
  const edit = (file: string, status?: Status) =>
    step("file_change", status, { changedFiles: [file] });
  const awaitingApproval = { toolNonExecutionKind: TOOL_STOPPED_AWAITING_APPROVAL };
  // Only the kind of the payload is read, so a command item stands in for the edit's own.
  const unapprovedEdit = (file: string) =>
    step("file_change", "stopped", {
      changedFiles: [file],
      structuredPayload: commandItem(awaitingApproval),
    });
  const command = (status: Status, fields: Parameters<typeof commandItem>[0] = {}) =>
    step("command_execution", status, { structuredPayload: commandItem(fields) });

  it.each<[string, ReadonlyArray<WorkLogPresentationEntry>]>([
    ["Tried to change 2 files", [edit("a", "failed"), edit("b", "declined"), edit("a", "failed")]],
    ["Changed 1 file", [edit("a", "failed"), edit("b", "failed"), edit("a", "completed")]],
    ["Changed 3 files", [edit("a", "inProgress"), edit("b", "stopped"), edit("c")]],
    ["Tried to run 1 command", [command("failed", { toolNonExecutionKind: "user-rejected" })]],
    ["Ran 1 command", [command("failed", { exitCode: 1 }), command("declined")]],
    ["Tried to change 1 file", [unapprovedEdit("a")]],
    ["Changed 1 file", [unapprovedEdit("a"), edit("b")]],
    ["Tried to run 1 command", [command("stopped", awaitingApproval)]],
    // Claude also says "user-rejected" for a command that Stop cut off while it ran.
    [
      "Ran 2 commands",
      [command("stopped", { toolNonExecutionKind: "user-rejected" }), command("failed")],
    ],
  ])("says %s", (summary, entries) => {
    expect(summarizeToolGroup(entries).summary).toBe(summary);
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

describe("searches that find nothing", () => {
  const searchEntry = (
    input: string,
    exitCode: number,
    status: "completed" | "failed" | "declined" = "failed",
    extras: { output?: string; outputOmitted?: boolean } = {},
  ): WorkLogPresentationEntry => ({
    id: "w-search",
    createdAt: "2026-12-20T00:00:00.000Z",
    label: "Ran command",
    tone: "tool",
    itemType: "command_execution",
    command: input,
    toolLifecycleStatus: status,
    structuredPayload: commandItem(
      status === "declined"
        ? { input, exitCode, status: "cancelled", toolNonExecutionKind: "declined", ...extras }
        : { input, exitCode, status, ...extras },
    ),
  });

  it.each([
    ['rg -n "this-string-does-not-exist" src', { output: "" }],
    ["grep -rn nope .", { output: "" }],
    ["git -C packages grep nope", { output: "" }],
    ["/usr/bin/rg nope", { output: "" }],
    ["rg 'a|b' src", { output: "" }],
    [`/bin/bash -lc 'rg -n "nope" src'`, { output: "" }],
    ['/bin/zsh -lc "rg -n \\"a|b\\" src"', { output: "" }],
    ["FOO=1 rg nope", { output: "" }],
    // grep -c / count mode prints "0" on no matches and still exits 1.
    ["grep -c nope nomatch.txt", { output: "0" }],
  ] as const)("does not treat exit 1 from %s as a failed command", (input, extras) => {
    expect(workEntryDisplayIndicatesToolFailure(searchEntry(input, 1, "failed", extras))).toBe(
      false,
    );
    expect(workEntryIndicatesToolFailure(searchEntry(input, 1, "completed", extras))).toBe(false);
    expect(
      commandExecutionFoundNoMatches(
        commandItem({ input, exitCode: 1, status: "failed", ...extras }),
      ),
    ).toBe(true);
  });

  it.each([
    ['rg -n "x" src', 2, { output: "" }],
    ["git status", 1, { output: "" }],
    ["rg nope && false", 1, { output: "" }],
    ["rg nope | head", 1, { output: "" }],
    ["rg nope\nfalse", 1, { output: "" }],
    ["cd src && rg nope", 1, { output: "" }],
    [
      "grep -q root /etc/passwd # don't print matches\nfalse # don't ignore failure",
      1,
      { output: "" },
    ],
    [`bash -lc 'rg nope; false'`, 1, { output: "" }],
    [`bash -lc 'rg "$(false)"'`, 1, { output: "" }],
    // Bash fails before rg; must stay a real failure (maintainer-named defect).
    [
      'rg x "${!UNDEFINED_61593}"',
      1,
      { output: "bash: line 1: UNDEFINED_61593: invalid indirect expansion" },
    ],
    // Even with empty captured output, $ expansions are not lone no-match searches.
    ['rg x "${!UNDEFINED_61593}"', 1, { output: "" }],
    // zsh nomatch fails before the search runs.
    ["/bin/zsh -lc 'rg x *.md'", 1, { output: "zsh:1: no matches found: *.md" }],
    ["rg $((1/0)) src", 1, { output: 'bash: line 1: 1/0: division by 0 (error token is "0")' }],
    [`bash -c "grep $REVIEW_ARGS"`, 1, { output: "" }],
    ["rg nope src", 1, { output: "", outputOmitted: true }],
    // Non-empty error-like output must not be muted.
    ["rg nope src", 1, { output: "rg: src: No such file or directory" }],
  ] as const)("still treats %j exiting %i as failed", (input, exitCode, extras) => {
    expect(
      workEntryDisplayIndicatesToolFailure(searchEntry(input, exitCode, "failed", extras)),
    ).toBe(true);
    expect(
      commandExecutionFoundNoMatches(commandItem({ input, exitCode, status: "failed", ...extras })),
    ).toBe(false);
  });

  it("maps a failed no-match search to completed lifecycle", () => {
    const item = commandItem({
      input: "rg -n nope src",
      exitCode: 1,
      status: "failed",
      output: "",
    });
    expect(turnItemToolLifecycleStatus(item)).toBe("completed");
    expect(
      turnItemToolLifecycleStatus(
        commandItem({
          input: 'rg x "${!UNDEFINED_61593}"',
          exitCode: 1,
          status: "failed",
          output: "bash: line 1: UNDEFINED_61593: invalid indirect expansion",
        }),
      ),
    ).toBe("failed");
  });

  it("keeps a declined search declined", () => {
    expect(workEntryIndicatesToolFailure(searchEntry("rg nope", 1, "declined"))).toBe(true);
  });
});
