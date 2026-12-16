import type { ThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts";

export type BotTurnItemRow = {
  readonly item:
    | Pick<
        Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>,
        "id" | "type" | "inputIntent"
      >
    | Pick<
        Extract<OrchestrationV2TurnItem, { readonly type: "assistant_message" }>,
        "id" | "type" | "text"
      >
    | Pick<Extract<OrchestrationV2TurnItem, { readonly type: "reasoning" }>, "id" | "type" | "text">
    | Pick<
        Extract<OrchestrationV2TurnItem, { readonly type: "proposed_plan" }>,
        "id" | "type" | "markdown"
      >
    | Pick<Extract<OrchestrationV2TurnItem, { readonly type: "notification" }>, "id" | "type">
    | {
        readonly id: string;
        readonly type: Exclude<
          OrchestrationV2TurnItem["type"],
          "user_message" | "assistant_message" | "reasoning" | "proposed_plan" | "notification"
        >;
      };
};

function isResponseBoundary(item: BotTurnItemRow["item"]): boolean {
  if (item.type === "notification") return true;
  if (item.type !== "user_message") return false;
  return item.inputIntent !== "steer" && item.inputIntent !== "promoted_queued_to_steer";
}

function cleanMarkdownLine(line: string): string {
  let text = line.trim();
  if (text.length === 0) return "";
  text = text.replace(/^(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/, "");
  text = text.replace(/!?\[([^\]]+)\]\([^)]*\)/g, "$1");
  text = text.replace(/[`*_~]+/g, "");
  return text.replace(/\s+/g, " ").trim();
}

function isDecorativeMarkdownLine(line: string): boolean {
  return /^[-*_]{3,}$/.test(line) || /^\|?[\s:-]+\|[\s|:-]*$/.test(line);
}

function isHeadingLine(line: string): boolean {
  const trimmed = line.trim();
  return /^#{1,6}\s+\S/.test(trimmed) || /^\*\*[^*]+\*\*$/.test(trimmed);
}

/**
 * Extracts one readable prose line from agent-authored Markdown while skipping fenced code blocks,
 * so the compact capsule shows what the agent is saying rather than raw commands or syntax noise.
 */
export function formatAgentTextSnippet(
  rawText: string,
  kind: "assistant" | "reasoning",
): string | null {
  const lines = rawText.split(/\r?\n/);
  let inCodeFence = false;
  const proseLines: string[] = [];
  let latestHeading: string | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence || trimmed.length === 0 || isDecorativeMarkdownLine(trimmed)) continue;

    const cleaned = cleanMarkdownLine(trimmed);
    if (cleaned.length === 0) continue;

    if (kind === "reasoning" && isHeadingLine(trimmed)) {
      latestHeading = cleaned;
    }
    proseLines.push(cleaned);
  }

  if (kind === "reasoning" && latestHeading !== null) return latestHeading;
  if (proseLines.length === 0) return null;

  const last = proseLines.at(-1)!;
  // Avoid flashing a 1–3 char token right after a newline while an earlier prose line exists.
  if (last.length < 4 && proseLines.length > 1) {
    return proseLines.at(-2)!;
  }
  return last;
}

/** Finds the latest assistant message in the active turn so live text deltas can be subscribed to. */
export function findLatestActiveAssistantItemId(
  turnItems: ReadonlyArray<BotTurnItemRow>,
): string | undefined {
  for (let index = turnItems.length - 1; index >= 0; index -= 1) {
    const item = turnItems[index]!.item;
    if (isResponseBoundary(item)) return undefined;
    if (item.type === "assistant_message") return item.id;
  }
  return undefined;
}

/**
 * Resolves the latest agent-authored text in the current turn (assistant message, reasoning, or
 * proposed plan), ignoring CLI commands and other tool calls.
 */
export function resolveBotAgentText(
  turnItems: ReadonlyArray<BotTurnItemRow>,
  liveAssistantItemId: string | undefined,
  liveAssistantText: string | null,
): { readonly text: string | null; readonly hasReasoning: boolean } {
  let hasReasoning = false;
  let resolved: string | null = null;

  for (let index = turnItems.length - 1; index >= 0; index -= 1) {
    const item = turnItems[index]!.item;
    if (isResponseBoundary(item)) break;

    if (item.type === "reasoning") {
      hasReasoning = true;
      if (resolved === null) {
        resolved = formatAgentTextSnippet(item.text, "reasoning");
      }
      continue;
    }
    if (resolved !== null) continue;

    if (item.type === "assistant_message") {
      const source =
        item.id === liveAssistantItemId && liveAssistantText !== null
          ? liveAssistantText
          : item.text;
      resolved = formatAgentTextSnippet(source, "assistant");
      continue;
    }
    if (item.type === "proposed_plan") {
      resolved = formatAgentTextSnippet(item.markdown, "assistant");
    }
  }

  return { text: resolved, hasReasoning };
}

export interface BotCapsuleTone {
  readonly ringClass: string;
  readonly auraClass: string | null;
  readonly pingClass: string | null;
}

export function resolveBotCapsuleTone(input: {
  readonly status: ThreadListStatus;
  readonly dotClass: string;
}): BotCapsuleTone {
  switch (input.status) {
    case "working":
    case "preparing":
      return {
        ringClass: "ring-info/30",
        auraClass: "ring-info/55",
        pingClass: "bg-info/75",
      };
    case "approval":
      return {
        ringClass: "ring-warning/35",
        auraClass: "ring-warning/60",
        pingClass: "bg-warning/75",
      };
    case "input":
      return {
        ringClass: "ring-primary/35",
        auraClass: "ring-primary/60",
        pingClass: "bg-primary/75",
      };
    case "request":
      return {
        ringClass: "ring-guest/35",
        auraClass: "ring-guest/60",
        pingClass: "bg-guest/75",
      };
    case "failed":
    case "limited":
      return {
        ringClass: "ring-error/40",
        auraClass: null,
        pingClass: null,
      };
    case "ready":
      if (input.dotClass.includes("emerald")) {
        return {
          ringClass: "ring-success/40",
          auraClass: null,
          pingClass: null,
        };
      }
      if (input.dotClass.includes("violet")) {
        return {
          ringClass: "ring-primary/40",
          auraClass: null,
          pingClass: null,
        };
      }
      return {
        ringClass: "ring-border",
        auraClass: null,
        pingClass: null,
      };
    default:
      return {
        ringClass: "ring-border",
        auraClass: null,
        pingClass: null,
      };
  }
}
