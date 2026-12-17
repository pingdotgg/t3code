import { JiraAgentSessionState, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as JiraAgentService from "../../../jiraAgent/JiraAgentService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    JiraAgentService.JiraAgentService,
  ],
};

const TestProgress = Schema.Struct({
  eventReceived: Schema.Boolean,
  via: Schema.NullOr(Schema.String),
  commentPosted: Schema.Boolean,
  workStarted: Schema.Boolean,
  threadId: Schema.NullOr(Schema.String),
  pipelineRunId: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
});

const StatusTool = Tool.make("jira_agent_status", {
  ...shared,
  description:
    "Read the Jira agent's state: master switch, needs-reconnect accounts, webhook mode, public URL, project routes.",
  success: Schema.Struct({
    state: Schema.String,
    enabled: Schema.Boolean,
    blockedReason: Schema.NullOr(Schema.String),
    publicUrl: Schema.NullOr(Schema.String),
    accounts: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        site: Schema.String,
        status: Schema.String,
        botOnly: Schema.Boolean,
        webhook: Schema.String,
        lastWebhookDeliveryAt: Schema.NullOr(Schema.String),
      }),
    ),
    routes: Schema.Array(
      Schema.Struct({
        projectKey: Schema.String,
        enabled: Schema.Boolean,
        pipelineId: Schema.NullOr(Schema.String),
      }),
    ),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const TestTool = Tool.make("jira_agent_test", {
  ...shared,
  description:
    "Start a Jira agent setup test, or read its progress. Pass `issueKey` (in a routed project) or `start` to begin; with neither, returns the current progress.",
  parameters: Schema.Struct({
    issueKey: Schema.optionalKey(Schema.String),
    start: Schema.optionalKey(Schema.Boolean),
    account: Schema.optionalKey(Schema.String),
  }),
  success: Schema.Struct({ started: Schema.Boolean, progress: TestProgress }),
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false);

const SessionSummary = Schema.Struct({
  sessionId: Schema.String,
  issue: Schema.String,
  state: JiraAgentSessionState,
  threadId: Schema.NullOr(Schema.String),
});

const SessionsTool = Tool.make("jira_agent_sessions", {
  ...shared,
  description: "List Jira agent sessions, newest first.",
  parameters: Schema.Struct({ activeOnly: Schema.optionalKey(Schema.Boolean) }),
  success: Schema.Struct({ sessions: Schema.Array(SessionSummary) }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

export const JiraAgentToolkit = Toolkit.make(StatusTool, TestTool, SessionsTool);
