/** The Jira agent's host seam: the shared issue-agent host, configured for Jira. */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { makeIssueAgentHost, type IssueAgentHostApi } from "../issueAgent/IssueAgentHost.ts";
import { MIRRORED_ITEM_TYPES } from "../linearAgent/threadMirror.ts";
import { policyBlock } from "./JiraAgentPolicy.ts";

export type {
  HostEvent,
  HostLaunchRequest,
  HostProject,
  HostThreadSnapshot,
} from "../issueAgent/IssueAgentHost.ts";
export { IssueAgentHostError as JiraAgentHostError } from "../issueAgent/IssueAgentHost.ts";

export class JiraAgentHost extends Context.Service<JiraAgentHost, IssueAgentHostApi>()(
  "t3/jiraAgent/JiraAgentHost",
) {}

const make = makeIssueAgentHost({
  tracker: "jira",
  // Every request names its own site; this is only the fallback.
  host: "atlassian.net",
  commandPrefix: "jira-agent",
  stopReason: "Stopped from Jira",
  cancelQueuedOnStop: true,
  linkSource: "jira-agent",
  displayTitle: "Jira",
  mirroredItemTypes: MIRRORED_ITEM_TYPES,
  policyDenied: (policy) => policyBlock(policy)?.organization,
});

/**
 * Needs IssueLaunchService, ThreadLaunchService, ThreadManagementService, OrchestratorV2,
 * PipelineService, ProjectService, IssueTrackerBindingsRepository, ManagedPolicy,
 * ServerSettingsService, ProviderRegistry and ServerEnvironmentIdentity.
 */
export const layer = Layer.effect(JiraAgentHost, make.pipe(Effect.map(JiraAgentHost.of)));
