import { type LinearAgentError, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as LinearAgentService from "../../../linearAgent/LinearAgentService.ts";
import type * as LinearAgentStore from "../../../linearAgent/LinearAgentStore.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { LinearAgentToolkit } from "./tools.ts";

const summarize = (row: LinearAgentStore.SessionRow) => ({
  sessionId: row.sessionId,
  issue: row.issueIdentifier,
  state: row.state,
  threadId: row.threadId,
});

const toFailure = (error: LinearAgentError) =>
  new OrchestratorMcpFailure({
    code: error.code === "blocked-by-policy" ? "capability_denied" : "invalid_request",
    message: error.message,
  });

const callingThread = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  return scope.thread?.threadId;
});

const make = Effect.gen(function* () {
  const service = yield* LinearAgentService.LinearAgentService;
  return {
    linear_agent_sessions: McpToolAccess.reads(({ activeOnly }) =>
      service.listSessionRows({ activeOnly }).pipe(
        Effect.map((rows) => ({ sessions: rows.map(summarize) })),
        Effect.mapError(toFailure),
      ),
    ),
    linear_agent_session: McpToolAccess.reads(({ sessionId }) =>
      Effect.gen(function* () {
        const threadId = sessionId === undefined ? yield* callingThread : undefined;
        const { session, unsent } = yield* service
          .inspectSession({ sessionId, threadId })
          .pipe(Effect.mapError(toFailure));
        return {
          session: summarize(session),
          issueUrl: session.issueUrl,
          prUrls: session.prUrls,
          waitingFor: session.pending.map((pending) => pending.kind),
          unsent,
        };
      }),
    ),
    linear_agent_post_activity: McpToolAccess.actsAsCaller(({ type, body }) =>
      Effect.gen(function* () {
        const threadId = yield* callingThread;
        const queued = yield* service
          .postActivity({ threadId, type, body })
          .pipe(Effect.mapError(toFailure));
        return { queued };
      }),
    ),
  } satisfies McpToolAccess.Handlers<typeof LinearAgentToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(LinearAgentToolkit, make);
