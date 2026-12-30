/**
 * Inbound `<base-layer-messages>` XML envelope with sender, id, timestamp, and reversible escaping
 * so agents always know who wrote to them and can spot duplicate redeliveries.
 */

export const ENVELOPE_TAG = "base-layer-messages";
export const MESSAGE_TAG = "message";

export interface EnvelopeMessage {
  id: string;
  /** The sender's current address (`master`, `my-project`, `my-project/tests`). */
  from: string;
  sent: string | Date;
  body: string;
  /** Optional link to an earlier message, like an email thread. */
  reply_to?: string | null;
}

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function unescapeAttribute(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

const TAG_NAMES = `(?:${MESSAGE_TAG}|${ENVELOPE_TAG})\\b`;
const BODY_TAG = new RegExp(`<(?=/?${TAG_NAMES})`, "gi");
const BODY_ESCAPED_AMP = new RegExp(`&(?=(?:amp;)*lt;/?${TAG_NAMES})`, "gi");
const BODY_UNESCAPE_TAG = new RegExp(`&lt;(?=/?${TAG_NAMES})`, "gi");
const BODY_UNESCAPE_AMP = new RegExp(`&amp;(?=(?:amp;)*lt;/?${TAG_NAMES})`, "gi");

/**
 * Escapes only what could forge envelope structure: an opening or closing `message` or
 * `base-layer-messages` tag. Full XML escaping would turn every `<`, `>` and `&&` in code and
 * shell snippets into entities, which models then copy back verbatim. The `&` rule keeps the
 * escaping reversible when a body already contains the escaped text.
 */
export function escapeBody(body: string): string {
  return body.replace(BODY_ESCAPED_AMP, "&amp;").replace(BODY_TAG, "&lt;");
}

export function unescapeBody(body: string): string {
  return body.replace(BODY_UNESCAPE_TAG, "<").replace(BODY_UNESCAPE_AMP, "&");
}

function formatSent(sent: string | Date): string {
  // Second precision; milliseconds are noise to a model.
  return typeof sent === "string" ? sent : sent.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Renders a batch of messages, in the given order, as the text an agent receives. */
export function renderMessages(messages: readonly EnvelopeMessage[]): string {
  if (messages.length === 0) throw new Error("renderMessages needs at least one message");
  const parts = [`<${ENVELOPE_TAG}>`];
  for (const m of messages) {
    let attrs = `id="${escapeAttribute(m.id)}" from="${escapeAttribute(m.from)}" sent="${escapeAttribute(formatSent(m.sent))}"`;
    if (m.reply_to) attrs += ` reply-to="${escapeAttribute(m.reply_to)}"`;
    parts.push(`<${MESSAGE_TAG} ${attrs}>`, escapeBody(m.body), `</${MESSAGE_TAG}>`);
  }
  parts.push(`</${ENVELOPE_TAG}>`);
  return parts.join("\n");
}

export interface ParsedEnvelopeMessage {
  id: string;
  from: string;
  sent: string;
  body: string;
  reply_to: string | null;
}

const ENVELOPE_RE = new RegExp(`<${ENVELOPE_TAG}>\\n([\\s\\S]*?)\\n</${ENVELOPE_TAG}>`, "g");
const MESSAGE_RE = new RegExp(`<${MESSAGE_TAG} ([^>]*)>\\n([\\s\\S]*?)\\n</${MESSAGE_TAG}>`, "g");
const ATTR_RE = /([a-z-]+)="([^"]*)"/g;

/**
 * Extracts the messages from any envelopes in `text`, in order. The inverse of
 * {@link renderMessages}; used by test doubles and by tools that show a chat's history.
 */
export function parseMessages(text: string): ParsedEnvelopeMessage[] {
  const out: ParsedEnvelopeMessage[] = [];
  for (const envelope of text.matchAll(ENVELOPE_RE)) {
    for (const m of (envelope[1] ?? "").matchAll(MESSAGE_RE)) {
      const attrs: Record<string, string> = {};
      for (const a of (m[1] ?? "").matchAll(ATTR_RE)) {
        attrs[a[1] ?? ""] = unescapeAttribute(a[2] ?? "");
      }
      out.push({
        id: attrs.id ?? "",
        from: attrs.from ?? "",
        sent: attrs.sent ?? "",
        body: unescapeBody(m[2] ?? ""),
        reply_to: attrs["reply-to"] ?? null,
      });
    }
  }
  return out;
}
