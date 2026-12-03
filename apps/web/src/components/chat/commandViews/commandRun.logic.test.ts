import { describe, expect, it } from "vite-plus/test";

import { commandCallDetail, commandRunHeaderModel, type CommandRunCall } from "./commandRun.logic";

describe("commandCallDetail for mcp-gateway", () => {
  it("names a known tool by its verb and its issue key as the subject", () => {
    expect(
      commandCallDetail(
        "mcp-gateway call jira_get_issue -a issueKey=PAY-12 -a fields=summary,status",
      ),
    ).toEqual({
      verb: "getIssue",
      tool: undefined,
      subject: "PAY-12",
      quoted: false,
      tokens: [{ kind: "arg", key: "fields", value: "summary,status" }],
    });
  });

  it("quotes a search query and keeps the whole of a long one", () => {
    const query = "checkout retries ".repeat(8).trim();
    const detail = commandCallDetail(
      `mcp-gateway call slack_search -a query="${query}" -a count=20`,
    );
    expect(detail).toMatchObject({ verb: "searchMessages", subject: query, quoted: true });
    expect(detail?.tokens).toEqual([{ kind: "arg", key: "count", value: "20" }]);
  });

  it("uses a tool's own subject argument before the generic ones", () => {
    expect(
      commandCallDetail(
        "mcp-gateway call get-pipeline-jobs -a project_id=pay/checkout -a pipeline_id=88412 --jq '.items[]'",
      ),
    ).toEqual({
      verb: "listPipelineJobs",
      tool: undefined,
      subject: "88412",
      quoted: false,
      tokens: [
        { kind: "arg", key: "project_id", value: "pay/checkout" },
        { kind: "shaping", flag: "--jq" },
      ],
    });
  });

  it("names an unknown tool and keeps every argument as a token", () => {
    expect(
      commandCallDetail("mcp-gateway call datadog-query -a q=errors -a result_query=items"),
    ).toEqual({
      verb: undefined,
      tool: "datadog-query",
      subject: undefined,
      quoted: false,
      tokens: [
        { kind: "arg", key: "q", value: "errors" },
        { kind: "shaping", flag: "result_query" },
      ],
    });
  });

  it("does not mark an explicit JSON format as reshaping", () => {
    expect(
      commandCallDetail("mcp-gateway call jira_get_issue -a issueKey=PAY-1 --format json")?.tokens,
    ).toEqual([]);
    expect(
      commandCallDetail("mcp-gateway call jira_get_issue -a issueKey=PAY-1 --format=jsonl")?.tokens,
    ).toEqual([{ kind: "shaping", flag: "--format" }]);
  });

  it("returns null for a gateway command that is not a call", () => {
    expect(commandCallDetail("mcp-gateway list")).toBeNull();
  });
});

describe("commandCallDetail for recall", () => {
  it("reads the query and turns scope flags into words", () => {
    expect(
      commandCallDetail('recall turns "gateway card" --all --since 4w --limit 5 --repo rucode'),
    ).toEqual({
      verb: "searchConversations",
      tool: undefined,
      subject: "gateway card",
      quoted: true,
      tokens: [
        { kind: "allRepos" },
        { kind: "since", value: "4w" },
        { kind: "repo", value: "rucode" },
      ],
    });
  });

  it("finds sessions with an unquoted multi-word query", () => {
    expect(commandCallDetail("recall find mcp gateway --brief")).toMatchObject({
      verb: "findSessions",
      subject: "mcp gateway",
      tokens: [],
    });
  });

  it("leaves other CLIs to their own titles", () => {
    expect(commandCallDetail("recall show 0a825e9c")).toBeNull();
    expect(commandCallDetail("glab mr view 12")).toBeNull();
  });
});

describe("commandRunHeaderModel", () => {
  const call = (
    service: string | undefined,
    overrides: Partial<CommandRunCall> = {},
  ): CommandRunCall => ({
    summary: { view: "mcp-gateway.call", chips: [], ...(service ? { service } : {}) },
    running: false,
    failed: false,
    startedAtMs: 1_000,
    completedAtMs: 2_000,
    ...overrides,
  });

  it("lists each service once, in the order the run reached it", () => {
    const model = commandRunHeaderModel([
      call("Jira"),
      call("Slack"),
      call("Jira"),
      call(undefined),
    ]);
    expect(model.marks).toEqual(["Jira", "Slack", "mcp-gateway"]);
    expect(model.callCount).toBe(4);
  });

  it("measures wall time from the first start to the last end once nothing runs", () => {
    const settled = commandRunHeaderModel([
      call("Jira", { startedAtMs: 1_000, completedAtMs: 1_900 }),
      call("Slack", { startedAtMs: 3_000, completedAtMs: 7_100 }),
    ]);
    expect(settled.durationSeconds).toBe(6.1);
    const running = commandRunHeaderModel([
      call("Jira"),
      call("Slack", { running: true, completedAtMs: null }),
    ]);
    expect(running.durationSeconds).toBeNull();
    expect([...running.runningMarks]).toEqual(["Slack"]);
  });

  it("counts failed calls", () => {
    expect(commandRunHeaderModel([call("Jira", { failed: true }), call("Jira")]).failedCount).toBe(
      1,
    );
  });
});
