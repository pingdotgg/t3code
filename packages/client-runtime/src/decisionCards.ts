/**
 * Opt-in conversational decision cards inside finished assistant messages.
 * Cards are parsed from neutral `<!-- simplycode:decision ... -->` markers and
 * resolved against already-loaded thread messages only: no fetching, and they
 * never grant tool permissions - a card choice is just a normal user reply.
 */
import type { ThreadLinkedPullRequest } from "@t3tools/contracts";

export interface DecisionCardOption {
  readonly id: string;
  readonly label: string;
  /** Text sent when chosen; card reply format embeds `[card:<cardId>]` for unambiguous resolution. */
  readonly replyText: string;
  readonly tone?: "default" | "positive" | "destructive";
}

export interface ParsedDecisionCard {
  readonly id: string;
  readonly kind: "decision" | "pr-review";
  readonly title: string;
  readonly body: string | null;
  readonly options: ReadonlyArray<DecisionCardOption>;
  readonly allowFreeform: boolean;
  readonly pullRequestNumber?: number;
  readonly pullRequestHeadSha?: string;
}

export interface AssistantCardExtraction {
  readonly hasCards: boolean;
  /** Exact same string reference as input when `hasCards === false`. */
  readonly cleanText: string;
  readonly cards: ReadonlyArray<ParsedDecisionCard>;
}

export interface DecisionCardThreadMessage {
  readonly id: string;
  readonly role: "assistant" | "user";
  readonly text: string;
  readonly streaming?: boolean;
  readonly createdAt?: string;
}

export type DecisionCardResolutionState =
  | { readonly status: "open" }
  | { readonly status: "unknown-truncated" }
  | {
      readonly status: "answered";
      readonly optionId: string | null;
      readonly replyText: string;
      readonly userMessageId: string;
    }
  | {
      readonly status: "rejected";
      readonly optionId: string | null;
      readonly replyText: string;
      readonly userMessageId: string;
    }
  | { readonly status: "closed"; readonly reason: string | null }
  | { readonly status: "superseded"; readonly byMessageId: string };

export interface ResolvedDecisionCard {
  readonly card: ParsedDecisionCard;
  readonly messageId: string;
  readonly resolution: DecisionCardResolutionState;
  readonly matchedPullRequest: ThreadLinkedPullRequest | null;
}

const OPEN_MARKER = "<!-- simplycode:decision";
const CLOSE_MARKER = "<!-- simplycode:decision-close";
const MARKER_END = "-->";
const ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;
const MAX_TITLE = 200;
const MAX_BODY = 2000;

/**
 * Masks regions where markers must never match: fenced code blocks, inline
 * code spans, and blockquote lines. Masked characters become spaces so marker
 * positions outside those regions stay intact.
 */
function maskNonMarkerRegions(text: string): string {
  const chars = text.split("");
  const lines = text.split("\n");
  let offset = 0;
  let inFence = false;
  let fenceChar = "`";
  let fenceLen = 0;
  for (const line of lines) {
    const fence = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (inFence) {
      const closing = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
      maskRange(chars, offset, line.length);
      if (
        closing !== null &&
        closing[1] !== undefined &&
        closing[1][0] === fenceChar &&
        closing[1].length >= fenceLen
      ) {
        inFence = false;
      }
    } else if (fence !== null) {
      inFence = true;
      fenceChar = fence[1]![0]!;
      fenceLen = fence[1]!.length;
      maskRange(chars, offset, line.length);
    } else if (/^ {0,3}>/.test(line)) {
      maskRange(chars, offset, line.length);
    }
    offset += line.length + 1;
  }
  // inline code spans outside fences
  const masked = chars.join("");
  const out = masked.split("");
  for (const match of masked.matchAll(/`[^`\n]+`/g)) {
    const start = match.index ?? 0;
    for (let i = start; i < start + match[0].length; i += 1) {
      out[i] = " ";
    }
  }
  return out.join("");
}

function maskRange(chars: string[], start: number, length: number): void {
  for (let i = start; i < start + length; i += 1) {
    if (chars[i] !== "\n") chars[i] = " ";
  }
}

interface RawMarker {
  readonly index: number;
  readonly endIndex: number;
  readonly isClose: boolean;
  readonly jsonText: string;
}

function scanMarkers(masked: string): RawMarker[] {
  const markers: RawMarker[] = [];
  let index = 0;
  while (index < masked.length) {
    const openIdx = masked.indexOf(OPEN_MARKER, index);
    const closeIdx = masked.indexOf(CLOSE_MARKER, index);
    let next = -1;
    let isClose = false;
    let prefixLen = 0;
    if (closeIdx !== -1 && (openIdx === -1 || closeIdx <= openIdx)) {
      next = closeIdx;
      isClose = true;
      prefixLen = CLOSE_MARKER.length;
    } else if (openIdx !== -1) {
      next = openIdx;
      isClose = false;
      prefixLen = OPEN_MARKER.length;
    }
    if (next === -1) break;
    const end = masked.indexOf(MARKER_END, next + prefixLen);
    if (end === -1) break;
    markers.push({
      index: next,
      endIndex: end + MARKER_END.length,
      isClose,
      jsonText: masked.slice(next + prefixLen, end).trim(),
    });
    index = end + MARKER_END.length;
  }
  return markers;
}

function parseOptions(raw: unknown): ReadonlyArray<DecisionCardOption> | null {
  if (raw === undefined) {
    return [
      // oxlint-disable-next-line t3code/no-untranslated-copy -- protocol fallback labels; agents may override with localized options
      { id: "approve", label: "Approve", replyText: "Approve", tone: "positive" },
      // oxlint-disable-next-line t3code/no-untranslated-copy -- protocol fallback labels; agents may override with localized options
      { id: "deny", label: "Deny", replyText: "Deny", tone: "destructive" },
    ];
  }
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const options: DecisionCardOption[] = [];
  let counter = 0;
  for (const entry of raw) {
    counter += 1;
    if (typeof entry === "string") {
      if (entry.trim() === "") return null;
      options.push({ id: `option-${counter}`, label: entry, replyText: entry });
      continue;
    }
    if (typeof entry !== "object" || entry === null) return null;
    const record = entry as Record<string, unknown>;
    if (typeof record.label !== "string" || record.label.trim() === "") return null;
    const tone = record.tone;
    if (tone !== undefined && tone !== "default" && tone !== "positive" && tone !== "destructive") {
      return null;
    }
    options.push({
      id:
        typeof record.id === "string" && ID_PATTERN.test(record.id)
          ? record.id
          : `option-${counter}`,
      label: record.label,
      replyText:
        typeof record.reply === "string" && record.reply.trim() !== ""
          ? record.reply
          : record.label,
      ...(tone !== undefined ? { tone } : {}),
    });
  }
  return options;
}

function parseOpenCard(jsonText: string): ParsedDecisionCard | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  if (typeof record.id !== "string" || !ID_PATTERN.test(record.id)) return null;
  if (
    typeof record.title !== "string" ||
    record.title.trim() === "" ||
    record.title.length > MAX_TITLE
  ) {
    return null;
  }
  if (
    record.body !== undefined &&
    (typeof record.body !== "string" || record.body.length > MAX_BODY)
  ) {
    return null;
  }
  const kind = record.kind === undefined ? "decision" : record.kind;
  if (kind !== "decision" && kind !== "pr-review") return null;
  if (record.allowFreeform !== undefined && typeof record.allowFreeform !== "boolean") return null;
  const options = parseOptions(record.options);
  if (options === null) return null;
  const prNumber = record.pullRequestNumber;
  const card: ParsedDecisionCard = {
    id: record.id,
    kind,
    title: record.title,
    body: typeof record.body === "string" ? record.body : null,
    options,
    allowFreeform: record.allowFreeform === true,
    ...(typeof prNumber === "number" && Number.isInteger(prNumber) && prNumber > 0
      ? { pullRequestNumber: prNumber }
      : {}),
    ...(typeof record.pullRequestHeadSha === "string"
      ? { pullRequestHeadSha: record.pullRequestHeadSha }
      : {}),
  };
  return card;
}

function parseCloseMarker(jsonText: string): { id: string; reason: string | null } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  if (typeof record.id !== "string" || !ID_PATTERN.test(record.id)) return null;
  return {
    id: record.id,
    reason: typeof record.reason === "string" ? record.reason : null,
  };
}

export function extractAssistantMessageDecisionCards(text: string): AssistantCardExtraction {
  const masked = maskNonMarkerRegions(text);
  const markers = scanMarkers(masked);
  const cards: ParsedDecisionCard[] = [];
  const seen = new Map<string, number>();
  const stripRanges: Array<readonly [number, number]> = [];
  for (const marker of markers) {
    if (marker.isClose) {
      const close = parseCloseMarker(marker.jsonText);
      if (close !== null) stripRanges.push([marker.index, marker.endIndex]);
      continue;
    }
    const card = parseOpenCard(marker.jsonText);
    if (card === null) continue;
    stripRanges.push([marker.index, marker.endIndex]);
    // duplicate id inside the same message keeps the last valid definition
    if (seen.has(card.id)) {
      cards[seen.get(card.id)!] = card;
    } else {
      seen.set(card.id, cards.length);
      cards.push(card);
    }
  }
  if (cards.length === 0) {
    return { hasCards: false, cleanText: text, cards: [] };
  }
  let clean = "";
  let cursor = 0;
  for (const [start, end] of stripRanges) {
    clean += text.slice(cursor, start);
    cursor = end;
  }
  clean += text.slice(cursor);
  return { hasCards: true, cleanText: clean, cards };
}

export function formatDecisionCardReply(cardId: string, labelOrText: string): string {
  return `[card:${cardId}] ${labelOrText}`;
}

const CARD_TAG_PATTERN = /\[card:([A-Za-z0-9._:-]{1,64})\]/;

export function resolveThreadDecisionCards(input: {
  readonly messages: ReadonlyArray<DecisionCardThreadMessage>;
  readonly historyTruncated?: boolean;
  readonly pullRequests?: ReadonlyArray<ThreadLinkedPullRequest>;
}): ReadonlyMap<string, ReadonlyArray<ResolvedDecisionCard>> {
  const result = new Map<string, ResolvedDecisionCard[]>();
  interface Tracked {
    readonly card: ParsedDecisionCard;
    readonly messageId: string;
    readonly messageIndex: number;
    resolution: DecisionCardResolutionState;
  }
  const open: Tracked[] = [];

  const register = (tracked: Tracked) => {
    const list = result.get(tracked.messageId) ?? [];
    list.push({
      card: tracked.card,
      messageId: tracked.messageId,
      resolution: tracked.resolution,
      matchedPullRequest:
        tracked.card.kind === "pr-review" && tracked.card.pullRequestNumber !== undefined
          ? (input.pullRequests?.find((pr) => pr.number === tracked.card.pullRequestNumber) ?? null)
          : null,
    });
    result.set(tracked.messageId, list);
    return list[list.length - 1]!;
  };

  // Walk in order, tracking resolution state per card instance.
  const trackedAll: Tracked[] = [];
  for (let index = 0; index < input.messages.length; index += 1) {
    const message = input.messages[index]!;
    if (message.role === "assistant") {
      if (message.streaming === true) continue;
      const extracted = extractAssistantMessageDecisionCards(message.text);
      const closeMarkers = scanMarkers(maskNonMarkerRegions(message.text))
        .filter((marker) => marker.isClose)
        .map((marker) => parseCloseMarker(marker.jsonText))
        .filter((close) => close !== null);
      for (const close of closeMarkers) {
        for (const tracked of open) {
          if (tracked.card.id === close.id && tracked.resolution.status === "open") {
            tracked.resolution = { status: "closed", reason: close.reason };
          }
        }
      }
      for (const card of extracted.cards) {
        // a later finished assistant message reusing the same id supersedes the earlier one
        for (const tracked of open) {
          if (tracked.card.id === card.id && tracked.resolution.status === "open") {
            tracked.resolution = { status: "superseded", byMessageId: message.id };
          }
        }
        const tracked: Tracked = {
          card,
          messageId: message.id,
          messageIndex: index,
          resolution: { status: "open" },
        };
        open.push(tracked);
        trackedAll.push(tracked);
      }
      continue;
    }
    // user messages resolve strictly-earlier cards
    const tag = message.text.match(CARD_TAG_PATTERN);
    for (const tracked of open) {
      if (tracked.resolution.status !== "open") continue;
      if (tracked.messageIndex >= index) continue;
      let matchedOption: DecisionCardOption | null = null;
      let matched = false;
      if (tag !== null && tag[1] === tracked.card.id) {
        matched = true;
        const replyBody = message.text.slice(message.text.indexOf(tag[0]) + tag[0].length).trim();
        matchedOption =
          tracked.card.options.find(
            (option) => replyBody === option.replyText || replyBody === option.label,
          ) ??
          tracked.card.options.find((option) => message.text.includes(option.replyText)) ??
          null;
      } else {
        const exact = tracked.card.options.find(
          (option) => option.replyText.trim() !== "" && message.text.trim() === option.replyText,
        );
        if (exact !== undefined) {
          matched = true;
          matchedOption = exact;
        }
      }
      if (!matched) continue;
      const rejected =
        matchedOption !== null &&
        (matchedOption.tone === "destructive" ||
          matchedOption.id === "deny" ||
          matchedOption.id === "reject");
      tracked.resolution = {
        status: rejected ? "rejected" : "answered",
        optionId: matchedOption?.id ?? null,
        replyText: message.text,
        userMessageId: message.id,
      };
    }
  }

  for (const tracked of trackedAll) {
    if (tracked.resolution.status === "open" && input.historyTruncated === true) {
      tracked.resolution = { status: "unknown-truncated" };
    }
    register(tracked);
  }
  return result;
}
