import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";

export type IssueAgentCapability = "linearAgent" | "jiraAgent";

export interface PolicyBlock<Code extends string = string> {
  readonly organization: string;
  readonly reason: string;
  readonly code: Code | "public-access" | "webhook-tasks";
}

/**
 * Why the managed policy forbids an issue agent, or null. Public access and webhooks matter
 * too: the agent receives its events through them.
 */
export function policyBlock<Code extends string>(
  policy: Pick<ManagedPolicy.ManagedPolicy["Service"], "document">,
  agent: {
    readonly capability: IssueAgentCapability;
    /** For the reason text, e.g. "the Linear agent". */
    readonly name: string;
    readonly code: Code;
  },
): PolicyBlock<Code> | null {
  // `jiraAgent` joins the policy limits with the Jira contracts.
  const denied = ManagedPolicy.deniedBy(policy, agent.capability as "linearAgent");
  if (denied !== undefined) {
    return { organization: denied, reason: `${agent.name} is off`, code: agent.code };
  }
  const organization = policy.document?.organization;
  if (organization !== undefined && !ManagedLimits.allowsPublicAccess(policy)) {
    return { organization, reason: "public access is off", code: "public-access" };
  }
  const webhooks = ManagedPolicy.deniedBy(policy, "webhookTasks");
  if (webhooks !== undefined) {
    return { organization: webhooks, reason: "webhooks are off", code: "webhook-tasks" };
  }
  return null;
}

export const blockedMessage = (block: Pick<PolicyBlock, "organization">) =>
  `Blocked by ${block.organization} policy`;
