import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import { JIRA_AGENT_HOOK_PREFIX, JiraAgentSelectAccountInput } from "./jiraAgent.ts";
import { ManagedPolicyLimits } from "./managedPolicy.ts";
import { WS_METHODS } from "./rpc.ts";

const decodeLimits = Schema.decodeUnknownSync(ManagedPolicyLimits);
const decodeSelect = Schema.decodeUnknownSync(JiraAgentSelectAccountInput);

describe("jira agent contracts", () => {
  it("guards every mutation like Linear's", () => {
    expect(clientRpcRequiredScopes(WS_METHODS.jiraAgentRemoveAccount, undefined)).toEqual(
      clientRpcRequiredScopes(WS_METHODS.linearAgentRemove, undefined),
    );
    expect(clientRpcRequiredScopes(WS_METHODS.jiraAgentSaveRoute, undefined)).toEqual(
      clientRpcRequiredScopes(WS_METHODS.linearAgentSaveRoute, undefined),
    );
    expect(clientRpcRequiredScopes(WS_METHODS.jiraAgentStartTest, undefined)).toEqual(
      clientRpcRequiredScopes(WS_METHODS.linearAgentStartTest, undefined),
    );
    expect(clientRpcRequiredScopes(WS_METHODS.jiraAgentFindUsers, undefined)).toHaveLength(1);
  });

  it("accepts limits.jiraAgent and a null account for a tracker's first account", () => {
    expect(decodeLimits({ jiraAgent: false })).toEqual({
      jiraAgent: false,
    });
    expect(decodeSelect({ accountId: null, botOnly: true })).toEqual({
      accountId: null,
      botOnly: true,
    });
    expect(JIRA_AGENT_HOOK_PREFIX).toBe("jira-agent");
  });
});
