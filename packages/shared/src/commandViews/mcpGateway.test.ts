// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import { describe, expect, it } from "vite-plus/test";

import {
  analyzeCommandLine,
  gatewayCallArguments,
  gatewaySubjectArgument,
  parseCommandView,
  summarizeCommandExecution,
} from "./registry.ts";

const fixtureText = (name: string) =>
  NodeFS.readFileSync(new URL(`./fixtures/mcp-gateway-${name}.json`, import.meta.url), "utf8");

const jiraOutput = fixtureText("jira-get-issue");
const jiraFixture = JSON.parse(jiraOutput);
const slackOutput = fixtureText("slack-search");
const slackFixture = JSON.parse(slackOutput);
const slackEmptyOutput = fixtureText("slack-search-empty");
const slackEmptyFixture = JSON.parse(slackEmptyOutput);
const genericOutput = fixtureText("generic");
const genericFixture = JSON.parse(genericOutput);
const JIRA_COMMAND = "mcp-gateway call jira_get_issue -a issueKey=EXAMPLE-102";
const SLACK_COMMAND = 'mcp-gateway call slack_search -a query="example topic"';
const SLACK_EMPTY_COMMAND = 'mcp-gateway call slack_search -a query="example empty search"';
const GENERIC_COMMAND =
  "mcp-gateway call get-pipeline-jobs -a project_id=example/project -a pipeline_id=101";
const GENERIC_TITLE = {
  view: "mcp-gateway.call",
  subject: "get-pipeline-jobs",
  service: "GitLab",
  chips: [],
};

const settled = (command: string, output: string | undefined, exitCode = 0) =>
  summarizeCommandExecution({ command, output, exitCode, running: false });

describe("mcp-gateway Jira issue", () => {
  const issue = jiraFixture.issue;

  it("decodes the captured issue and summarizes its status, type and priority", () => {
    expect(parseCommandView(JIRA_COMMAND, jiraOutput)).toEqual({
      view: "mcp-gateway.call",
      kind: "jiraIssue",
      key: issue.key,
      summary: issue.summary,
      status: issue.status.name,
      issueType: issue.issueType.name,
      priority: issue.priority.name,
      assignee: issue.assignee.displayName,
      updated: issue.updated,
      url: issue.self,
    });
    expect(settled(JIRA_COMMAND, jiraOutput)).toEqual({
      view: "mcp-gateway.call",
      subject: issue.key,
      service: "Jira",
      chips: [
        { fact: "status", value: issue.status.name, tone: "info" },
        { fact: "issueType", value: issue.issueType.name },
        { fact: "priority", value: issue.priority.name },
      ],
    });
  });

  it("reads a minimal issue with a null assignee and no optional chips", () => {
    const output = JSON.stringify({
      success: true,
      issue: { key: issue.key, summary: issue.summary, status: issue.status, assignee: null },
    });
    const command = "mcp-gateway call jira_get_issue";
    expect(parseCommandView(command, output)).toStrictEqual({
      view: "mcp-gateway.call",
      kind: "jiraIssue",
      key: issue.key,
      summary: issue.summary,
      status: issue.status.name,
      issueType: undefined,
      priority: undefined,
      assignee: undefined,
      updated: undefined,
      url: undefined,
    });
    expect(settled(command, output)).toEqual({
      view: "mcp-gateway.call",
      subject: "jira_get_issue",
      service: "Jira",
      chips: [{ fact: "status", value: issue.status.name, tone: "info" }],
    });
  });

  it.each([
    ["missing output", undefined],
    ["empty output", ""],
    ["incomplete JSON", '{"issue":'],
    ["missing issue", '{"success":true}'],
    ["missing key", JSON.stringify({ ...jiraFixture, issue: { ...issue, key: undefined } })],
    ["missing status", JSON.stringify({ ...jiraFixture, issue: { ...issue, status: undefined } })],
    ["numeric key", JSON.stringify({ ...jiraFixture, issue: { ...issue, key: 42 } })],
    [
      "invalid status",
      JSON.stringify({ ...jiraFixture, issue: { ...issue, status: { name: 0 } } }),
    ],
    ["an unsuccessful envelope", JSON.stringify({ ...jiraFixture, success: false })],
  ])("does not turn %s into an issue", (_name, output) => {
    if (output !== undefined) expect(parseCommandView(JIRA_COMMAND, output)).toBeUndefined();
    expect(settled(JIRA_COMMAND, output)).toEqual({
      view: "mcp-gateway.call",
      subject: issue.key,
      service: "Jira",
      chips: [],
    });
  });
});

describe("mcp-gateway Slack search", () => {
  it("decodes captured message fields and summarizes the message and channel result counts", () => {
    const [first, second, third, fourth, fifth] = slackFixture.results.messages;
    expect(parseCommandView(SLACK_COMMAND, slackOutput)).toEqual({
      view: "mcp-gateway.call",
      kind: "slackSearch",
      messages: [first, second, third, fourth, fifth].map((message) => ({
        channel: message.channel_name,
        user: message.author_name,
        ts: message.message_ts,
        text: message.content,
        replyCount: message.reply_count,
      })),
      channelCount: slackFixture.results.channels.length,
    });
    expect(settled(SLACK_COMMAND, slackOutput)).toEqual({
      view: "mcp-gateway.call",
      subject: "example topic",
      service: "Slack",
      chips: [
        { fact: "messages", count: slackFixture.results.messages.length },
        { fact: "channels", count: slackFixture.results.channels.length },
      ],
    });
  });

  it("keeps zero messages and channels from the captured empty search", () => {
    expect(parseCommandView(SLACK_EMPTY_COMMAND, slackEmptyOutput)).toEqual({
      view: "mcp-gateway.call",
      kind: "slackSearch",
      messages: slackEmptyFixture.results.messages,
      channelCount: slackEmptyFixture.results.channels.length,
    });
    expect(settled(SLACK_EMPTY_COMMAND, slackEmptyOutput)).toEqual({
      view: "mcp-gateway.call",
      subject: "example empty search",
      service: "Slack",
      chips: [
        { fact: "messages", count: 0 },
        { fact: "channels", count: 0 },
      ],
    });
  });

  it("falls back to IDs and counts channel results without counting the message's channel", () => {
    const [message] = slackFixture.results.messages;
    const output = JSON.stringify({
      ok: true,
      results: {
        messages: [{ ...message, channel_name: null, author_name: undefined, reply_count: 0 }],
        channels: [{ channel_id: "CEXAMPLE2" }, { channel_id: "CEXAMPLE3" }],
      },
    });
    expect(parseCommandView(SLACK_COMMAND, output)).toEqual({
      view: "mcp-gateway.call",
      kind: "slackSearch",
      messages: [
        {
          channel: message.channel_id,
          user: message.author_user_id,
          ts: message.message_ts,
          text: message.content,
          replyCount: 0,
        },
      ],
      channelCount: 2,
    });
    expect(settled(SLACK_COMMAND, output)?.chips).toEqual([
      { fact: "messages", count: 1 },
      { fact: "channels", count: 2 },
    ]);
  });
});

describe("mcp-gateway output shaping", () => {
  it.each([
    "--jq .items",
    "--fields items",
    "--all",
    "--items",
    "--each",
    "--shape compact",
    "--format jsonl",
    "-a result_query=items",
    "-a=result_query=items",
    "-a result_query=",
  ])("shows only the title with %s", (flags) => {
    const command = `${GENERIC_COMMAND} ${flags}`;
    expect(settled(command, genericOutput)).toEqual(GENERIC_TITLE);
    expect(parseCommandView(command, genericOutput)).toBeUndefined();
  });

  it("keeps results for an explicit JSON format and a query argument containing result_query", () => {
    const command = `${GENERIC_COMMAND} --format=json -a query=result_query=items`;
    expect(settled(command, genericOutput)).toEqual({
      ...GENERIC_TITLE,
      subject: "result_query=items",
      chips: [{ fact: "results", count: genericFixture.items.length }],
    });
    expect(parseCommandView(command, genericOutput)).toMatchObject({
      kind: "generic",
      scalars: [{ key: "has_more", value: genericFixture.has_more }],
    });
  });
});

describe("mcp-gateway generic tools", () => {
  it("uses the captured scalars and shows the first eight columns of each captured job", () => {
    const columns = [
      "allow_failure",
      "created_at",
      "duration",
      "finished_at",
      "id",
      "name",
      "queued_duration",
      "ref",
    ];
    expect(parseCommandView(GENERIC_COMMAND, genericOutput)).toEqual({
      view: "mcp-gateway.call",
      kind: "generic",
      scalars: [{ key: "has_more", value: genericFixture.has_more }],
      table: {
        key: "items",
        columns,
        rows: genericFixture.items.map(
          ({
            allow_failure,
            created_at,
            duration,
            finished_at,
            id,
            name,
            queued_duration,
            ref,
          }: Record<string, unknown>) => ({
            allow_failure,
            created_at,
            duration,
            finished_at,
            id,
            name,
            queued_duration,
            ref,
          }),
        ),
        total: genericFixture.items.length,
      },
    });
    expect(settled(GENERIC_COMMAND, genericOutput)).toEqual({
      ...GENERIC_TITLE,
      chips: [{ fact: "results", count: genericFixture.items.length }],
    });
  });

  it("skips non-object arrays and uses the first object array, retaining scalars in order", () => {
    const output = JSON.stringify({
      empty: [],
      numbers: [1, 2],
      mixed: [{ id: 999 }, null],
      nested: { hidden: true },
      flag: false,
      zero: 0,
      number: -1.25,
      blank: "",
      missing: null,
      entries: [{ name: "Example" }, { id: 0 }],
      later: [{ name: "Ignored" }],
    });
    expect(parseCommandView(GENERIC_COMMAND, output)).toEqual({
      view: "mcp-gateway.call",
      kind: "generic",
      scalars: [
        { key: "flag", value: false },
        { key: "zero", value: 0 },
        { key: "number", value: -1.25 },
        { key: "blank", value: "" },
        { key: "missing", value: null },
      ],
      table: {
        key: "entries",
        columns: ["name", "id"],
        rows: [{ name: "Example" }, { id: 0 }],
        total: 2,
      },
    });
  });

  it.each([
    [1, 1, ["id"], ["id"]],
    [50, 8, ["id", "a", "b", "c", "d", "e", "f", "g"], ["id", "a", "b", "c", "d", "e", "f", "g"]],
    [
      51,
      9,
      ["id", "a", "b", "c", "d", "e", "f", "g", "h"],
      ["id", "a", "b", "c", "d", "e", "f", "g"],
    ],
  ])(
    "caps %i rows and %i columns without reducing the result count",
    (total, _width, keys, columns) => {
      const output = JSON.stringify({
        entries: Array.from({ length: total }, (_, id) =>
          Object.fromEntries(keys.map((key) => [key, key === "id" ? id : key])),
        ),
      });
      const view = parseCommandView(GENERIC_COMMAND, output);
      expect(view).toMatchObject({ table: { key: "entries", columns, total } });
      if (view?.view !== "mcp-gateway.call" || view.kind !== "generic")
        throw new Error("Expected generic view");
      expect(view.table?.rows).toHaveLength(total === 1 ? 1 : 50);
      expect(view.table?.rows.at(-1)?.id).toBe(total === 1 ? 0 : 49);
      expect(Object.keys(view.table!.rows[0]!)).toEqual(columns);
      expect(settled(GENERIC_COMMAND, output)?.chips).toEqual([{ fact: "results", count: total }]);
    },
  );

  it.each(["{}", '{"empty":[]}'])("returns an empty generic view for %s", (output) => {
    expect(parseCommandView(GENERIC_COMMAND, output)).toStrictEqual({
      view: "mcp-gateway.call",
      kind: "generic",
      scalars: [],
      table: undefined,
    });
    expect(settled(GENERIC_COMMAND, output)).toEqual({
      ...GENERIC_TITLE,
      chips: [{ fact: "results", count: 0 }],
    });
  });

  it.each([undefined, "", "{", "[]", '[{"id":1}]', "null", "false", "0", '"text"'])(
    "keeps only the title for non-object output %s",
    (output) => {
      if (output !== undefined) expect(parseCommandView(GENERIC_COMMAND, output)).toBeUndefined();
      expect(settled(GENERIC_COMMAND, output)).toEqual(GENERIC_TITLE);
    },
  );

  it.each([
    ["jira_search", "Jira"],
    ["slack_get_thread", "Slack"],
    ["confluence_get_page", "Confluence"],
    ["gitlab_list_merge_requests", "GitLab"],
  ])("labels the service for %s even when the view is generic", (tool, service) => {
    expect(settled(`mcp-gateway call ${tool}`, genericOutput)).toEqual({
      ...GENERIC_TITLE,
      subject: tool,
      service,
      chips: [{ fact: "results", count: genericFixture.items.length }],
    });
  });
});

describe("mcp-gateway call arguments", () => {
  const invocation = (command: string) => {
    const parsed = analyzeCommandLine(command);
    if (parsed === null) throw new Error(`not a simple command: ${command}`);
    return parsed;
  };

  it("leaves a tool from an unknown service unlabelled", () => {
    const summary = settled("mcp-gateway call datadog-query -a q=errors", genericOutput);
    expect(summary).toMatchObject({ subject: "datadog-query" });
    expect(summary).not.toHaveProperty("service");
  });

  it("reads -a pairs in order, splitting at the first equals sign", () => {
    const args = gatewayCallArguments(
      invocation('mcp-gateway call jira_search -a jql="project = PAY" -a=limit=5 --jq .issues'),
    );
    expect([...args]).toEqual([
      ["jql", "project = PAY"],
      ["limit", "5"],
    ]);
  });

  it("names the subject with the same key order as the summary, untruncated", () => {
    const query = "q".repeat(120);
    const args = gatewayCallArguments(
      invocation(`mcp-gateway call slack_search -a query=${query} -a issue_key=PAY-2`),
    );
    expect(gatewaySubjectArgument(args)).toEqual(["issue_key", "PAY-2"]);
    expect(gatewaySubjectArgument(new Map([["query", query]]))).toEqual(["query", query]);
    expect(gatewaySubjectArgument(new Map([["project_id", "x"]]))).toBeUndefined();
  });
});
