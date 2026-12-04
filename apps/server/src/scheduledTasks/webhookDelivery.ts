import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as Workflows from "../workflows/Workflows.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

export interface WebhookDeliveryInput {
  readonly hookId: string;
  readonly token: string;
  readonly method: string;
  /** Without the leading `?`. */
  readonly query: string;
  /** Lower-cased names. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  /** Set for a request T3 Connect held, which may arrive more than once. */
  readonly relayDeliveryId?: string;
  readonly receivedAt?: string;
}

export interface WebhookDeliveryResult {
  readonly status: number;
  readonly body: Record<string, string>;
  readonly outcome: string;
  readonly headers?: Record<string, string>;
}

const result = (
  status: number,
  body: Record<string, string>,
  outcome: string,
  headers?: Record<string, string>,
): WebhookDeliveryResult => ({ status, body, outcome, ...(headers ? { headers } : {}) });

/** Runs a webhook request, from the HTTP route or held by T3 Connect, against its hook. */
export const make = Effect.gen(function* () {
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const workflows = yield* Workflows.Workflows;
  const managedPolicy = yield* ManagedPolicy.ManagedPolicy;

  return Effect.fnUntraced(function* (
    input: WebhookDeliveryInput,
  ): Effect.fn.Return<WebhookDeliveryResult> {
    if (input.hookId.startsWith(Workflows.HOOK_PREFIX)) {
      if (ManagedPolicy.deniedBy(managedPolicy, "webhookTasks") !== undefined) {
        return result(403, { error: "blocked_by_policy" }, "blocked_by_policy");
      }
      // Answered only once the run is stored, so a sender that hears nothing may send again.
      const started = yield* workflows
        .deliver({
          hookId: input.hookId,
          token: input.token,
          request: {
            method: input.method,
            headers: input.headers,
            query: input.query,
            body: new TextDecoder().decode(input.body),
          },
          ...(input.relayDeliveryId ? { deliveryId: `relay:${input.relayDeliveryId}` } : {}),
        })
        .pipe(Effect.result);
      if (Result.isFailure(started)) {
        if (started.failure._tag === "WorkflowInputError") {
          return result(
            400,
            { error: "invalid_request", problem: started.failure.problem },
            "invalid",
          );
        }
        if (started.failure._tag === "WorkflowHookBusyError") {
          return result(429, { error: "rate_limited" }, "rate_limited", { "retry-after": "60" });
        }
        yield* Effect.logWarning("Workflow hook delivery failed", { hookId: input.hookId });
        return result(500, { error: "internal_error" }, "error");
      }
      return Option.isNone(started.success)
        ? result(404, { error: "hook_not_found" }, "not_found")
        : result(202, { runId: started.success.value.runId }, "accepted");
    }
    const delivered = yield* scheduledTasks
      .triggerWebhook({
        hookId: input.hookId,
        token: input.token,
        method: input.method,
        path: `${ScheduledTaskService.WEBHOOK_ROUTE_PREFIX}/${encodeURIComponent(input.hookId)}`,
        query: input.query,
        headers: input.headers,
        body: input.body,
        bodyText: new TextDecoder().decode(input.body),
        ...(input.relayDeliveryId ? { relayDeliveryId: input.relayDeliveryId } : {}),
        ...(input.receivedAt ? { receivedAt: input.receivedAt } : {}),
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Webhook delivery failed").pipe(
            Effect.annotateLogs({ hookId: input.hookId }),
            Effect.andThen(Effect.logDebug("Webhook delivery failure cause", { cause })),
            Effect.as({ _tag: "error" as const }),
          ),
        ),
      );
    switch (delivered._tag) {
      case "accepted":
        return result(202, { deliveryId: delivered.deliveryId }, delivered.outcome);
      case "not_found":
        return result(404, { error: "hook_not_found" }, "not_found");
      case "rejected_signature":
        return result(401, { error: "invalid_signature" }, "rejected_signature");
      case "disabled":
        return result(409, { error: "hook_disabled" }, "disabled");
      case "blocked_by_policy":
        return result(403, { error: "blocked_by_policy" }, "blocked_by_policy");
      case "rate_limited":
        return result(429, { error: delivered.outcome }, delivered.outcome);
      case "expired":
        return result(410, { error: "delivery_too_old" }, "expired");
      case "error":
        return result(500, { error: "internal_error" }, "error");
    }
  });
});
