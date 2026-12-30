import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";

import { extendsPrefix } from "./assistantStreaming.ts";

/**
 * Identifies one append-only text. Every payload with the same source holds a prefix of that text,
 * so the longer of two such payloads extends the shorter. A rewrite gets a new source.
 */
export interface StreamingTextSource {
  // How much of the text has been sized so far.
  sizedLength: number;
  sizedBytes: number;
}

interface TextLink {
  readonly text: string;
  previous: TextLink | undefined;
  source: StreamingTextSource | undefined;
}

// Keyed by payload, so subscribers share it and neither storage nor the wire carries it.
const links = new WeakMap<object, TextLink>();

/** Compares a payload with the one published before it the first time a subscriber asks. */
export function streamingTextSource(payload: object): StreamingTextSource | undefined {
  const link = links.get(payload);
  if (link === undefined) return undefined;
  if (link.source === undefined) {
    const { previous } = link;
    link.source =
      previous !== undefined && extendsPrefix(link.text, previous.text)
        ? (previous.source ??= { sizedLength: 0, sizedBytes: 2 })
        : { sizedLength: 0, sizedBytes: 2 };
    link.previous = undefined;
  }
  return link.source;
}

function streamedText({ type, payload }: OrchestrationV2DomainEvent) {
  switch (type) {
    case "message.updated":
      return { id: payload.id, text: payload.text, growing: payload.streaming };
    case "turn-item.updated":
      return payload.type === "assistant_message" || payload.type === "reasoning"
        ? { id: payload.id, text: payload.text, growing: payload.streaming }
        : payload.type === "proposed_plan"
          ? { id: payload.id, text: payload.markdown, growing: payload.streaming }
          : undefined;
    case "plan.updated":
      return payload.kind === "proposed_plan"
        ? {
            id: payload.id,
            text: payload.markdown,
            growing: payload.status === "draft" || payload.status === "active",
          }
        : undefined;
    default:
      return undefined;
  }
}

const MAX_GROWING_TEXTS = 32;

/** Links each published text to the version before it, leaving the comparison to a subscriber. */
export function makeStreamingTextLinker() {
  const latest = new Map<string, TextLink>();
  return (event: OrchestrationV2DomainEvent) => {
    const streamed = streamedText(event);
    if (streamed === undefined) return;
    const key = `${event.type}:${streamed.id}`;
    const previous = latest.get(key);
    latest.delete(key);
    if (previous === undefined && !streamed.growing) return;
    // A subscriber that sends no deltas may never resolve a link; a chain would keep every version.
    if (previous !== undefined) previous.previous = undefined;
    const link: TextLink = { text: streamed.text, previous, source: undefined };
    links.set(event.payload, link);
    if (!streamed.growing) return;
    latest.set(key, link);
    if (latest.size > MAX_GROWING_TEXTS) latest.delete(latest.keys().next().value!);
  };
}
