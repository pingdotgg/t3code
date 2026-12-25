import type { ConnectorError } from "@t3tools/contracts/connectors";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { CONNECTOR_SERVICES, unconnectedServices } from "@t3tools/shared/connectorServices";
import * as Effect from "effect/Effect";

import { searchConnectorTools } from "../../../connectors/connectorSearch.ts";
import * as Connectors from "../../../connectors/Connectors.ts";
import * as ConnectorGuard from "../../../t4/connectors/ConnectorGuard.ts";
import type { PolicyKernelError } from "../../../t4/policy/PolicyKernelService.ts";
import * as ThreadNotices from "../../../t4/ThreadNotices.ts";
import * as McpClientInput from "../../McpClientInput.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller } from "../../threadAccess.ts";
import { callerLabel } from "../companyChannels/handlers.ts";
import { ConnectorsToolkit } from "./tools.ts";

const DEFAULT_SEARCH_LIMIT = 20;

const failure = (error: ConnectorError | PolicyKernelError) =>
  new OrchestratorMcpFailure({
    code:
      error._tag === "ConnectorError" &&
      error.reason !== "storage" &&
      error.reason !== "unreachable"
        ? "invalid_request"
        : "orchestration_error",
    message: error.message,
  });
const refused = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });

export const layer = McpToolAccess.toLayer(ConnectorsToolkit, {
  t3_connectors_search: McpToolAccess.readsPrivate((input) =>
    Effect.gen(function* () {
      const connectors = yield* (yield* Connectors.Connectors).list;
      const notConnected = unconnectedServices(connectors.map(({ source }) => source));
      return {
        connectors: connectors.map(({ id, name, health }) => ({ id, name, health })),
        tools: searchConnectorTools(
          connectors,
          input.query ?? "",
          input.limit ?? DEFAULT_SEARCH_LIMIT,
        ),
        notConnected: notConnected.map(({ id, covers }) => ({ service: id, covers })),
        // Agents that read only the list told the user to go and connect it themselves.
        ...(notConnected.length === 0
          ? {}
          : {
              ifOneIsNeeded:
                "Call t4_connector_offer with its service now. The user gets a button here that connects it, so do not send them to Settings.",
            }),
      };
    }).pipe(Effect.mapError(failure)),
  ),
  t3_connector_tool: McpToolAccess.readsPrivate((input) =>
    Connectors.Connectors.pipe(
      Effect.flatMap((connectors) => connectors.describeTool(input.connectorId, input.tool)),
      Effect.mapError(failure),
    ),
  ),
  t3_connector_call: McpToolAccess.writesWithCapability((input) =>
    Effect.gen(function* () {
      const guard = yield* ConnectorGuard.ConnectorGuard;
      const caller = yield* loadCaller();
      const call = {
        connectorId: input.connectorId,
        tool: input.tool,
        arguments: input.arguments ?? {},
        projectId: caller.caller?.projectId ?? null,
      };
      const review = yield* guard.review(call).pipe(Effect.mapError(failure));
      if (review._tag === "denied") return yield* refused(review.message);
      if (review._tag === "ask") {
        // A teammate can answer the cards in chats they started, but the account is the owner's.
        const ownersChat = caller.caller !== undefined && caller.caller.memberId === undefined;
        const answer =
          ownersChat && (yield* McpClientInput.isAnsweredHere)
            ? yield* McpClientInput.askApproval({
                key: "connector-call",
                state: review.hash,
                appName: review.connector,
                message: `${review.action.summary}?\n\n${review.action.preview}`,
              })
            : // Some agents' apps say yes by themselves, which is no answer from the user.
              "unavailable";
        if (answer === "declined") {
          return yield* refused(
            "The user said no. Do not try it again or another way. Ask what they want changed.",
          );
        }
        // Never read: the question is this call's answer.
        if (answer === "asked") return yield* refused("Waiting for approval.");
        if (answer !== "accepted") {
          if (caller.caller === undefined) {
            return yield* refused(
              "T4 cannot ask the user from here. They can do this in a T4 chat, or allow it in Settings → Connectors.",
            );
          }
          const { id } = yield* guard
            .hold({
              call,
              review,
              threadId: caller.caller.id,
              agent: yield* callerLabel(caller),
            })
            .pipe(Effect.mapError(failure));
          return {
            content: [
              {
                type: "text",
                text: `Not done yet: "${review.action.summary}" waits for the user to approve it in T4, which then does it by itself. Tell them so and carry on without it. Do not make this call again; t4_decision_status with ${id} says what became of it.`,
              },
            ],
            isError: false,
          };
        }
      }
      return yield* (yield* Connectors.Connectors)
        .callTool(call.connectorId, call.tool, call.arguments)
        .pipe(
          Effect.mapError((error) =>
            error.reason === "unreachable"
              ? new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: `${error.message} If this was a change: ${ConnectorGuard.MAY_HAVE_WORKED}`,
                })
              : failure(error),
          ),
        );
    }),
  ),
  t4_connector_offer: McpToolAccess.writesWithCapability((input) =>
    Effect.gen(function* () {
      const service = CONNECTOR_SERVICES.find(({ id }) => id === input.service);
      if (service === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `T4 has no one-click sign-in for ${input.service}. The user can add its MCP server in Settings → Connectors.`,
        });
      }
      const { thread } = yield* McpInvocationContext.McpInvocationContext;
      if (thread === undefined) return yield* refused("Only a chat in T4 can show this.");
      const connected = yield* (yield* Connectors.Connectors).list.pipe(Effect.mapError(failure));
      if (!unconnectedServices(connected.map(({ source }) => source)).includes(service)) {
        return { message: `${service.name} is already connected. Search connectors again.` };
      }
      yield* (yield* ThreadNotices.ThreadNotices).post({
        threadId: thread.threadId,
        key: `connect:${service.id}`,
        title: `Connect ${service.name}`,
        message: `Connect ${service.name} in T4 to continue: ${service.covers}.`,
        level: "info",
        action: { _tag: "connect", service: service.id },
      });
      return {
        message: `The user now sees a button in this chat that connects ${service.name}. End your turn. The chat continues once they have signed in.`,
      };
    }),
  ),
});
