import { describe, expect, it } from "vite-plus/test";

import digestOutput from "../../../../../../packages/shared/src/commandViews/fixtures/dp-pair-digest.json?raw";
import initiativeOutput from "../../../../../../packages/shared/src/commandViews/fixtures/dp-initiative-show.json?raw";
import ciGetOutput from "../../../../../../packages/shared/src/commandViews/fixtures/glab-ci-get.json?raw";
import ciStatusOutput from "../../../../../../packages/shared/src/commandViews/fixtures/glab-ci-status.json?raw";
import mrOutput from "../../../../../../packages/shared/src/commandViews/fixtures/glab-mr-view.json?raw";
import genericOutput from "../../../../../../packages/shared/src/commandViews/fixtures/mcp-gateway-generic.json?raw";
import jiraOutput from "../../../../../../packages/shared/src/commandViews/fixtures/mcp-gateway-jira-get-issue.json?raw";
import slackOutput from "../../../../../../packages/shared/src/commandViews/fixtures/mcp-gateway-slack-search.json?raw";
import recallFindOutput from "../../../../../../packages/shared/src/commandViews/fixtures/recall-find.json?raw";
import recallTurnsOutput from "../../../../../../packages/shared/src/commandViews/fixtures/recall-turns.json?raw";
import { withGatewayHeader } from "./CommandViewPanel";
import { commandViewForOutput, digestLastCheckIn, stageStatus } from "./commandViewPanel.logic";

const MR_COMMAND = "glab mr view 42 -R example/project -F json";
const mrFixture = JSON.parse(mrOutput);

const settled = (command: string, output: string, exitCode?: number) =>
  commandViewForOutput({ command, output, truncated: false, running: false, exitCode });

describe("commandViewForOutput", () => {
  it("gives the merge request view for settled glab mr view JSON with exit 0 or no exit code", () => {
    for (const exitCode of [0, undefined]) {
      expect(settled(MR_COMMAND, mrOutput, exitCode)).toMatchObject({
        view: "glab.mr.view",
        iid: mrFixture.iid,
        title: mrFixture.title,
        state: mrFixture.state,
        webUrl: mrFixture.web_url,
      });
    }
  });

  it.each([
    ["still running", { running: true, truncated: false, exitCode: undefined }],
    ["truncated", { running: false, truncated: true, exitCode: 0 }],
    ["failed with exit 1", { running: false, truncated: false, exitCode: 1 }],
    ["failed with a negative exit code", { running: false, truncated: false, exitCode: -1 }],
  ])("gives no view when the command is %s", (_case, state) => {
    expect(commandViewForOutput({ command: MR_COMMAND, output: mrOutput, ...state })).toBe(
      undefined,
    );
  });

  it.each([
    ["an unknown command", "kubectl get pods -o json", mrOutput],
    ["empty output", MR_COMMAND, ""],
    ["output of an unknown shape", MR_COMMAND, '{"unexpected":true}'],
    ["output that is not JSON", MR_COMMAND, "!42 Example merge request title"],
  ])("gives no view for %s", (_case, command, output) => {
    expect(settled(command, output, 0)).toBeUndefined();
  });

  it.each([
    [
      "glab ci get",
      "glab ci get -R example/project -b example-branch -F json",
      ciGetOutput,
      "glab.ci.get",
    ],
    [
      "glab ci status",
      "glab ci status -R example/project -b example-branch -F json",
      ciStatusOutput,
      "glab.ci.status",
    ],
  ])("gives the pipeline view for %s", (_case, command, output, view) => {
    const fixture = JSON.parse(output);
    const pipeline = fixture.pipeline ?? fixture;
    expect(settled(command, output, 0)).toMatchObject({
      view,
      id: pipeline.id,
      status: pipeline.status,
    });
  });

  it("gives the digest view for dp pair digest JSON", () => {
    const fixture = JSON.parse(digestOutput);
    expect(settled("dp pair digest example-pair --json", digestOutput, 0)).toMatchObject({
      view: "dp.pair.digest",
      state: fixture.state,
      flags: fixture.flags,
      spend: { spentUsd: 187.29, ceilingUsd: 920 },
    });
  });

  it("gives the initiative view for dp initiative show JSON", () => {
    const fixture = JSON.parse(initiativeOutput);
    expect(
      settled("dp initiative show example-initiative --json", initiativeOutput, 0),
    ).toMatchObject({
      view: "dp.initiative.show",
      slug: fixture.initiative.slug,
      title: fixture.initiative.title,
      partCount: fixture.parts.length,
    });
  });
});

const RECALL_COMMAND = 'recall turns "example topic" --json';
const JIRA_COMMAND = "mcp-gateway call jira_get_issue -a issueKey=EXAMPLE-102";
const GENERIC_COMMAND =
  "mcp-gateway call get-pipeline-jobs -a project_id=example/project -a pipeline_id=101";

describe("commandViewForOutput for recall", () => {
  const fixture = JSON.parse(recallTurnsOutput);

  it("gives each passage's session, date and text from recall turns JSON", () => {
    const view = settled(RECALL_COMMAND, recallTurnsOutput, 0);
    expect(view).toMatchObject({
      view: "recall.turns",
      hits: fixture.hits,
      matchedTurns: fixture.matched_turns,
      sessionsSearched: fixture.coverage.sessions_searched,
    });
    const passages = view?.view === "recall.turns" ? view.passages : [];
    expect(passages.map((passage) => [passage.session, passage.ts, passage.text])).toEqual(
      fixture.passages.map((p: { session: string; ts: string; text: string }) => [
        p.session,
        p.ts,
        p.text,
      ]),
    );
  });

  it("gives the sessions of recall find JSON", () => {
    const fixtureFind = JSON.parse(recallFindOutput);
    const view = settled('recall find "example topic" --json', recallFindOutput, 0);
    expect(view).toMatchObject({
      view: "recall.find",
      sessionsSearched: fixtureFind.coverage.sessions_searched,
    });
    const sessions = view?.view === "recall.find" ? view.sessions : [];
    expect(sessions.map((session) => session.id)).toEqual(
      fixtureFind.sessions.map((session: { id: string }) => session.id),
    );
  });

  it("keeps the meta counts and no passages when the result array is empty", () => {
    const empty = JSON.stringify({ ...fixture, hits: 0, matched_turns: 0, passages: [] });
    expect(settled(RECALL_COMMAND, empty, 0)).toMatchObject({
      view: "recall.turns",
      hits: 0,
      passages: [],
      sessionsSearched: fixture.coverage.sessions_searched,
    });
  });

  it.each([
    ["output without the passages array", '{"hits":1}'],
    ["a JSON array", "[]"],
    ["text that is not JSON", "No passages found."],
  ])("gives no view for %s", (_case, output) => {
    expect(settled(RECALL_COMMAND, output, 0)).toBeUndefined();
  });

  it.each([
    ["human-readable output", "recall turns q"],
    ["output reshaped by a filter", `${RECALL_COMMAND} --jq .passages`],
  ])("gives no view for a command that asked for %s", (_case, command) => {
    expect(settled(command, recallTurnsOutput, 0)).toBeUndefined();
  });
});

describe("commandViewForOutput for mcp-gateway", () => {
  it("gives the issue key, summary and status of jira_get_issue", () => {
    const { issue } = JSON.parse(jiraOutput);
    expect(settled(JIRA_COMMAND, jiraOutput, 0)).toMatchObject({
      view: "mcp-gateway.call",
      kind: "jiraIssue",
      key: issue.key,
      summary: issue.summary,
      status: issue.status.name,
      issueType: issue.issueType.name,
      priority: issue.priority.name,
      url: issue.self,
    });
  });

  it("gives the messages of slack_search", () => {
    const { results } = JSON.parse(slackOutput);
    const view = settled('mcp-gateway call slack_search -a query="example topic"', slackOutput, 0);
    expect(view).toMatchObject({ kind: "slackSearch" });
    const messages =
      view?.view === "mcp-gateway.call" && view.kind === "slackSearch" ? view.messages : [];
    expect(messages.map((message) => [message.ts, message.replyCount])).toEqual(
      results.messages.map((m: { message_ts: string; reply_count: number }) => [
        m.message_ts,
        m.reply_count,
      ]),
    );
  });

  it("gives the scalars and the first object array of a tool with no dedicated view", () => {
    const fixture = JSON.parse(genericOutput);
    const view = settled(GENERIC_COMMAND, genericOutput, 0);
    expect(view).toMatchObject({
      view: "mcp-gateway.call",
      kind: "generic",
      scalars: [{ key: "has_more", value: fixture.has_more }],
      table: { key: "items", total: fixture.items.length },
    });
    const table =
      view?.view === "mcp-gateway.call" && view.kind === "generic" ? view.table : undefined;
    expect(table?.rows.map((row) => row.id)).toEqual(
      fixture.items.map((item: { id: number }) => item.id),
    );
    // The first captured job has no duration yet; the table carries the null for the view to dash.
    expect(fixture.items[0].duration).toBeNull();
    expect(table?.rows[0]).toHaveProperty("duration", null);
  });

  it("gives scalars and no table when the result array is empty", () => {
    const view = settled(GENERIC_COMMAND, '{"has_more":false,"items":[]}', 0);
    expect(view).toMatchObject({
      kind: "generic",
      scalars: [{ key: "has_more", value: false }],
      table: undefined,
    });
  });

  it.each([
    ["failed with exit 2", { running: false, truncated: false, exitCode: 2 }],
    ["still running", { running: true, truncated: false, exitCode: undefined }],
    ["truncated", { running: false, truncated: true, exitCode: 0 }],
  ])("gives no view when a gateway call is %s", (_case, state) => {
    expect(
      commandViewForOutput({ command: GENERIC_COMMAND, output: genericOutput, ...state }),
    ).toBeUndefined();
  });

  it.each([
    ["a JSON array", GENERIC_COMMAND, "[1,2]"],
    ["an error message that is not JSON", GENERIC_COMMAND, "tool not enabled"],
    ["a Jira call whose output is not an issue", JIRA_COMMAND, '{"unexpected":true}'],
    ["a call reshaped by --jq", `${GENERIC_COMMAND} --jq .items`, genericOutput],
    [
      "a call that filters with result_query",
      `${GENERIC_COMMAND} -a result_query=x`,
      genericOutput,
    ],
  ])("gives no view for %s", (_case, command, output) => {
    expect(settled(command, output, 0)).toBeUndefined();
  });
});

describe("withGatewayHeader", () => {
  const generic = (command: string) => {
    const view = settled(command, genericOutput, 0);
    if (view === undefined) throw new Error("fixture command should give a view");
    return view;
  };

  it("names the tool and no service for a tool without a service prefix", () => {
    const command = "mcp-gateway call list-dashboards -a limit=5";
    const header = withGatewayHeader(generic(command), command);
    expect(header).toMatchObject({ kind: "generic", toolName: "list-dashboards" });
    expect(header).not.toHaveProperty("service");
  });

  it.each([
    ["jira_search", "Jira"],
    ["slack_list_channels", "Slack"],
    ["confluence_get_page", "Confluence"],
    ["get-pipeline-jobs", "GitLab"],
  ])("names the %s tool and its %s service", (tool, service) => {
    const command = `mcp-gateway call ${tool} -a limit=5`;
    expect(withGatewayHeader(generic(command), command)).toMatchObject({
      toolName: tool,
      service,
    });
  });

  it("reads the tool from a command wrapped in a shell and quoted", () => {
    const command = `bash -lc 'mcp-gateway call "jira_search" -a limit=5'`;
    expect(withGatewayHeader(generic(command), command)).toMatchObject({
      toolName: "jira_search",
      service: "Jira",
    });
  });

  it("leaves a view that is not the generic gateway view as it is", () => {
    const jira = settled(JIRA_COMMAND, jiraOutput, 0)!;
    expect(withGatewayHeader(jira, JIRA_COMMAND)).toBe(jira);
    const mr = settled(MR_COMMAND, mrOutput, 0)!;
    expect(withGatewayHeader(mr, MR_COMMAND)).toBe(mr);
  });

  it("leaves the view as it is when the command names no tool after call", () => {
    const view = generic(GENERIC_COMMAND);
    expect(withGatewayHeader(view, "mcp-gateway list")).toBe(view);
  });
});

describe("stageStatus", () => {
  const job = (status: string, allowFailure = false) => ({
    id: 1,
    name: "job",
    status,
    allowFailure,
    durationSeconds: undefined,
    failureReason: undefined,
    webUrl: undefined,
  });
  const stage = (...jobs: ReturnType<typeof job>[]) => ({ name: "test", jobs });

  it.each([
    ["a blocking failure beside a running job", stage(job("running"), job("failed")), "failed"],
    ["a running job beside a passed one", stage(job("success"), job("running")), "running"],
    ["a waiting job beside a passed one", stage(job("success"), job("pending")), "pending"],
    ["a created job", stage(job("created")), "pending"],
    [
      "an allowed failure beside a passed job",
      stage(job("success"), job("failed", true)),
      "warning",
    ],
    ["an allowed failure alone", stage(job("failed", true)), "warning"],
    ["passed jobs beside a skipped one", stage(job("success"), job("skipped")), "passed"],
    ["only manual and skipped jobs", stage(job("manual", true), job("skipped")), "skipped"],
    ["only canceled jobs", stage(job("canceled")), "skipped"],
    ["no jobs", stage(), "skipped"],
  ])("rolls up %s", (_case, input, expected) => {
    expect(stageStatus(input)).toBe(expected);
  });

  it("rolls up the captured pipeline's stages in run order", () => {
    const view = settled(
      "glab ci get -R example/project -b example-branch -F json",
      ciGetOutput,
      0,
    );
    const stages = view?.view === "glab.ci.get" ? view.stages : [];
    // The fixture's jobs: .pre success, build manual, security success, test success, and an
    // allowed-to-fail maintenance failure.
    expect(stages.map((entry) => [entry.name, stageStatus(entry)])).toEqual([
      [".pre", "passed"],
      ["build", "skipped"],
      ["security", "passed"],
      ["test", "passed"],
      ["maintenance", "warning"],
    ]);
  });
});

describe("digestLastCheckIn", () => {
  const digest = (sections: ReadonlyArray<{ name: string; lines: ReadonlyArray<string> }>) => ({
    view: "dp.pair.digest" as const,
    state: undefined,
    mode: undefined,
    flags: [],
    spend: undefined,
    sections,
  });

  it("reads the timestamp from the captured digest's activity line", () => {
    const fixture = JSON.parse(digestOutput);
    expect(fixture.sections.activity).toEqual(["dp activity: 2026-11-28T18:52:04.785791919Z"]);
    const view = settled("dp pair digest example-pair --json", digestOutput, 0);
    expect(view?.view === "dp.pair.digest" ? digestLastCheckIn(view) : null).toBe(
      "2026-11-28T18:52:04.785791919Z",
    );
  });

  it("gives nothing without an activity section or a timestamp in it", () => {
    expect(digestLastCheckIn(digest([{ name: "spend", lines: ["2026-11-28T18:52:04Z"] }]))).toBe(
      undefined,
    );
    expect(digestLastCheckIn(digest([{ name: "activity", lines: [] }]))).toBeUndefined();
    expect(
      digestLastCheckIn(digest([{ name: "activity", lines: ["dp activity: none"] }])),
    ).toBeUndefined();
  });
});
