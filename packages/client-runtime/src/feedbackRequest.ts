import { mFallback, msg, plural, part as gtPart, select } from "gt-i18n";
import type { M } from "gt-i18n";
import type {
  AgentFeedbackPreview,
  ManagedPolicySummary,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";

export type FeedbackRequestItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "feedback_request" }
>;

export type FeedbackRequestDisplay =
  | { readonly kind: "pending" }
  /** Inherited by a fork: only the thread that asked can answer it. */
  | { readonly kind: "pending-elsewhere"; readonly label: string }
  | { readonly kind: "answered"; readonly outcome: "sent" | "not-sent"; readonly label: string };

export function feedbackRequestDisplay(
  item: Pick<FeedbackRequestItem, "feedbackStatus">,
  visibility: "local" | "inherited" | "synthetic",
  resolve: M = mFallback,
): FeedbackRequestDisplay {
  switch (item.feedbackStatus) {
    case "pending":
      return visibility === "local"
        ? { kind: "pending" }
        : { kind: "pending-elsewhere", label: resolve(msg("Waiting in the original thread")) };
    case "sent":
      return { kind: "answered", outcome: "sent", label: resolve(msg("Sent")) };
    case "declined":
      return { kind: "answered", outcome: "not-sent", label: resolve(msg("Not sent")) };
    case "cancelled":
      return {
        kind: "answered",
        outcome: "not-sent",
        label: resolve(msg("Closed without sending")),
      };
  }
}

/** Exactly what Send sends: the outline, or with the conversation included, its text too. */
export function feedbackCardPreview(
  item: Pick<FeedbackRequestItem, "preview" | "conversationTrace">,
  includeConversation: boolean,
): AgentFeedbackPreview {
  return includeConversation && item.conversationTrace !== undefined
    ? { ...item.preview, trace: item.conversationTrace }
    : item.preview;
}

const KIND_LABELS: Record<AgentFeedbackPreview["kind"], string> = {
  bug: msg("Bug"),
  confusing: msg("Confusing"),
  missing_capability: msg("Missing capability"),
  wrong_docs: msg("Wrong docs"),
  other: msg("Other"),
};

/** The report's fields in reading order, the empty workaround left out. */
export function feedbackPreviewFields(
  preview: AgentFeedbackPreview,
  resolve: M = mFallback,
): ReadonlyArray<{ readonly label: string; readonly value: string }> {
  return [
    { label: resolve(msg("Kind")), value: resolve(KIND_LABELS[preview.kind]) },
    {
      label: resolve(msg({ context: "feedback report field: its subject" })`About`),
      value: preview.subject,
    },
    { label: resolve(msg("Expected")), value: preview.expected },
    { label: resolve(msg("Happened")), value: preview.actual },
    { label: resolve(msg("Did instead")), value: preview.workaround },
  ].filter((field) => field.value !== "");
}

const seconds = (ms: number) => `${(ms / 1_000).toFixed(ms < 10_000 ? 1 : 0)} s`;

/** One line per outline entry, plus the message text that goes with it. */
export function feedbackTraceLines(
  trace: NonNullable<AgentFeedbackPreview["trace"]>,
  resolve: M = mFallback,
): ReadonlyArray<{ readonly key: string; readonly line: string; readonly text?: string }> {
  return trace.entries.map((entry, index) => {
    const what =
      entry.type === "tool"
        ? [
            entry.tool ?? "tool",
            entry.outcome,
            entry.durationMs === undefined ? undefined : seconds(entry.durationMs),
          ]
            .filter((part) => part !== undefined)
            .join(" · ")
        : resolve(
            msg`${plural(
              { count: entry.length ?? 0 },
              {
                one: gtPart`${{ speaker: resolve(entry.type === "user" ? msg("You") : msg("Agent")) }} · ${{ count: entry.length ?? 0 }} character`,
                other: gtPart`${{ speaker: resolve(entry.type === "user" ? msg("You") : msg("Agent")) }} · ${{ count: entry.length ?? 0 }} characters`,
              },
            )}`,
          );
    return {
      key: `${index}`,
      line: resolve(msg`Turn ${{ turn: entry.turn }} · ${{ what }}`),
      ...(entry.text === undefined ? {} : { text: entry.text }),
    };
  });
}

type Trace = NonNullable<AgentFeedbackPreview["trace"]>;

// Counted back to the oldest turn with text, so a newer turn without any is still inside it.
const textSpan = (trace: Trace) => {
  const withText = trace.entries.filter((entry) => entry.text !== undefined);
  return withText.length === 0
    ? 0
    : trace.turns - Math.min(...withText.map((entry) => entry.turn)) + 1;
};

/** What the outline holds, in one line. */
export function feedbackTraceSummary(trace: Trace, resolve: M = mFallback): string {
  const { turns } = trace;
  const textTurns = textSpan(trace);
  return resolve(
    msg`Outline of ${plural(
      { turns },
      { one: gtPart`${{ turns }} recent turn`, other: gtPart`${{ turns }} recent turns` },
    )}, ${plural(
      { textTurns },
      {
        "=0": "no message text",
        one: "message text of the last turn",
        other: gtPart`message text of the last ${{ textTurns }} turns`,
      },
    )}${select(
      { truncated: trace.truncated ? "yes" : "no" },
      {
        yes: ", shortened to fit",
        other: "",
      },
    )}`,
  );
}

/** What the conversation switch adds: the text of the turns the agent said the problem spans. */
export function feedbackConversationHint(trace: Trace, resolve: M = mFallback): string {
  const textTurns = textSpan(trace);
  return resolve(
    msg`Adds the text of your messages and the agent's replies in the last ${plural(
      { textTurns },
      { one: "turn", other: gtPart`${{ textTurns }} turns` },
    )}.`,
  );
}

/** True when a managed policy disables telemetry on this machine. */
export function isManagedTelemetryDisabled(
  config: { readonly managedPolicy?: ManagedPolicySummary | undefined } | null | undefined,
): boolean {
  return config?.managedPolicy?.limits?.telemetry === false;
}

/** Notice shown on a pending feedback card when a managed policy turns telemetry off. */
export function feedbackTelemetryDisabledNotice(
  config: { readonly managedPolicy?: ManagedPolicySummary | undefined } | null | undefined,
  resolve: M = mFallback,
): string | undefined {
  const policy = config?.managedPolicy;
  return policy?.limits?.telemetry === false
    ? resolve(
        msg`${{ organization: policy.organization }} turned off telemetry on this machine, so this report cannot be sent to the T3 team.`,
      )
    : undefined;
}

/** The server's own message for a failed answer, else a generic one. */
export function feedbackRequestFailureMessage(failure: unknown, resolve: M = mFallback): string {
  return typeof failure === "object" &&
    failure !== null &&
    "_tag" in failure &&
    failure._tag === "AgentFeedbackRequestError" &&
    "message" in failure &&
    typeof failure.message === "string"
    ? failure.message
    : resolve(msg("Could not send your answer. Try again."));
}
