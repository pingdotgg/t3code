import type {
  EnvironmentId,
  ModelSelection,
  ScopedThreadRef,
  ThreadId,
  OrchestrationV2ThreadProjection,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2UserInputQuestion,
  ProviderApprovalFullAccessOverride,
  ProviderApprovalOption,
  ProviderApprovalPushHooks,
  ProviderApprovalDecision,
  ProviderRequestKind,
  RuntimeRequestId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { parseThreadKey, threadKey } from "./entities.ts";
import {
  getProjectionArrayReplacementIndex,
  replaceProjectionArrayItem,
} from "./orchestrationV2Projection.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import type { PendingUserInputDraftAnswer } from "./pendingUserInput.ts";
import * as DateTime from "effect/DateTime";
import type { AtomCommandResult } from "./runtime.ts";
import type { ThreadStructure, ThreadStructureVisibleTurnItem } from "./models.ts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

export type ApprovalResponder = (
  requestId: RuntimeRequestId,
  decision: ProviderApprovalDecision,
  feedback?: string,
) => Promise<AtomCommandResult<unknown, unknown> | undefined>;

/** Feedback belongs to the displayed request, which may be a native child's tool call. */
export async function sendApprovalFeedback(
  approval: ThreadPendingApproval,
  feedback: string,
  respond: ApprovalResponder,
): Promise<boolean> {
  if (!approval.supportsFeedback || approval.responseCapability !== "live" || !feedback.trim())
    return false;
  return (await respond(approval.requestId, "decline", feedback.trim()))?._tag === "Success";
}

/** Declines every approval a redirect replaces; any one still pending would block the agent. */
export async function declinePendingApprovals(
  approvals: ReadonlyArray<ThreadPendingApproval>,
  respond: ApprovalResponder,
): Promise<boolean> {
  for (const approval of approvals) {
    // A request the provider can no longer answer has nothing to decline.
    if (approval.responseCapability !== "live") continue;
    if ((await respond(approval.requestId, "decline"))?._tag !== "Success") return false;
  }
  return true;
}

export interface ThreadPendingApproval {
  readonly requestId: RuntimeRequestId;
  readonly requestKind: ProviderRequestKind;
  readonly createdAt: string;
  readonly detail?: string;
  readonly reason?: string;
  readonly fullAccessOverride?: ProviderApprovalFullAccessOverride;
  readonly appName?: string;
  /** Set when T3 Code itself asks to run a repository's push hooks; `detail` is the same in one sentence. */
  readonly pushHooks?: ProviderApprovalPushHooks;
  readonly options?: ReadonlyArray<ProviderApprovalOption>;
  readonly responseCapability: "live" | "not_resumable";
  readonly supportsFeedback?: boolean;
}

export interface ApprovalTextPart {
  readonly text: string;
  /** Set when `text` names a character a screen would not draw. */
  readonly named?: true;
  /** Set when the provider's message marks `text` as bold with `**`. */
  readonly bold?: true;
}

// Control, format, separator and ignorable characters draw as nothing or as a blank box, and some
// reorder the text beside them. A line feed and a tab draw as themselves and are not in the set.
const UNDRAWN = /[\0-\x08\x0B-\x1F\x7F-\x9F\p{Zl}\p{Zp}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
const UNDRAWN_CHARACTER = new RegExp(UNDRAWN.source, "u");
const WORD_JOINER = 0x2060;
const UNDRAWN_NAMES: Readonly<Record<string, string>> = {
  "\r": "\\r",
  "\b": "\\b",
  "\u001B": "\\e",
};
const PICTOGRAPH = /^\p{Extended_Pictographic}$/u;
// The pictographic range also holds code points reserved for emoji that do not exist yet.
const EMOJI = /^\p{Emoji}$/u;
const SKIN_TONE_BASE = /^\p{Emoji_Modifier_Base}$/u;
const JOINER = 0x200d;
const TEXT_SELECTOR = 0xfe0e;
const EMOJI_SELECTOR = 0xfe0f;
const KEYCAP = 0x20e3;

const isSkinTone = (codePoint: number) => codePoint >= 0x1f3fb && codePoint <= 0x1f3ff;
// An emoji that is not a skin tone, which only colours the emoji before it.
const isPicture = (codePoint: number) => {
  if (codePoint < 0 || isSkinTone(codePoint)) return false;
  const character = String.fromCodePoint(codePoint);
  return PICTOGRAPH.test(character) && EMOJI.test(character);
};
// A digit, # or *.
const isKeycapBase = (codePoint: number) =>
  (codePoint >= 0x30 && codePoint <= 0x39) || codePoint === 0x23 || codePoint === 0x2a;

/** The code point that ends at `end`, or -1 at the start of the text. */
function codePointBefore(text: string, end: number): number {
  if (end <= 0) return -1;
  const unit = text.charCodeAt(end - 1);
  if (unit >= 0xdc00 && unit <= 0xdfff && end >= 2) {
    const lead = text.charCodeAt(end - 2);
    if (lead >= 0xd800 && lead <= 0xdbff) return text.codePointAt(end - 2) ?? unit;
  }
  return unit;
}

/**
 * Whether the undrawn character at `index` is part of an emoji: a joiner directly between two
 * emoji, or a presentation selector directly after an emoji or in a keycap. It reads at most two
 * code points before the character and one after it.
 */
function isInsideEmoji(text: string, index: number, codePoint: number): boolean {
  if (codePoint !== JOINER && codePoint !== EMOJI_SELECTOR && codePoint !== TEXT_SELECTOR) {
    return false;
  }
  const before = codePointBefore(text, index);
  const after = text.codePointAt(index + 1) ?? -1;
  if (codePoint !== JOINER) {
    return (
      isPicture(before) ||
      (codePoint === EMOJI_SELECTOR && isKeycapBase(before) && after === KEYCAP)
    );
  }
  if (!isPicture(after)) return false;
  if (isPicture(before)) return true;
  // The emoji before the joiner may end in its emoji selector or its skin tone.
  const base = codePointBefore(text, index - (before > 0xffff ? 2 : 1));
  if (before === EMOJI_SELECTOR) return isPicture(base);
  return isSkinTone(before) && base >= 0 && SKIN_TONE_BASE.test(String.fromCodePoint(base));
}

export interface ApprovalTextLimit {
  /** UTF-16 units of the text a card shows at most, its beginning and its end together. */
  readonly length: number;
  /** Runs of named characters, each one element in a card, shown at most in the beginning. */
  readonly namedRuns: number;
  /** UTF-16 units of the end of the text shown at most when the text is cut. */
  readonly tailLength: number;
  /** Runs of named characters shown at most in the end. */
  readonly tailNamedRuns: number;
}

// A card draws one element per run of named characters and lays the whole text out at once, so
// both are bounded: measured in Chromium, the web card at these limits renders in about 100 ms,
// and past them the time grows in step with the text. The end comes out of the same 100,000
// units (some 1,250 full lines, 50 of them the end) and adds at most a tenth to the elements.
const APPROVAL_TEXT_LIMIT: ApprovalTextLimit = {
  length: 100_000,
  namedRuns: 2_000,
  tailLength: 4_000,
  tailNamedRuns: 200,
};

export interface ApprovalTextScan {
  /** The text, or its shown beginning when it is cut. A run of named characters is one part. */
  readonly parts: ReadonlyArray<ApprovalTextPart>;
  /** The shown end of a cut text. Empty when the text is not cut. */
  readonly tail: ReadonlyArray<ApprovalTextPart>;
  /** UTF-16 units of the text that `parts` covers. */
  readonly shownLength: number;
  /** UTF-16 units between the beginning and the end that no part covers. 0 when not cut. */
  readonly hiddenLength: number;
  /** UTF-16 units of the whole text. */
  readonly length: number;
}

const isLowSurrogate = (unit: number) => unit >= 0xdc00 && unit <= 0xdfff;
const isHighSurrogate = (unit: number) => unit >= 0xd800 && unit <= 0xdbff;
/** Whether `index` is between the two halves of one code point. */
const splitsCodePoint = (text: string, index: number) =>
  index > 0 &&
  index < text.length &&
  isLowSurrogate(text.charCodeAt(index)) &&
  isHighSurrogate(text.charCodeAt(index - 1));

const isVisible = (codePoint: number) => {
  if (codePoint < 0) return false;
  const character = String.fromCodePoint(codePoint);
  return !/\s/u.test(character) && !UNDRAWN_CHARACTER.test(character);
};

// MCP servers put a word joiner inside names, such as after a file name's dot, to stop autolinks.
function isLoneWordJoiner(text: string, index: number, codePoint: number): boolean {
  return (
    codePoint === WORD_JOINER &&
    isVisible(codePointBefore(text, index)) &&
    isVisible(text.codePointAt(index + 1) ?? -1)
  );
}

interface NamedBoundary {
  readonly first: string;
  readonly last: string;
  readonly hasSpace: boolean;
}

/**
 * `text` from `from` to `to` in parts, each character a screen would not draw replaced by its
 * name, up to `namedRuns` runs. `starts[i]` is where part `i` begins and `stop` where the parts
 * end, both counted from `from`. One pass: the work per character does not depend on what
 * surrounds it.
 */
function scanApprovalText(
  text: string,
  from: number,
  to: number,
  namedRuns: number,
  dropLoneWordJoiners: boolean,
) {
  const shown = from === 0 && to === text.length ? text : text.slice(from, to);
  const parts: ApprovalTextPart[] = [];
  const starts: number[] = [];
  const namedBoundaries = new Map<ApprovalTextPart, NamedBoundary>();
  let stop = shown.length;
  let end = 0;
  let names = "";
  let namesStart = 0;
  let namesFirst = "";
  let namesLast = "";
  let namesHasSpace = false;
  let runs = 0;
  const flushNames = () => {
    const part: ApprovalTextPart = { text: names, named: true };
    parts.push(part);
    starts.push(namesStart);
    if (dropLoneWordJoiners) {
      namedBoundaries.set(part, { first: namesFirst, last: namesLast, hasSpace: namesHasSpace });
    }
    names = "";
    namesHasSpace = false;
  };
  for (const match of shown.matchAll(UNDRAWN)) {
    const [character] = match;
    const codePoint = character.codePointAt(0) ?? 0;
    if (isInsideEmoji(shown, match.index, codePoint)) continue;
    if (dropLoneWordJoiners && isLoneWordJoiner(text, from + match.index, codePoint)) {
      if (names !== "") flushNames();
      parts.push({ text: shown.slice(end, match.index) });
      starts.push(end);
      end = match.index + character.length;
      continue;
    }
    if (match.index > end || names === "") {
      if (runs === namedRuns) {
        stop = match.index;
        break;
      }
      if (names !== "") flushNames();
      if (match.index > end) {
        parts.push({ text: shown.slice(end, match.index) });
        starts.push(end);
      }
      namesStart = match.index;
      namesFirst = character;
      namesHasSpace = false;
      runs += 1;
    }
    namesLast = character;
    if (BOLD_SPACE.test(character)) namesHasSpace = true;
    names +=
      UNDRAWN_NAMES[character] ?? `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;
    end = match.index + character.length;
  }
  if (names !== "") flushNames();
  if (end < stop) {
    parts.push({ text: shown.slice(end, stop) });
    starts.push(end);
  }
  return { parts, starts, stop, namedBoundaries };
}

/**
 * Approval text in parts, each character a screen would not draw replaced by its name. Text that
 * passes `limit` is cut in the middle: `parts` is its beginning and `tail` its end, so what the
 * text ends with is always shown. Only the shown text is read, in one pass, and a cut never falls
 * inside a code point.
 */
export function approvalTextParts(
  text: string,
  options: { readonly limit?: ApprovalTextLimit; readonly requestKind?: ProviderRequestKind } = {},
): ApprovalTextScan {
  const { scan, namedBoundaries } = cutApprovalText(
    text,
    options.limit ?? APPROVAL_TEXT_LIMIT,
    options.requestKind === "mcp-elicitation",
  );
  if (options.requestKind !== "mcp-elicitation") return scan;
  // A cut may hide `**` markers, so whether a shown one opens or closes a pair is unknown.
  if (scan.hiddenLength > 0) {
    return { ...scan, parts: joinedParts(scan.parts), tail: joinedParts(scan.tail) };
  }
  return { ...scan, parts: boldMarkedParts(joinedParts(scan.parts), namedBoundaries) };
}

/** `parts` with each run of unnamed parts, split by a dropped word joiner, joined into one. */
function joinedParts(parts: ReadonlyArray<ApprovalTextPart>): ApprovalTextPart[] {
  const result: ApprovalTextPart[] = [];
  for (const part of parts) {
    const last = result.at(-1);
    if (!part.named && last && !last.named) {
      result[result.length - 1] = { text: last.text + part.text };
    } else {
      result.push(part);
    }
  }
  return result;
}

const BOLD_SPACE = /\s/u;
const BOLD_PUNCTUATION = /[\p{P}\p{S}]/u;
const BOLD_ASCII_WORD = /[0-9A-Za-z_]/;

const isBoldSpace = (character: string | undefined) =>
  character === undefined || BOLD_SPACE.test(character);
const isBoldSlash = (character: string | undefined) => character === "/" || character === "\\";
const WRAPPED_BOLD_MARKERS = new Set([
  "''",
  '""',
  "``",
  "()",
  "[]",
  "{}",
  "<>",
  "\u2018\u2019",
  "\u201C\u201D",
  "\u00AB\u00BB",
  "\u2039\u203A",
  "\u201E\u201C",
]);
const BOLD_OPENING_WRAPPERS = new Set(Array.from(WRAPPED_BOLD_MARKERS, (pair) => pair.slice(0, 1)));
const BOLD_OPENING_BRACKETS = new Set(
  Array.from(WRAPPED_BOLD_MARKERS)
    .filter((pair) => pair.slice(0, 1) !== pair.slice(1, 2))
    .map((pair) => pair.slice(0, 1)),
);
const isWrappedBoldMarker = (prev: string | undefined, next: string | undefined) =>
  prev !== undefined && next !== undefined && WRAPPED_BOLD_MARKERS.has(prev + next);
const isBoldPunct = (character: string | undefined) =>
  character !== undefined && BOLD_PUNCTUATION.test(character);
const isBoldAsciiWord = (character: string | undefined) =>
  character !== undefined && BOLD_ASCII_WORD.test(character);

/** `parts` with its flanking `**` pairs drawn bold; runs of 3+ `*`, globs, and spaced `**` stay literal. */
function boldMarkedParts(
  parts: ReadonlyArray<ApprovalTextPart>,
  namedBoundaries: ReadonlyMap<ApprovalTextPart, NamedBoundary>,
): ApprovalTextPart[] {
  interface BoldMarker {
    readonly partIndex: number;
    readonly offset: number;
    readonly tokenId: number;
    readonly next: string | undefined;
    readonly slashAfter: boolean;
    readonly slashNext: boolean;
    readonly baseCanOpen: boolean;
    readonly canClose: boolean;
  }
  const matched = new Map<number, number[]>();
  const addMatch = (marker: BoldMarker) => {
    const offsets = matched.get(marker.partIndex);
    if (offsets) offsets.push(marker.offset);
    else matched.set(marker.partIndex, [marker.offset]);
  };

  const markers: BoldMarker[] = [];
  let tokenId = 0;
  for (const [partIndex, part] of parts.entries()) {
    if (part.named) {
      if (namedBoundaries.get(part)?.hasSpace) tokenId += 1;
      continue;
    }
    const { text } = part;
    let index = 0;
    let scanned = 0;
    while (index < text.length) {
      const start = text.indexOf("*", index);
      if (start < 0) break;
      if (BOLD_SPACE.test(text.slice(scanned, start))) tokenId += 1;
      let runEnd = start + 1;
      while (runEnd < text.length && text[runEnd] === "*") runEnd += 1;
      index = runEnd;
      scanned = runEnd;
      if (runEnd - start !== 2) continue;

      const prevPart = partIndex > 0 ? parts[partIndex - 1] : undefined;
      const prevCode = start > 0 ? codePointBefore(text, start) : -1;
      const prev =
        prevCode >= 0
          ? String.fromCodePoint(prevCode)
          : prevPart
            ? (namedBoundaries.get(prevPart)?.last ?? "")
            : undefined;
      const nextPart = partIndex + 1 < parts.length ? parts[partIndex + 1] : undefined;
      const nextCode = runEnd < text.length ? text.codePointAt(runEnd) : undefined;
      const next =
        nextCode !== undefined
          ? String.fromCodePoint(nextCode)
          : nextPart
            ? (namedBoundaries.get(nextPart)?.first ?? "")
            : undefined;
      const slashAfter = isBoldSlash(prev);
      const slashNext = isBoldSlash(next);
      const afterNextCode =
        nextCode !== undefined && slashNext && runEnd + 1 < text.length
          ? text.codePointAt(runEnd + 1)
          : undefined;
      const afterNext =
        afterNextCode !== undefined
          ? String.fromCodePoint(afterNextCode)
          : nextCode !== undefined && slashNext && nextPart
            ? (namedBoundaries.get(nextPart)?.first ?? "")
            : undefined;
      const beforePrevStart = prevCode >= 0 ? start - (prevCode > 0xffff ? 2 : 1) : -1;
      const beforePrev =
        slashNext && prev !== undefined && isBoldPunct(prev)
          ? beforePrevStart > 0
            ? String.fromCodePoint(codePointBefore(text, beforePrevStart))
            : beforePrevStart === 0 && prevPart
              ? (namedBoundaries.get(prevPart)?.last ?? "")
              : undefined
          : undefined;
      const wrapped = isWrappedBoldMarker(prev, next);
      const isGlobSlashOpener =
        slashNext &&
        (afterNext === "*" || isBoldSpace(afterNext) || isWrappedBoldMarker(prev, afterNext));
      const isSlashCloserBlocked =
        slashNext &&
        (isWrappedBoldMarker(prev, afterNext) ||
          (prev !== undefined &&
            isBoldPunct(prev) &&
            (BOLD_OPENING_BRACKETS.has(prev) ||
              (BOLD_OPENING_WRAPPERS.has(prev) &&
                (isBoldSpace(beforePrev) ||
                  (beforePrev !== undefined && BOLD_OPENING_BRACKETS.has(beforePrev)))))));
      const leftFlanking =
        !isBoldSpace(next) && (!isBoldPunct(next) || isBoldSpace(prev) || isBoldPunct(prev));
      const rightFlanking =
        !isBoldSpace(prev) && (!isBoldPunct(prev) || isBoldSpace(next) || isBoldPunct(next));
      const baseCanOpen =
        leftFlanking &&
        !wrapped &&
        !isGlobSlashOpener &&
        !(slashAfter && slashNext) &&
        !isBoldAsciiWord(prev);
      const canClose =
        rightFlanking && !wrapped && !slashAfter && !isSlashCloserBlocked && !isBoldAsciiWord(next);

      markers.push({
        partIndex,
        offset: start,
        tokenId,
        next,
        slashAfter,
        slashNext,
        baseCanOpen,
        canClose,
      });
    }
    if (BOLD_SPACE.test(text.slice(scanned))) tokenId += 1;
  }

  let open: BoldMarker | undefined;
  let lastClose: BoldMarker | undefined;
  for (const [index, marker] of markers.entries()) {
    if (marker.canClose && open) {
      addMatch(open);
      addMatch(marker);
      open = undefined;
      lastClose = marker;
      continue;
    }
    if (!marker.baseCanOpen) continue;
    const nextMarker = markers[index + 1];
    const closesInToken =
      nextMarker !== undefined && nextMarker.tokenId === marker.tokenId && nextMarker.canClose;
    if (marker.slashNext && !closesInToken) continue;
    if (marker.slashAfter) {
      const adjacentAfterClose =
        lastClose !== undefined &&
        lastClose.partIndex === marker.partIndex &&
        marker.offset === lastClose.offset + 3;
      const allowedAfterSlash =
        !isBoldPunct(marker.next) ||
        (marker.next !== undefined && BOLD_OPENING_WRAPPERS.has(marker.next) && closesInToken);
      if (!allowedAfterSlash || (!adjacentAfterClose && !closesInToken)) continue;
    }
    open = marker;
  }
  if (matched.size === 0) return [...parts];

  let bold = false;
  const result: ApprovalTextPart[] = [];
  const push = (text: string, named: boolean) => {
    if (text === "") return;
    const last = result.at(-1);
    if (!named && last && !last.named && Boolean(last.bold) === bold) {
      result[result.length - 1] = { ...last, text: last.text + text };
    } else {
      result.push({ text, ...(named && { named }), ...(bold && { bold }) });
    }
  };
  for (const [partIndex, part] of parts.entries()) {
    if (part.named) {
      push(part.text, true);
      continue;
    }
    const offsets = matched.get(partIndex);
    if (!offsets) {
      push(part.text, false);
      continue;
    }
    let cursor = 0;
    for (const offset of offsets) {
      push(part.text.slice(cursor, offset), false);
      bold = !bold;
      cursor = offset + 2;
    }
    push(part.text.slice(cursor), false);
  }
  return result;
}

function cutApprovalText(
  text: string,
  limit: ApprovalTextLimit,
  dropLoneWordJoiners: boolean,
): {
  readonly scan: ApprovalTextScan;
  readonly namedBoundaries: ReadonlyMap<ApprovalTextPart, NamedBoundary>;
} {
  const { length } = text;
  const tailLength = Math.max(0, Math.min(limit.tailLength, limit.length));
  let headEnd = length > limit.length ? Math.max(0, limit.length - tailLength) : length;
  if (splitsCodePoint(text, headEnd)) headEnd -= 1;
  const head = scanApprovalText(text, 0, headEnd, limit.namedRuns, dropLoneWordJoiners);
  if (head.stop === length) {
    return {
      scan: { parts: head.parts, tail: [], shownLength: length, hiddenLength: 0, length },
      namedBoundaries: head.namedBoundaries,
    };
  }

  let tailStart = Math.max(head.stop, length - tailLength);
  if (splitsCodePoint(text, tailStart)) tailStart += 1;
  const end = scanApprovalText(
    text,
    tailStart,
    length,
    Number.POSITIVE_INFINITY,
    dropLoneWordJoiners,
  );
  // Past its runs the end keeps the last of them: it starts after the run before those.
  let first = 0;
  for (let index = end.parts.length - 1, runs = 0; index >= 0; index -= 1) {
    if (!end.parts[index]?.named) continue;
    if (runs === limit.tailNamedRuns) {
      first = index + 1;
      break;
    }
    runs += 1;
  }
  const tail = first === 0 ? end.parts : end.parts.slice(first);
  tailStart += end.starts[first] ?? end.stop;

  // The end begins where the beginning stopped: nothing is hidden, so the text is not cut.
  if (tailStart === head.stop) {
    for (const part of tail) {
      const boundary = end.namedBoundaries.get(part);
      if (boundary) head.namedBoundaries.set(part, boundary);
    }
    return {
      scan: {
        parts: [...head.parts, ...tail],
        tail: [],
        shownLength: length,
        hiddenLength: 0,
        length,
      },
      namedBoundaries: head.namedBoundaries,
    };
  }
  return {
    scan: {
      parts: head.parts,
      tail,
      shownLength: head.stop,
      hiddenLength: tailStart - head.stop,
      length,
    },
    namedBoundaries: head.namedBoundaries,
  };
}

export const PUSH_HOOKS_APPROVAL_LABEL = msg("Push hooks approval");
export const PROJECT_APPROVAL_LABEL = msg("Always allow in this project");
export const PUSH_HOOKS_APPROVAL_QUESTION = msg("Run this repository's push hooks?");

export interface ApprovalDetailRow {
  readonly label: string;
  /** Plain text ahead of the code: a configured hook's name. */
  readonly name?: string;
  /** A branch, file path or command. */
  readonly code: string;
}

/** What a push hooks approval names: the branch, then each hook the push would run. */
export function pushHooksApprovalRows(
  pushHooks: ProviderApprovalPushHooks,
  resolve: M = mSource,
): ReadonlyArray<ApprovalDetailRow> {
  return [
    { label: resolve(msg({ context: "field label" })`Branch`), code: pushHooks.branch },
    ...pushHooks.files.map((file) => ({ label: resolve(msg("Hook file")), code: file })),
    ...pushHooks.commands.map(({ name, command }) => ({
      label: resolve(msg({ context: "a hook Git's configuration defines" })`Configured hook`),
      name,
      code: command,
    })),
  ];
}

export const FULL_ACCESS_OVERRIDE_QUESTION = msg("Why am I being asked this?");

export function fullAccessOverrideExplanation(
  override: ProviderApprovalFullAccessOverride,
  resolve: M = mSource,
): string {
  return override === "ask_rule"
    ? resolve(
        msg(
          "Full access skips approvals, but an ask rule in the agent's own settings matches this action, so it still asks. Remove or narrow that rule to stop these prompts.",
        ),
      )
    : resolve(
        msg(
          "Full access skips approvals, but the agent still stops for a few safety checks of its own that no setting can skip, such as a delete whose path it can't verify. T3 Code can't turn these off, so check the request and approve it if it's what you expect.",
        ),
      );
}

export interface ThreadUserInputQuestion extends Omit<
  OrchestrationV2UserInputQuestion,
  "multiSelect"
> {
  readonly multiSelect: boolean;
}

export interface ThreadPendingUserInput {
  readonly requestId: RuntimeRequestId;
  readonly createdAt: string;
  readonly questions: ReadonlyArray<ThreadUserInputQuestion>;
  readonly responseCapability: OrchestrationV2RuntimeRequest["responseCapability"]["type"];
  readonly responseMode?: "message";
  readonly dismissible: boolean;
}

export function questionAnswerModel(
  request: ThreadPendingUserInput,
  saved: ModelSelection | undefined,
  pick: ModelSelection | undefined,
) {
  return request.responseCapability === "message" &&
    saved &&
    pick &&
    pick.instanceId !== saved.instanceId
    ? { modelSelection: pick }
    : {};
}

export interface PendingThreadRequests {
  readonly approvals: ReadonlyArray<ThreadPendingApproval>;
  readonly userInputs: ReadonlyArray<ThreadPendingUserInput>;
}

export function seedUserInputDraftAnswers<Draft extends { readonly customAnswer?: string }>(
  questions: ReadonlyArray<
    Pick<OrchestrationV2UserInputQuestion, "id" | "allowCustomAnswer" | "initialAnswer">
  >,
  drafts: Record<string, Draft>,
): Record<string, Draft | { customAnswer: string }> {
  // Entries, not assignment, so an id such as `__proto__` becomes an own draft.
  const seeds = questions.flatMap((question) =>
    question.initialAnswer === undefined ||
    question.allowCustomAnswer === false ||
    Object.hasOwn(drafts, question.id)
      ? []
      : [[question.id, { customAnswer: question.initialAnswer }] as const],
  );
  return seeds.length === 0 ? drafts : { ...drafts, ...Object.fromEntries(seeds) };
}

/** Keys a user-input draft by thread so a thread's resolved requests can be pruned together. */
export function userInputDraftKey(
  environmentId: string,
  threadId: string | null,
  requestId: string | undefined,
): string {
  return JSON.stringify([environmentId, threadId, requestId]);
}

/**
 * Drops the thread's drafts for requests outside `pendingRequestIds`, leaving
 * other threads alone. Returns the input itself when nothing is dropped.
 */
export function pruneResolvedUserInputDrafts<T>(
  draftsByRequestKey: Record<string, T>,
  environmentId: string,
  threadId: string,
  pendingRequestIds: ReadonlyArray<string>,
): Record<string, T> {
  const threadPrefix = JSON.stringify([environmentId, threadId]).slice(0, -1);
  const pendingKeys = new Set(
    pendingRequestIds.map((requestId) => userInputDraftKey(environmentId, threadId, requestId)),
  );
  const retained = Object.entries(draftsByRequestKey).filter(
    ([key]) => !key.startsWith(threadPrefix) || pendingKeys.has(key),
  );
  return retained.length === Object.keys(draftsByRequestKey).length
    ? draftsByRequestKey
    : Object.fromEntries(retained);
}

/** Custom answers typed for `unansweredRequestIds`, which a Stop or expiry closed unsent. */
export function unsentCustomAnswers(
  draftsByRequestKey: Record<string, Record<string, PendingUserInputDraftAnswer>>,
  environmentId: string,
  threadId: string,
  unansweredRequestIds: ReadonlyArray<string>,
): string[] {
  return unansweredRequestIds.flatMap((requestId) =>
    Object.values(draftsByRequestKey[userInputDraftKey(environmentId, threadId, requestId)] ?? {})
      .map((draft) => draft.customAnswer?.trim() ?? "")
      .filter((answer) => answer.length > 0),
  );
}

/** The composer text with unsent answers after it, each in its own paragraph. */
export function appendUnsentAnswers(draftText: string, answers: ReadonlyArray<string>): string {
  const text = draftText.trimEnd();
  return [...(text ? [text] : []), ...answers].join("\n\n");
}

/**
 * Question attachment drafts are keyed `<thread prefix><encoded [requestId, questionId]>`.
 * Returns the keys under `threadPrefix` whose request is outside `pendingRequestIds`.
 */
export function resolvedQuestionDraftKeys(
  keys: Iterable<string>,
  threadPrefix: string,
  pendingRequestIds: ReadonlyArray<string>,
): string[] {
  // encodeURIComponent is per character, so an encoded JSON prefix prefixes the encoded key.
  const pendingPrefixes = pendingRequestIds.map(
    (requestId) =>
      `${threadPrefix}${encodeURIComponent(`${JSON.stringify([requestId]).slice(0, -1)},`)}`,
  );
  const resolved: string[] = [];
  for (const key of keys) {
    if (key.startsWith(threadPrefix) && !pendingPrefixes.some((prefix) => key.startsWith(prefix)))
      resolved.push(key);
  }
  return resolved;
}

export interface ThreadRequestsResolved {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** Every request the thread still waits on; drafts for any other request are stale. */
  readonly pendingRequestIds: ReadonlyArray<RuntimeRequestId>;
  /** Requests that closed without an answer (cancelled or expired), so typed drafts were never sent. */
  readonly unansweredRequestIds: ReadonlyArray<RuntimeRequestId>;
}

const threadRequestsResolvedListeners = new Set<(event: ThreadRequestsResolved) => void>();

/**
 * Clients register draft pruners once at module level. Thread state announces
 * when its synchronized projection first lands and whenever a request leaves
 * pending, wherever the resolution came from (another device, interrupt, turn end).
 */
export function onThreadRequestsResolved(
  listener: (event: ThreadRequestsResolved) => void,
): () => void {
  threadRequestsResolvedListeners.add(listener);
  return () => threadRequestsResolvedListeners.delete(listener);
}

function notifyThreadRequestsResolved(event: ThreadRequestsResolved): void {
  for (const listener of threadRequestsResolvedListeners) {
    try {
      listener(event);
    } catch (error) {
      // A failing pruner must neither stop the others nor break thread sync.
      queueMicrotask(() => {
        throw error;
      });
    }
  }
}

/**
 * Tracks one thread's announced pending requests. Feed it the runtime requests
 * of each authoritative projection; it notifies on the first one and whenever an
 * announced request is no longer pending. New requests alone stay quiet.
 */
export function makeThreadRequestsResolvedAnnouncer(
  environmentId: EnvironmentId,
  threadId: ThreadId,
) {
  let announced: ReadonlySet<RuntimeRequestId> | null = null;
  let lastRuntimeRequests: ReadonlyArray<
    Pick<OrchestrationV2ThreadProjection["runtimeRequests"][number], "id" | "status">
  > | null = null;
  return (
    runtimeRequests: ReadonlyArray<
      Pick<OrchestrationV2ThreadProjection["runtimeRequests"][number], "id" | "status">
    >,
  ) => {
    if (announced !== null && runtimeRequests === lastRuntimeRequests) return;
    lastRuntimeRequests = runtimeRequests;
    const pendingRequestIds = runtimeRequests.flatMap((request) =>
      request.status === "pending" ? [request.id] : [],
    );
    const pending = new Set(pendingRequestIds);
    const resolvedSome = announced === null || [...announced].some((id) => !pending.has(id));
    announced = pending;
    if (!resolvedSome) return;
    const unansweredRequestIds = runtimeRequests.flatMap((request) =>
      request.status === "cancelled" || request.status === "expired" ? [request.id] : [],
    );
    notifyThreadRequestsResolved({
      environmentId,
      threadId,
      pendingRequestIds,
      unansweredRequestIds,
    });
  };
}

export function derivePendingThreadRequests(
  projection: Pick<ThreadStructure, "runtimeRequests" | "turnItems">,
): PendingThreadRequests {
  const approvals: ThreadPendingApproval[] = [];
  const userInputs: ThreadPendingUserInput[] = [];

  for (const request of projection.runtimeRequests) {
    if (request.status !== "pending") continue;
    const responseCapability = request.responseCapability.type;
    if (request.kind === "user_input") {
      const item = projection.turnItems.findLast(
        (candidate) =>
          candidate.type === "user_input_request" && candidate.requestId === request.id,
      );
      if (item === undefined || item.type !== "user_input_request") continue;
      userInputs.push({
        requestId: request.id,
        createdAt: DateTime.formatIso(request.createdAt),
        questions: item.questions.map((question) => ({
          ...question,
          multiSelect: question.multiSelect ?? false,
        })),
        responseCapability,
        dismissible: item.responseMode === "message" || responseCapability === "message",
        ...(item.responseMode === "message" || responseCapability === "message"
          ? { responseMode: "message" as const }
          : {}),
      });
      continue;
    }

    if (request.kind === "auth_refresh" || request.kind === "dynamic_tool_call") continue;
    const item = projection.turnItems.findLast(
      (candidate) => candidate.type === "approval_request" && candidate.requestId === request.id,
    );
    approvals.push({
      requestId: request.id,
      requestKind: request.kind,
      createdAt: DateTime.formatIso(request.createdAt),
      ...(item?.type === "approval_request" && item.prompt ? { detail: item.prompt } : {}),
      ...(item?.type === "approval_request" && item.reason ? { reason: item.reason } : {}),
      ...(item?.type === "approval_request" && item.fullAccessOverride
        ? { fullAccessOverride: item.fullAccessOverride }
        : {}),
      ...(item?.type === "approval_request" && item.appName ? { appName: item.appName } : {}),
      ...(item?.type === "approval_request" && item.pushHooks ? { pushHooks: item.pushHooks } : {}),
      ...(item?.type === "approval_request" && item.options !== undefined
        ? { options: item.options }
        : {}),
      responseCapability: responseCapability === "live" ? "live" : "not_resumable",
      ...(request.responseCapability.type === "live" && request.responseCapability.supportsFeedback
        ? { supportsFeedback: true }
        : {}),
    });
  }

  return { approvals, userInputs };
}

export function createQuestionHistoryProjector<
  Row extends ThreadStructureVisibleTurnItem =
    OrchestrationV2ThreadProjection["visibleTurnItems"][number],
>() {
  type Rows = ReadonlyArray<Row>;
  type Requests = OrchestrationV2ThreadProjection["runtimeRequests"];
  let previousRows: Rows | undefined;
  let previousRequests: Requests | undefined;
  let previousResult: Rows | undefined;
  let byId = new Map<RuntimeRequestId, Requests[number]>();
  const cache = new WeakMap<Row, { request: Requests[number]; row: Row }>();
  const projectRow = (row: Row): Row => {
    const item = row.item;
    if (item.type !== "user_input_request" || item.questionAnswer) return row;
    const request = byId.get(item.requestId);
    if (request?.status !== "resolved" || request.answers === undefined) return row;
    const cached = cache.get(row);
    const next: Row =
      cached?.request === request
        ? cached.row
        : {
            ...row,
            item: {
              ...item,
              questionAnswer: {
                requestId: request.id,
                answers: request.answers,
                attachmentsByQuestionId: {},
                questionTextById: Object.fromEntries(
                  item.questions.map((question) => [question.id, question.question]),
                ),
              },
            },
          };
    cache.set(row, { request, row: next });
    return next;
  };
  const projectRows = (rows: Rows): Rows => {
    let result: Row[] | undefined;
    for (const [index, row] of rows.entries()) {
      const next = projectRow(row);
      if (next !== row) result ??= rows.slice(0, index);
      result?.push(next);
    }
    return result ?? rows;
  };
  return (projection: {
    readonly visibleTurnItems: Rows;
    readonly runtimeRequests: Requests;
  }): Rows => {
    const { visibleTurnItems: rows, runtimeRequests: requests } = projection;
    const sameRequests = requests === previousRequests;
    if (rows === previousRows && sameRequests && previousResult) return previousResult;
    if (!sameRequests) byId = new Map(requests.map((request) => [request.id, request]));
    // Re-project only the replaced row and pass the hint on, so streaming past an answered
    // question does not rescan the timeline downstream.
    const replacedIndex =
      sameRequests && previousRows !== undefined && previousResult !== undefined
        ? getProjectionArrayReplacementIndex(previousRows, rows)
        : undefined;
    if (replacedIndex !== undefined) {
      const row = rows[replacedIndex]!;
      const nextRow = projectRow(row);
      const result =
        nextRow === previousResult![replacedIndex]
          ? previousResult!
          : previousResult === previousRows && nextRow === row
            ? rows
            : replaceProjectionArrayItem(previousResult!, replacedIndex, nextRow);
      previousRows = rows;
      previousRequests = requests;
      previousResult = result;
      return result;
    }
    previousRows = rows;
    previousRequests = requests;
    previousResult = projectRows(rows);
    return previousResult;
  };
}

export interface ChildThreadApproval {
  readonly thread: ScopedThreadRef;
  readonly title: string;
  readonly approval: ThreadPendingApproval;
}

export function createChildThreadApprovalsAtom(input: {
  readonly childThreadInputsAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly pendingRequestsAtom: (ref: ScopedThreadRef) => Atom.Atom<PendingThreadRequests | null>;
}) {
  const family = Atom.family((key: string) => {
    let previous: ReadonlyArray<ChildThreadApproval> = [];
    return Atom.make((get) => {
      const next = get(input.childThreadInputsAtom(parseThreadKey(key))).flatMap((child) => {
        if (!child.hasPendingApprovals) return [];
        const thread = { environmentId: child.environmentId, threadId: child.id };
        // Only children asking for approval need a detail subscription.
        return (get(input.pendingRequestsAtom(thread))?.approvals ?? []).map((approval) => ({
          thread,
          title: child.title,
          approval,
        }));
      });
      if (
        next.length === previous.length &&
        next.every((entry, index) => {
          const old = previous[index]!;
          return (
            old.approval === entry.approval &&
            old.title === entry.title &&
            threadKey(old.thread) === threadKey(entry.thread)
          );
        })
      )
        return previous;
      previous = next;
      return next;
    });
  });
  const empty = Atom.make<ReadonlyArray<ChildThreadApproval>>([]);
  return (ref: ScopedThreadRef | null) => (ref === null ? empty : family(threadKey(ref)));
}
