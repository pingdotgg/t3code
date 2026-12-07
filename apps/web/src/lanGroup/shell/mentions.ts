import type { LanGroupMember, LanGroupMention, LanGroupMentionSpan } from "@t3tools/contracts";

import { m, type MessageResolver } from "../../i18n/messages";
import { groupAiName, memberAiName } from "./names";

/**
 * A mention is picked from the @ list and shows in the text as `@Label`, where the label is how
 * this screen names the person or AI. The draft keeps who was picked and where, so two people
 * with one name stay apart, and editing a mention's text drops it.
 */
export interface MentionCandidate {
  readonly key: string;
  readonly label: string;
  readonly mention: LanGroupMention;
}

/** A mention in the draft: whom it names and where its `@Label` sits. */
export interface PickedMention {
  readonly start: number;
  readonly end: number;
  readonly label: string;
  readonly mention: LanGroupMention;
}

export type MessageSegment =
  | { readonly type: "text"; readonly start: number; readonly text: string }
  | {
      readonly type: "mention";
      readonly start: number;
      readonly text: string;
      /** Every mentioned target this `@Label` can name; two people may share a name. */
      readonly keys: ReadonlyArray<string>;
    };

export function mentionKey(mention: LanGroupMention): string {
  return mention.type === "group-ai" ? "group-ai" : `${mention.type}:${mention.memberId}`;
}

/** People first, then the group AI, then each member's AI. */
export function mentionCandidates(
  members: ReadonlyArray<LanGroupMember>,
  resolve: MessageResolver = m,
): MentionCandidate[] {
  const candidate = (label: string, mention: LanGroupMention): MentionCandidate => ({
    key: mentionKey(mention),
    label,
    mention,
  });
  return [
    ...members.map((member) => candidate(member.name, { type: "member", memberId: member.id })),
    candidate(groupAiName(resolve), { type: "group-ai" }),
    ...members.flatMap((member) =>
      member.ai === null
        ? []
        : [
            candidate(memberAiName(member.name, resolve), {
              type: "member-ai",
              memberId: member.id,
            }),
          ],
    ),
  ];
}

const ASCII_WORD = /[A-Za-z0-9_]/;
// Letters and digits of any script: `@小王八` is another word, not `@小王`.
const WORD = /[\p{L}\p{N}_]/u;
const WHITESPACE = /\s/;
const MAX_QUERY_LENGTH = 32;

const compact = (value: string) => value.replace(/\s+/g, "").toLowerCase();

/** The `@query` the caret is in, while the user types a mention. */
export function activeMentionQuery(
  text: string,
  caret: number,
): { readonly start: number; readonly query: string } | null {
  for (let index = caret - 1; index >= 0 && caret - index <= MAX_QUERY_LENGTH + 1; index -= 1) {
    const char = text[index] ?? "";
    if (WHITESPACE.test(char)) return null;
    if (char !== "@") continue;
    // `name@host` is an address, not a mention.
    if (index > 0 && ASCII_WORD.test(text[index - 1] ?? "")) return null;
    return { start: index, query: text.slice(index + 1, caret) };
  }
  return null;
}

/** Candidates whose label contains the query, those starting with it first. */
export function filterMentionCandidates(
  candidates: ReadonlyArray<MentionCandidate>,
  query: string,
): MentionCandidate[] {
  const wanted = compact(query);
  const matching = candidates.filter((candidate) => compact(candidate.label).includes(wanted));
  return [
    ...matching.filter((candidate) => compact(candidate.label).startsWith(wanted)),
    ...matching.filter((candidate) => !compact(candidate.label).startsWith(wanted)),
  ];
}

/** Replaces `text[start, end)` (the typed `@query`) with the picked mention and a space. */
export function insertMention(
  text: string,
  range: { readonly start: number; readonly end: number },
  candidate: MentionCandidate,
): { readonly text: string; readonly caret: number; readonly picked: PickedMention } {
  const inserted = `@${candidate.label} `;
  const after = text.slice(range.end).replace(/^ /, "");
  return {
    text: `${text.slice(0, range.start)}${inserted}${after}`,
    caret: range.start + inserted.length,
    picked: {
      start: range.start,
      end: range.start + inserted.length - 1,
      label: candidate.label,
      mention: candidate.mention,
    },
  };
}

/**
 * The picked mentions an edit from `before` to `after` left whole, moved with the text in front
 * of them. The edit is the span between the two texts' common start and common end.
 */
export function carryPickedMentions(
  picked: ReadonlyArray<PickedMention>,
  before: string,
  after: string,
): PickedMention[] {
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head += 1;
  let tail = 0;
  while (
    tail < before.length - head &&
    tail < after.length - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  ) {
    tail += 1;
  }
  const editEnd = before.length - tail;
  const shift = after.length - before.length;
  return picked.flatMap((entry) => {
    if (entry.end <= head) return [entry];
    if (entry.start >= editEnd)
      return [{ ...entry, start: entry.start + shift, end: entry.end + shift }];
    return [];
  });
}

const endsWord = (text: string, end: number) => !WORD.test(text[end] ?? "");

/** Ranges of the text an @ does not count in, such as code and links. */
export type InertRanges = ReadonlyArray<readonly [number, number]>;

/** The picked mentions whose `@Label` is still intact and outside code and links, in order. */
export function livePickedMentions(
  picked: ReadonlyArray<PickedMention>,
  text: string,
  inert: InertRanges = [],
): PickedMention[] {
  return picked
    .filter(
      (entry) =>
        text.slice(entry.start, entry.end) === `@${entry.label}` &&
        endsWord(text, entry.end) &&
        !inert.some(([start, end]) => entry.start < end && entry.end > start),
    )
    .toSorted((a, b) => a.start - b.start);
}

/** What the message mentions: each live picked target, once. */
export function mentionsToSend(
  picked: ReadonlyArray<PickedMention>,
  text: string,
  inert: InertRanges = [],
): LanGroupMention[] {
  const seen = new Set<string>();
  return livePickedMentions(picked, text, inert).flatMap(({ mention }) => {
    const key = mentionKey(mention);
    if (seen.has(key)) return [];
    seen.add(key);
    return [mention];
  });
}

/**
 * Where each live mention sits in the text that is sent: `text` with `trimmedStart` characters
 * taken off its start (UTF-16 offsets).
 */
export function mentionSpansToSend(
  picked: ReadonlyArray<PickedMention>,
  text: string,
  inert: InertRanges,
  trimmedStart: number,
): LanGroupMentionSpan[] {
  return livePickedMentions(picked, text, inert).map(({ mention, start, end }) => ({
    mention,
    start: start - trimmedStart,
    end: end - trimmedStart,
  }));
}

/** A message's text split around the mentions it carries, for drawing them as chips. */
export function messageSegments(
  text: string,
  mentions: ReadonlyArray<LanGroupMention>,
  candidates: ReadonlyArray<MentionCandidate>,
): MessageSegment[] {
  const carried = new Set(mentions.map(mentionKey));
  // The longest label wins, so `@Li Si's AI` is not read as `@Li Si`. A label typed without its
  // spaces (`@GroupAI`) still counts.
  const forms = new Map<string, string[]>();
  for (const candidate of candidates) {
    if (!carried.has(candidate.key)) continue;
    for (const form of new Set([candidate.label, candidate.label.replace(/\s+/g, "")])) {
      if (form !== "") forms.set(form, [...(forms.get(form) ?? []), candidate.key]);
    }
  }
  const ordered = [...forms.entries()].toSorted(([a], [b]) => b.length - a.length);
  const segments: MessageSegment[] = [];
  let position = 0;
  let index = text.indexOf("@");
  while (index !== -1) {
    const at = index;
    const precededByWord = at > 0 && ASCII_WORD.test(text[at - 1] ?? "");
    const match = precededByWord
      ? undefined
      : ordered.find(
          ([form]) => text.startsWith(form, at + 1) && endsWord(text, at + 1 + form.length),
        );
    if (match === undefined) {
      index = text.indexOf("@", at + 1);
      continue;
    }
    const end = at + 1 + match[0].length;
    if (at > position)
      segments.push({ type: "text", start: position, text: text.slice(position, at) });
    segments.push({ type: "mention", start: at, text: text.slice(at, end), keys: match[1] });
    position = end;
    index = text.indexOf("@", end);
  }
  if (position < text.length) {
    segments.push({ type: "text", start: position, text: text.slice(position) });
  }
  return segments;
}
