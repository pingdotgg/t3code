import type {
  ScheduledTaskWebhookDelivery,
  ScheduledTaskWebhookDeliverySummary,
} from "@t3tools/contracts/scheduledTask";
import { type M, mSource, msg, type Msg, part, plural } from "gt-i18n";

import { formatRelativeTimeLabel } from "./relativeTime.ts";

const WEBHOOK_DELIVERY_LABELS: Record<string, string | Msg> = {
  dispatch_failed: msg("Run failed"),
  duplicate: msg({ context: "webhook delivery outcome" })`Duplicate`,
  coalesced: msg("Coalesced"),
  filtered: msg({ context: "webhook delivery outcome" })`Filtered`,
  rejected_signature: msg("Bad signature"),
  disabled: msg("Task paused"),
  rate_limited: msg("Rate limited"),
  expired: msg("Too old"),
};

export function webhookDeliveryLabel(
  delivery: {
    readonly outcome: string;
    readonly pendingWindow?: boolean | undefined;
  },
  resolve: M = mSource,
) {
  if (delivery.outcome === "accepted") {
    return delivery.pendingWindow
      ? resolve(msg("Opened window"))
      : resolve(msg({ context: "webhook delivery outcome" })`Ran`);
  }
  const label = WEBHOOK_DELIVERY_LABELS[delivery.outcome];
  return label ? resolve(label) : delivery.outcome.replaceAll("_", " ");
}

/** A request that should have started a run but could not. */
export const webhookDeliveryFailed = (delivery: { readonly outcome: string }): boolean =>
  delivery.outcome === "dispatch_failed" || delivery.outcome === "rejected_signature";

/** The line under a delivery's outcome, such as "POST · 2m ago". */
export function webhookDeliveryLine(
  delivery: Pick<ScheduledTaskWebhookDeliverySummary, "method" | "receivedAt" | "missingFields">,
  nowMs: number,
  resolve: M,
): string {
  const count = delivery.missingFields.length;
  return [
    delivery.method,
    formatRelativeTimeLabel(delivery.receivedAt, resolve, nowMs),
    ...(count === 0
      ? []
      : [
          resolve(
            msg`${plural(
              { count },
              {
                one: part`${{ count }} empty placeholder`,
                other: part`${{ count }} empty placeholders`,
              },
            )}`,
          ),
        ]),
  ].join(" · ");
}

export interface WebhookDeliveryBlock {
  readonly id: string;
  readonly title: string;
  readonly text: string;
}

/** What the prompt's block is called. Without a run, or when it failed to start, none was sent. */
export function webhookPromptTitle(
  delivery: Pick<ScheduledTaskWebhookDelivery, "outcome" | "pendingWindow" | "renderedPrompt">,
): string {
  if (delivery.pendingWindow) return msg("Scheduled run");
  return delivery.outcome === "dispatch_failed" || delivery.renderedPrompt === null
    ? msg("Prompt")
    : msg("Prompt sent to the agent");
}

/** Everything the server kept about one request, in reading order. */
export function webhookDeliveryBlocks(
  delivery: ScheduledTaskWebhookDelivery,
  resolve: M,
): ReadonlyArray<WebhookDeliveryBlock> {
  const block = (id: string, title: string | Msg, text: string): WebhookDeliveryBlock => ({
    id,
    title: resolve(title),
    text,
  });
  return [
    ...(delivery.error ? [block("error", msg("Reason"), delivery.error)] : []),
    block(
      "prompt",
      webhookPromptTitle(delivery),
      delivery.renderedPrompt ??
        resolve(
          delivery.pendingWindow
            ? msg("Run scheduled when the window closes; no run started yet.")
            : msg("No run was started for this request."),
        ),
    ),
    ...(delivery.missingFields.length > 0
      ? [block("missing", msg("Empty placeholders"), delivery.missingFields.join("\n"))]
      : []),
    block(
      "headers",
      msg("Headers"),
      Object.entries(delivery.headers)
        .map(([name, value]) => `${name}: ${value}`)
        .join("\n"),
    ),
    ...(delivery.query ? [block("query", msg("Query"), delivery.query)] : []),
    block(
      "body",
      delivery.bodyTruncated ? msg("Body (truncated)") : msg("Body"),
      delivery.body || resolve(msg("(empty)")),
    ),
  ];
}
