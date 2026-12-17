import { type JiraAgentError, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as JiraAgentService from "../../../jiraAgent/JiraAgentService.ts";
import type * as JiraAgentStore from "../../../jiraAgent/JiraAgentStore.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { JiraAgentToolkit } from "./tools.ts";

const summarize = (row: JiraAgentStore.SessionRow) => ({
  sessionId: row.sessionId,
  issue: row.issueKey,
  state: row.state,
  threadId: row.threadId,
});

const toFailure = (error: JiraAgentError) =>
  new OrchestratorMcpFailure({
    code: error.code === "blocked-by-policy" ? "capability_denied" : "invalid_request",
    message: error.message,
  });

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const make = Effect.gen(function* () {
  const service = yield* JiraAgentService.JiraAgentService;
  return {
    jira_agent_status: McpToolAccess.reads(() =>
      service.status.pipe(
        Effect.map((status) => ({
          state: status.state,
          enabled: status.enabled,
          blockedReason: status.blockedReason,
          publicUrl: status.publicUrl,
          accounts: status.accounts.map((account) => ({
            name: account.displayName,
            site: account.site,
            status: account.status,
            botOnly: account.botOnly,
            webhook: account.webhook.mode,
            lastWebhookDeliveryAt: account.webhook.lastDeliveryAt,
          })),
          routes: status.routes.map((route) => ({
            projectKey: route.projectKey,
            enabled: route.enabled,
            pipelineId: route.defaultPipelineId,
          })),
        })),
      ),
    ),
    jira_agent_test: McpToolAccess.writesOwnerWork(
      "start a Jira agent test",
      ({ issueKey, start, account }) =>
        Effect.gen(function* () {
          const started = issueKey !== undefined || start === true;
          let status = yield* service.status;
          if (started) {
            const wanted = account?.trim().toLowerCase();
            const candidates = status.accounts.filter(
              (a) =>
                wanted === undefined ||
                a.displayName.toLowerCase() === wanted ||
                a.site.toLowerCase() === wanted,
            );
            const [only, ...rest] = candidates;
            if (only === undefined || rest.length > 0) {
              return yield* invalid(
                candidates.length === 0
                  ? "No Jira agent account matches. Set one up under Settings → Issue trackers → Jira agent."
                  : "Several Jira agent accounts match. Pass `account` (name or site).",
              );
            }
            status = yield* service
              .startTest({
                accountId: only.accountId,
                ...(issueKey === undefined ? {} : { issueKey }),
              })
              .pipe(Effect.mapError(toFailure));
          }
          const { sessionId: _sessionId, ...progress } = status.test;
          return { started, progress };
        }),
    ),
    jira_agent_sessions: McpToolAccess.reads(({ activeOnly }) =>
      service.listSessionRows({ activeOnly }).pipe(
        Effect.map((rows) => ({ sessions: rows.map(summarize) })),
        Effect.mapError(toFailure),
      ),
    ),
  } satisfies McpToolAccess.Handlers<typeof JiraAgentToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(JiraAgentToolkit, make);
