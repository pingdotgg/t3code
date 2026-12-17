import * as IssueAgentPolicy from "../issueAgent/policyBlock.ts";
import type * as ManagedPolicy from "../policy/ManagedPolicy.ts";

export type PolicyBlock = IssueAgentPolicy.PolicyBlock<"jira-agent">;

/** Why the managed policy forbids the Jira agent, or null. Public access and webhooks both matter. */
export const policyBlock = (
  policy: Pick<ManagedPolicy.ManagedPolicy["Service"], "document">,
): PolicyBlock | null =>
  IssueAgentPolicy.policyBlock(policy, {
    capability: "jiraAgent",
    name: "the Jira agent",
    code: "jira-agent",
  });

export const blockedMessage = IssueAgentPolicy.blockedMessage;
