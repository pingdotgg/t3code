import { EnvironmentHttpApi } from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Tracer from "effect/Tracer";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpTraceContext from "effect/http/HttpTraceContext";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { JIRA_AGENT_HOOK_PREFIX, LINEAR_AGENT_HOOK_PREFIX } from "@t3tools/contracts";

import * as JiraAgentWebhook from "../jiraAgent/JiraAgentWebhook.ts";

import * as LinearAgentIngress from "../linearAgent/LinearAgentIngress.ts";
import * as LinearAgentService from "../linearAgent/LinearAgentService.ts";
import * as Metrics from "../observability/Metrics.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as Workflows from "../workflows/Workflows.ts";
import * as RelayDeliveryProof from "./RelayDeliveryProof.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

/** The relay enforces the same cap. */
export const WEBHOOK_MAX_BODY_BYTES = 1024 * 1024;

// The relay records this outcome header.
const WEBHOOK_OUTCOME_HEADER = "x-t3-hook-outcome";

const json = (
  status: number,
  body: Record<string, string>,
  outcome: string,
  headers?: Record<string, string>,
) =>
  HttpServerResponse.jsonUnsafe(body, {
    status,
    headers: { ...headers, [WEBHOOK_OUTCOME_HEADER]: outcome },
  });

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "webhooks",
  Effect.fnUntraced(function* (handlers) {
    const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
    const relayDeliveryProof = yield* RelayDeliveryProof.RelayDeliveryProof;
    const workflows = yield* Workflows.Workflows;
    const managedPolicy = yield* ManagedPolicy.ManagedPolicy;
    const linearIngress = yield* LinearAgentIngress.LinearAgentIngress;
    const linearAgent = yield* LinearAgentService.LinearAgentService;
    const jiraIngress = yield* JiraAgentWebhook.JiraAgentWebhookIngress;
    /**
     * The endpoint is raw so the signature is checked over the exact body
     * bytes; the service checks the token and signature.
     */
    // Only verified relay deliveries join a trace; direct requests keep their existing context.
    const handler = Effect.fnUntraced(function* ({
      params,
      request,
    }: {
      readonly params: { readonly hookId: string; readonly token: string };
      readonly request: HttpServerRequest.HttpServerRequest;
    }) {
      // The router answers HEAD with the GET route; link checkers probe with HEAD.
      if (request.method === "HEAD") {
        return json(405, { error: "method_not_allowed" }, "method_not_allowed", {
          allow: "GET, POST, PUT, PATCH",
        });
      }
      const contentLength = Number(request.headers["content-length"] ?? "0");
      if (!Number.isFinite(contentLength) || contentLength > WEBHOOK_MAX_BODY_BYTES) {
        return json(413, { error: "body_too_large" }, "body_too_large");
      }
      // Chunked requests carry no content-length, so the reader itself is capped.
      const body = yield* request.arrayBuffer.pipe(
        Effect.map((buffer) => new Uint8Array(buffer)),
        Effect.provideService(
          HttpIncomingMessage.MaxBodySize,
          ByteSize.bytes(WEBHOOK_MAX_BODY_BYTES),
        ),
        Effect.option,
      );
      const tooLarge = (error: string) =>
        Metrics.increment(Metrics.webhookDeliveriesTotal, {
          outcome: "body_too_large",
          source: request.headers["x-t3-relay-delivery-id"] ? "relay" : "direct",
        }).pipe(Effect.as(json(413, { error }, "body_too_large")));
      if (Option.isNone(body)) return yield* tooLarge("body_too_large_or_unreadable");
      if (body.value.byteLength > WEBHOOK_MAX_BODY_BYTES) {
        return yield* tooLarge("body_too_large");
      }

      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(request.headers)) {
        // Webhook senders do not use cookies, so the request a task reads carries none.
        if (typeof value === "string" && name.toLowerCase() !== "cookie") {
          headers[name.toLowerCase()] = value;
        }
      }
      const queryIndex = request.url.indexOf("?");
      // The relay's delivery id and receive time count only with its signed
      // proof; the URL can also be called directly. The receive time matters
      // for requests the relay held while we were offline.
      const relay = yield* relayDeliveryProof.verify({ headers, hookId: params.hookId });
      const relayDeliveryId = Option.isSome(relay) ? relay.value.deliveryId : undefined;
      const relayReceivedAt = Option.isSome(relay) ? relay.value.receivedAt : undefined;

      // A relay delivery joins the relay's trace, and goes to the T3 Connect
      // tracer with it. Anyone else's traceparent is never trusted.
      const relayParent = Option.isSome(relay)
        ? HttpTraceContext.fromHeaders(request.headers)
        : Option.none<Tracer.ExternalSpan>();
      if (params.hookId === LINEAR_AGENT_HOOK_PREFIX) {
        if (LinearAgentService.policyBlock(managedPolicy) !== null) {
          return json(403, { error: "blocked_by_policy" }, "blocked_by_policy");
        }
        // The ack waits only for verification and the durable store, never for Linear's API.
        const outcome = yield* linearIngress.deliver({
          pathToken: params.token,
          headers,
          body: body.value,
        });
        switch (outcome) {
          case "accepted":
            yield* linearAgent.recordDelivery;
            return json(200, { status: "accepted" }, "accepted");
          case "duplicate":
            return json(200, { status: "duplicate" }, "duplicate");
          case "not_found":
            return json(404, { error: "hook_not_found" }, "not_found");
          case "unauthorized":
          case "stale":
          case "invalid":
            return json(401, { error: "unauthorized" }, outcome);
        }
      }
      if (params.hookId === JIRA_AGENT_HOOK_PREFIX) {
        // Stored before the ack; the poller does the work, never this request.
        const delivered = yield* jiraIngress.handleDelivery({
          token: params.token,
          rawBody: body.value,
          signatureHeader: headers["x-hub-signature"],
        });
        switch (delivered._tag) {
          case "accepted":
            return json(200, { status: "accepted" }, "accepted");
          case "not_found":
            return json(404, { error: "hook_not_found" }, "not_found");
          case "unauthorized":
            return json(401, { error: "unauthorized" }, "unauthorized");
          case "blocked_by_policy":
            return json(403, { error: "blocked_by_policy" }, "blocked_by_policy");
          case "invalid":
            return json(400, { error: "invalid_request" }, "invalid");
        }
      }
      if (params.hookId.startsWith(Workflows.HOOK_PREFIX)) {
        if (ManagedPolicy.deniedBy(managedPolicy, "webhookTasks") !== undefined) {
          return json(403, { error: "blocked_by_policy" }, "blocked_by_policy");
        }
        // Answered only once the run is stored, so a sender that hears nothing may send again.
        const started = yield* workflows
          .deliver({
            hookId: params.hookId,
            token: params.token,
            request: {
              method: request.method,
              headers,
              query: queryIndex === -1 ? "" : request.url.slice(queryIndex + 1),
              body: new TextDecoder().decode(body.value),
            },
            ...(relayDeliveryId ? { deliveryId: `relay:${relayDeliveryId}` } : {}),
          })
          .pipe(Effect.result);
        if (Result.isFailure(started)) {
          if (started.failure._tag === "WorkflowInputError") {
            return json(
              400,
              { error: "invalid_request", problem: started.failure.problem },
              "invalid",
            );
          }
          if (started.failure._tag === "WorkflowHookBusyError") {
            return json(429, { error: "rate_limited" }, "rate_limited", { "retry-after": "60" });
          }
          yield* Effect.logWarning("Workflow hook delivery failed", { hookId: params.hookId });
          return json(500, { error: "internal_error" }, "error");
        }
        return Option.isNone(started.success)
          ? json(404, { error: "hook_not_found" }, "not_found")
          : json(202, { runId: started.success.value.runId }, "accepted");
      }
      const result = yield* scheduledTasks
        .triggerWebhook({
          hookId: params.hookId,
          token: params.token,
          method: request.method,
          path: `${ScheduledTaskService.WEBHOOK_ROUTE_PREFIX}/${encodeURIComponent(params.hookId)}`,
          query: queryIndex === -1 ? "" : request.url.slice(queryIndex + 1),
          headers,
          body: body.value,
          bodyText: new TextDecoder().decode(body.value),
          ...(relayDeliveryId ? { relayDeliveryId } : {}),
          ...(relayReceivedAt ? { receivedAt: relayReceivedAt } : {}),
        })
        .pipe(
          Option.isSome(relayParent)
            ? (effect) =>
                effect.pipe(Effect.withParentSpan(relayParent.value), withRelayClientTracing)
            : (effect) => effect,
          Effect.catchCause((cause) =>
            Effect.logWarning("Webhook delivery failed").pipe(
              Effect.annotateLogs({ hookId: params.hookId }),
              Effect.andThen(Effect.logDebug("Webhook delivery failure cause", { cause })),
              Effect.as({ _tag: "error" as const }),
            ),
          ),
        );

      switch (result._tag) {
        case "accepted":
          return json(202, { deliveryId: result.deliveryId }, result.outcome);
        case "not_found":
          return json(404, { error: "hook_not_found" }, "not_found");
        case "rejected_signature":
          return json(401, { error: "invalid_signature" }, "rejected_signature");
        case "disabled":
          return json(409, { error: "hook_disabled" }, "disabled");
        case "blocked_by_policy":
          return json(403, { error: "blocked_by_policy" }, "blocked_by_policy");
        case "rate_limited":
          return json(429, { error: result.outcome }, result.outcome);
        case "expired":
          return json(410, { error: "delivery_too_old" }, "expired");
        case "error":
          return json(500, { error: "internal_error" }, "error");
      }
    });
    return handlers
      .handleRaw("webhookPost", handler)
      .handleRaw("webhookPut", handler)
      .handleRaw("webhookPatch", handler)
      .handleRaw("webhookGet", handler);
  }),
);
