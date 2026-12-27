import { BwsKeysQuery, BwsKeysResult } from "@t3tools/contracts/bws";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Bws from "../../../secrets/BwsBlindProxy.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  Bws.BwsBlindProxy,
  McpInvocationContext.McpInvocationContext,
  ThreadManagement.ThreadManagementService,
];

const listSecretKeys = Tool.make("bws_list_secret_keys", {
  description:
    "List Bitwarden key names and notes without values. Filter by key or note with query.",
  parameters: Schema.Struct({
    query: BwsKeysQuery.fields.q,
    provider: BwsKeysQuery.fields.provider,
  }),
  success: BwsKeysResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const httpRequest = Tool.make("bws_http_request", {
  description:
    "Send an HTTP request to a server-approved HTTPS origin. Use {{SECRET:KEY_NAME}} in the URL path, query, headers or body. Pass provider for a reference from a named provider. basicAuthKey names a key containing username:password. Pipeline resolves keys privately and masks reflected values in the result. Redirects are not followed.",
  parameters: Bws.BwsHttpRequest,
  success: Bws.BwsHttpResponse,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const BwsToolkit = Toolkit.make(listSecretKeys, httpRequest);
