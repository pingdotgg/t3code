import type { JarvisCardState, PluginCard } from "@t3tools/contracts";

export type JarvisProposalCard = Extract<PluginCard, { kind: "jarvis.proposal" }>;

export type JarvisLocalState = {
  readonly pending: "confirm" | "cancel" | null;
  readonly heldCancel: boolean;
};

type JarvisCardView = "decide" | "queued" | "sending" | "receipt";

export function jarvisActionId(
  card: JarvisProposalCard,
  action: "confirm" | "cancel",
): string | null {
  return card.actions.find((candidate) => candidate.id.startsWith(`${action}:`))?.id ?? null;
}

function cancelling(local: JarvisLocalState): boolean {
  return local.heldCancel || local.pending === "cancel";
}

export function jarvisCardView(card: JarvisProposalCard, local: JarvisLocalState): JarvisCardView {
  const state = card.data.card.state;
  if (state === "executing") return "sending";
  if (state !== "proposed") return "receipt";
  if (cancelling(local)) return "receipt";
  return local.pending === "confirm" ? "queued" : "decide";
}

/** A failed or unknown outcome keeps its card open, since the owner still has to act on it. */
export function jarvisOutcomeNeedsFollowUp(card: JarvisProposalCard): boolean {
  const state = card.data.card.state;
  return state === "failed" || state === "ambiguous";
}

type JarvisReceiptTone = "success" | "destructive" | "warning" | "muted";

export type JarvisReceiptLabelKey =
  | "posted"
  | "delivered"
  | "failed"
  | "unknown"
  | "refused"
  | "let-go"
  | "expired";

export type JarvisReceipt = {
  readonly tone: JarvisReceiptTone;
  readonly statusLabelKey: JarvisReceiptLabelKey;
  readonly linkLabelKey: "view-thread" | "view" | null;
  readonly title: string;
  readonly source: string;
  readonly url: string | null;
  readonly time: string;
  readonly detail: string | null;
};

type SettledState = Exclude<JarvisCardState, "proposed" | "executing">;

function settledStatus(
  state: SettledState,
  kind: string,
): Pick<JarvisReceipt, "tone" | "statusLabelKey"> {
  switch (state) {
    case "succeeded":
      return {
        tone: "success",
        statusLabelKey: jarvisKindKey(kind) === "review-reply" ? "posted" : "delivered",
      };
    case "failed":
      return { tone: "destructive", statusLabelKey: "failed" };
    case "ambiguous":
      return { tone: "warning", statusLabelKey: "unknown" };
    case "refused":
      return { tone: "warning", statusLabelKey: "refused" };
    case "cancelled":
      return { tone: "muted", statusLabelKey: "let-go" };
    case "stale":
      return { tone: "muted", statusLabelKey: "expired" };
  }
}

function safeReceiptUrl(raw: string | null): string | null {
  if (raw === null) return null;
  try {
    const parsed = new URL(raw);
    const webProtocol = parsed.protocol === "http:" || parsed.protocol === "https:";
    return webProtocol && parsed.username === "" && parsed.password === "" ? parsed.href : null;
  } catch {
    return null;
  }
}

/** Null while the card still shows its decision or delivery. */
export function jarvisReceipt(
  card: JarvisProposalCard,
  local: JarvisLocalState,
): JarvisReceipt | null {
  if (jarvisCardView(card, local) !== "receipt") return null;
  const jarvis = card.data.card;
  const status =
    jarvis.state === "proposed" || jarvis.state === "executing"
      ? ({ tone: "muted", statusLabelKey: "let-go" } as const)
      : settledStatus(jarvis.state, jarvis.kind);
  const url = safeReceiptUrl(jarvis.outcome?.receiptUrl ?? null);
  return {
    ...status,
    linkLabelKey:
      url === null ? null : jarvisKindKey(jarvis.kind) === "review-reply" ? "view-thread" : "view",
    title: jarvis.title,
    source: jarvis.source,
    url,
    time: jarvis.settledAt ?? jarvis.decidedAt ?? jarvis.proposedAt,
    detail: jarvis.outcome?.detail ?? null,
  };
}

export function suggestedOptionIndex(card: JarvisProposalCard): number | null {
  const index = card.data.card.options.findIndex((option) => option.suggested);
  return index < 0 ? null : index;
}

function proposedBefore(a: JarvisProposalCard, b: JarvisProposalCard): boolean {
  const aAt = Date.parse(a.data.card.proposedAt);
  const bAt = Date.parse(b.data.card.proposedAt);
  if (aAt !== bAt) return aAt < bAt;
  return a.id < b.id;
}

/** Only the oldest proposed Jarvis card draws its Confirm as the primary button. */
export function isLeadProposal(
  card: JarvisProposalCard,
  cards: ReadonlyArray<PluginCard>,
): boolean {
  if (card.data.card.state !== "proposed") return false;
  return !cards.some(
    (other) =>
      other.kind === "jarvis.proposal" &&
      other.id !== card.id &&
      other.data.card.state === "proposed" &&
      proposedBefore(other, card),
  );
}

export type JarvisKindKey =
  | "review-reply"
  | "reply"
  | "continue"
  | "stop"
  | "jump"
  | "retry-pipeline"
  | "fallback";

const KNOWN_KINDS: ReadonlySet<string> = new Set<JarvisKindKey>([
  "review-reply",
  "reply",
  "continue",
  "stop",
  "jump",
  "retry-pipeline",
]);

/** The card's kind is display only, so an unknown kind falls back rather than failing. */
export function jarvisKindKey(kind: string): JarvisKindKey {
  return KNOWN_KINDS.has(kind) ? (kind as JarvisKindKey) : "fallback";
}

export function jarvisPrimaryKey(kind: string): "post-reply" | "send-answer" | "retry" | "confirm" {
  switch (jarvisKindKey(kind)) {
    case "review-reply":
      return "post-reply";
    case "reply":
      return "send-answer";
    case "retry-pipeline":
      return "retry";
    default:
      return "confirm";
  }
}

/** A review reply is prose the owner reads; every other effect is what runs. */
export function jarvisEffectKey(kind: string): "your-reply" | "what-runs" {
  return jarvisKindKey(kind) === "review-reply" ? "your-reply" : "what-runs";
}
