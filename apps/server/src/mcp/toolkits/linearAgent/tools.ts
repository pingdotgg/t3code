import { LinearAgentSessionState, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as LinearAgentAttach from "../../../linearAgent/LinearAgentAttach.ts";
import * as LinearAgentRemoteHost from "../../../linearAgent/LinearAgentRemoteHost.ts";
import * as LinearAgentService from "../../../linearAgent/LinearAgentService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    LinearAgentService.LinearAgentService,
    LinearAgentAttach.LinearAgentAttach,
    LinearAgentRemoteHost.LinearAgentRemoteHost,
  ],
};

const SessionSummary = Schema.Struct({
  sessionId: Schema.String,
  issue: Schema.String,
  state: LinearAgentSessionState,
  threadId: Schema.NullOr(Schema.String),
  /** The linked environment the chat runs on, and its name; null when it runs here. */
  environmentId: Schema.NullOr(Schema.String),
  environmentLabel: Schema.NullOr(Schema.String),
});

const SessionsTool = Tool.make("linear_agent_sessions", {
  ...shared,
  description: "List Linear agent sessions, newest first.",
  parameters: Schema.Struct({ activeOnly: Schema.optionalKey(Schema.Boolean) }),
  success: Schema.Struct({ sessions: Schema.Array(SessionSummary) }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const SessionTool = Tool.make("linear_agent_session", {
  ...shared,
  description: "Read a Linear agent session. Defaults to this thread's.",
  parameters: Schema.Struct({ sessionId: Schema.optionalKey(Schema.String) }),
  success: Schema.Struct({
    session: SessionSummary,
    issueUrl: Schema.String,
    prUrls: Schema.Array(Schema.String),
    waitingFor: Schema.Array(Schema.String),
    unsent: Schema.Number,
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const PostActivityTool = Tool.make("linear_agent_post_activity", {
  ...shared,
  description: "Post a `thought` or final `response` to this thread's Linear agent session.",
  parameters: Schema.Struct({
    type: Schema.Literals(["thought", "response"]),
    body: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(20_000)),
  }),
  success: Schema.Struct({ queued: Schema.Boolean }),
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const MirrorThreadTool = Tool.make("linear_agent_mirror_thread", {
  ...shared,
  description:
    "Mirror this thread into a Linear agent session on its linked Linear issue, history first. Safe to repeat.",
  parameters: Schema.Struct({
    issueIdentifier: Schema.optionalKey(
      Schema.String.annotate({ description: "Such as ENG-12; needed with several Linear links." }),
    ),
  }),
  success: Schema.Struct({ session: SessionSummary, alreadyMirrored: Schema.Boolean }),
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const LinearAgentToolkit = Toolkit.make(
  SessionsTool,
  SessionTool,
  PostActivityTool,
  MirrorThreadTool,
);
