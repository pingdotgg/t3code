import {
  formatComposerContextReference,
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import {
  PreviewAnnotationContextRecord,
  COMPOSER_CONTEXT_PREVIEW_COMMENT_MAX_CHARS,
  COMPOSER_CONTEXT_PAGE_URL_MAX_CHARS,
} from "@t3tools/contracts/composerContext";
import * as Schema from "effect/Schema";
import { COMPOSER_CONTEXT_SHORT_STRING_MAX_CHARS } from "@t3tools/contracts/composerContext";
import { type OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { type PreviewAnnotationPayload } from "@t3tools/contracts/ipc";
import * as DateTime from "effect/DateTime";

import type { CanvasPoint, CanvasVisual } from "@t3tools/client-runtime/preview/canvas-rows";
import {
  PAGE_ANCHOR_TEXT_CHARS,
  type PageAnchor,
  type PageBox,
  type CanvasDraft,
  type PickedPageElement,
} from "./canvasPageBridge.ts";

/**
 * A comment on a canvas item reaches the agent as T3's preview annotation: the item's file,
 * the comment, and the element under its pin. Its id says which item and where, so the pin is
 * found again in the chat, which keeps every message's annotations.
 */

const COMMENT_ID_PREFIX = "canvas";
const COMMENT_ID = /^canvas:(\d+(?:\.\d+)?),(\d+(?:\.\d+)?):([A-Za-z0-9._~-]+):(.+)$/;
/** Separates the details after a comment id's nonce; none of them contains it. */
const DETAIL_MARK = "~";
/** Marks a comment on several items, whose ids follow encoded, a space between each. */
const FRAMES_MARK = "m";
/** The longest a comment's id can be, as the chat keeps it. */
const COMMENT_ID_MAX_CHARS = COMPOSER_CONTEXT_SHORT_STRING_MAX_CHARS;
/** The longest quote a comment keeps of the words it is on. */
const QUOTE_MAX_CHARS = 160;

/** Where a pin sits on its item, as shares of its width and height. */
export interface CanvasCommentSpot {
  readonly itemId: string;
  readonly at: CanvasPoint;
}

/** A part of an item, as shares of its width and height. */
export interface CanvasArea {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** A place a comment points at on its item: a spot, or an area dragged out on it. */
export type CanvasMark =
  | { readonly kind: "spot"; readonly at: CanvasPoint }
  | { readonly kind: "area"; readonly area: CanvasArea };

/**
 * Where a comment on a page was made, in the page's px: the part of the page its frame showed,
 * and where the element it is on started. Its pin follows them as the page changes.
 */
export interface CanvasPagePlace {
  readonly frame: PageBox;
  readonly anchor: CanvasPoint | null;
}

/** Where a page is now: the part its frame shows, and where its comments' elements start. */
export interface CanvasPageLayout {
  readonly frame: PageBox;
  /** By selector; null where the element is gone or its words changed. */
  readonly anchors: Readonly<Record<string, CanvasPoint | null>>;
}

/** A comment asks for a change, or asks a question the agent answers without changing files. */
export type CanvasCommentKind = "change" | "question";

/** Everything a comment's id keeps, so its pin is drawn again from the chat alone. */
export interface CanvasCommentDetails extends CanvasCommentSpot {
  /** The number its pin shows, and the agent answers it by; older comments have none. */
  readonly number: number | null;
  readonly kind: CanvasCommentKind;
  /** The places it points at, the first one at its pin; empty for a single spot. */
  readonly marks: ReadonlyArray<CanvasMark>;
  /** The words it is on, when it was made from selected text. */
  readonly quote: string | null;
  /** A reply in the thread of the comment with its number, rather than a comment of its own. */
  readonly followUp: boolean;
  /** Where on its page it was made; comments on other items, and older ones, have none. */
  readonly page: CanvasPagePlace | null;
  /** The other items a comment on several is on, as a whole; its pin is on the first. */
  readonly frames: ReadonlyArray<string>;
}

/**
 * Where a comment is: waiting in the message box, sent, being worked on by the agent, or
 * answered by a reply after it.
 */
export type CanvasCommentStatus = "queued" | "sent" | "working" | "answered";

/**
 * What the agent said it did about one comment, from its line for it in the reply: done,
 * left as it was, a question back, or the answer to a question.
 */
export type CanvasCommentOutcomeKind = "done" | "not-changed" | "question" | "answer";

export interface CanvasCommentOutcome {
  readonly kind: CanvasCommentOutcomeKind | null;
  readonly text: string;
}

/** One message in a comment's thread: the user's words, and the agent's answer to them. */
export interface CanvasCommentEntry {
  readonly annotationId: string;
  readonly comment: string;
  readonly status: CanvasCommentStatus;
  /** When it was sent, or put in the message box. */
  readonly time: string | null;
  /** The agent's answer to the message that sent it, as plain text. */
  readonly reply: string | null;
  /** The agent's line about this comment in that answer, when it gave one. */
  readonly outcome: CanvasCommentOutcome | null;
}

/**
 * A comment and its thread. It is known by its first message; where it stands and what the
 * agent last said come from its latest one.
 */
export interface CanvasCommentPin extends CanvasCommentDetails {
  readonly annotationId: string;
  readonly preview?: { readonly url: string; readonly title: string };
  readonly number: number;
  /** What its first message said. */
  readonly comment: string;
  readonly status: CanvasCommentStatus;
  /** What the pin points at on a page, such as `<h1> "Ride the Wave"`. */
  readonly target: string | null;
  /** The element its pin moves with on a page. */
  readonly anchor: PageAnchor | null;
  readonly time: string | null;
  readonly reply: string | null;
  readonly outcome: CanvasCommentOutcome | null;
  /** Its first message, then each reply in its thread. */
  readonly entries: ReadonlyArray<CanvasCommentEntry>;
}

function clampShare(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function share(value: number): string {
  return clampShare(value).toFixed(4);
}

function shares(values: ReadonlyArray<number>): string {
  return values.map((value) => Number(share(value)).toString()).join("_");
}

function readShares(text: string, count: number): number[] | null {
  const values = text.split("_").map(Number);
  return values.length === count && values.every((value) => Number.isFinite(value))
    ? values.map(clampShare)
    : null;
}

function ints(values: ReadonlyArray<number>): string {
  return values.map((value) => Math.round(value)).join("_");
}

function readInts(text: string, count: number): number[] | null {
  const values = text.split("_").map(Number);
  return values.length === count && values.every((value) => Number.isInteger(value))
    ? values
    : null;
}

function encodeQuote(text: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeQuote(text: string): string | null {
  try {
    const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
    return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
  } catch {
    return null;
  }
}

/** The spot its pin sits on: a spot itself, or an area's top right corner. */
export function markPinSpot(mark: CanvasMark): CanvasPoint {
  return mark.kind === "spot"
    ? mark.at
    : { x: clampShare(mark.area.x + mark.area.w), y: clampShare(mark.area.y) };
}

/**
 * Words a page supplied, made safe to quote in what the agent reads: on one line, and with no
 * straight quote that could end the quotation and read as part of the instruction around it.
 */
function pageText(text: string): string {
  return text.replace(/\s+/g, " ").replaceAll('"', "\u201d").trim();
}

/** A comment quotes at most this much of the words it is on. */
function shortQuote(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > QUOTE_MAX_CHARS ? `${line.slice(0, QUOTE_MAX_CHARS - 1).trimEnd()}…` : line;
}

export function canvasCommentId(
  spot: CanvasCommentSpot,
  nonce: string,
  details: Partial<Omit<CanvasCommentDetails, keyof CanvasCommentSpot>> = {},
): string {
  const parts = [nonce.toLowerCase().replace(/[^a-z0-9]/g, "")];
  if (details.number != null) parts.push(`n${Math.max(1, Math.round(details.number))}`);
  if (details.kind === "question") parts.push("q");
  const marks = details.marks ?? [];
  // A lone spot is the pin itself; anything more is kept, the first one at the pin.
  if (marks.length > 1 || marks[0]?.kind === "area") {
    for (const mark of marks) {
      parts.push(
        mark.kind === "spot"
          ? `p${shares([mark.at.x, mark.at.y])}`
          : `r${shares([mark.area.x, mark.area.y, mark.area.w, mark.area.h])}`,
      );
    }
  }
  if (details.quote) parts.push(`t${encodeQuote(shortQuote(details.quote))}`);
  if (details.followUp) parts.push("f");
  if (details.page) {
    const { frame, anchor } = details.page;
    parts.push(`g${ints([frame.x, frame.y, frame.w, frame.h])}`);
    if (anchor) parts.push(`e${ints([anchor.x, anchor.y])}`);
  }
  const head = `${COMMENT_ID_PREFIX}:${share(spot.at.x)},${share(spot.at.y)}:`;
  const frames = details.frames ?? [];
  // Preserve the primary item and nonce before optional geometry. Never split an encoded
  // quote or a selector across the contract's short-string boundary.
  const primary = frames.length ? encodeURIComponent(spot.itemId) : spot.itemId;
  const suffix = frames.length ? `${DETAIL_MARK}${FRAMES_MARK}:${primary}` : `:${primary}`;
  let id = head + parts[0];
  if (id.length + suffix.length > COMMENT_ID_MAX_CHARS) {
    // Even the raw path may be too long. Send the comment without a recoverable pin.
    return (id + ":unplaced").slice(0, COMMENT_ID_MAX_CHARS);
  }
  for (const part of parts.slice(1)) {
    if (id.length + 1 + part.length + suffix.length <= COMMENT_ID_MAX_CHARS)
      id += DETAIL_MARK + part;
  }
  id += suffix;
  for (const frame of frames) {
    const next = encodeURIComponent(frame);
    if (id.length + 1 + next.length > COMMENT_ID_MAX_CHARS) break;
    id = `${id} ${next}`;
  }
  return id;
}

/** The items a comment on several is on, from its id's end; null when it is not readable. */
function readFrames(text: string): ReadonlyArray<string> | null {
  try {
    const ids = text.split(" ").map(decodeURIComponent);
    return ids.every((id) => id.length > 0) ? ids : null;
  } catch {
    return null;
  }
}

export function parseCanvasCommentId(id: string): CanvasCommentDetails | null {
  const match = COMMENT_ID.exec(id);
  if (match === null) return null;
  let number: number | null = null;
  let kind: CanvasCommentKind = "change";
  let quote: string | null = null;
  let followUp = false;
  let frame: PageBox | null = null;
  let anchor: CanvasPoint | null = null;
  let several = false;
  const marks: CanvasMark[] = [];
  for (const part of match[3]!.split(DETAIL_MARK).slice(1)) {
    const value = part.slice(1);
    switch (part[0]) {
      case "n": {
        const parsed = Number(value);
        if (Number.isInteger(parsed) && parsed > 0) number = parsed;
        break;
      }
      case "q":
        kind = "question";
        break;
      case "p": {
        const at = readShares(value, 2);
        if (at) marks.push({ kind: "spot", at: { x: at[0]!, y: at[1]! } });
        break;
      }
      case "r": {
        const area = readShares(value, 4);
        if (area) {
          marks.push({
            kind: "area",
            area: { x: area[0]!, y: area[1]!, w: area[2]!, h: area[3]! },
          });
        }
        break;
      }
      case "t":
        quote = decodeQuote(value);
        break;
      case "f":
        followUp = true;
        break;
      case "g": {
        const box = readInts(value, 4);
        if (box && box[2]! > 0 && box[3]! > 0) {
          frame = { x: box[0]!, y: box[1]!, w: box[2]!, h: box[3]! };
        }
        break;
      }
      case "e": {
        const at = readInts(value, 2);
        if (at) anchor = { x: at[0]!, y: at[1]! };
        break;
      }
      case FRAMES_MARK:
        several = value === "";
        break;
    }
  }
  const ids = several ? readFrames(match[4]!) : [match[4]!];
  if (ids === null) return null;
  return {
    itemId: ids[0]!,
    frames: ids.slice(1),
    at: { x: Number(match[1]), y: Number(match[2]) },
    number,
    kind,
    marks,
    quote,
    followUp,
    page: frame === null ? null : { frame, anchor },
  };
}

/** After a reload, only a unique preview with a verifiable element can reclaim a pin. */
export function previewForPin(pin: CanvasCommentPin, visuals: ReadonlyArray<CanvasVisual>) {
  const preview = pin.preview;
  if (!preview || !pin.anchor?.text || pin.marks.length || pin.frames.length) return null;
  const matches = visuals.filter(
    (visual) =>
      visual.kind === "page" &&
      visual.resource._tag === "preview" &&
      !visual.resource.raster &&
      visual.resource.url === preview.url,
  );
  // A live prototype can change its title without navigating. Use the title to
  // distinguish variants, then let the page verify the selector and original text.
  if (matches.length === 1) return matches[0]!.id;
  const title = preview.title.replace(/^[A-Z] · /, "");
  const named = matches.filter((visual) => visual.title.replace(/^[A-Z] · /, "") === title);
  return named.length === 1 ? named[0]!.id : null;
}

/**
 * A pin on a page, where what it points at is now: it moves with its element, or, with that
 * gone, keeps its place on the page however the page's frame has changed.
 */
export function placeOnPage(pin: CanvasCommentPin, layout: CanvasPageLayout): CanvasCommentPin {
  const { page } = pin;
  const { frame } = layout;
  if (page === null || frame.w <= 0 || frame.h <= 0) return pin;
  const then = page.anchor;
  const now = pin.anchor === null ? null : (layout.anchors[pin.anchor.selector] ?? null);
  const dx = then !== null && now !== null ? now.x - then.x : 0;
  const dy = then !== null && now !== null ? now.y - then.y : 0;
  const { point, place } = pageProjection(page.frame, frame, dx, dy);
  return {
    ...pin,
    at: point(pin.at),
    marks: pin.marks.map(place),
    page: { frame, anchor: then !== null && now !== null ? now : then },
  };
}

/** Project saved marks from their original page viewport into the visible one. */
export function pageProjection(source: PageBox, frame: PageBox, dx = 0, dy = 0) {
  const point = (at: CanvasPoint): CanvasPoint => ({
    x: (source.x + at.x * source.w + dx - frame.x) / frame.w,
    y: (source.y + at.y * source.h + dy - frame.y) / frame.h,
  });
  const place = (mark: CanvasMark): CanvasMark => {
    if (mark.kind === "spot") return { kind: "spot", at: point(mark.at) };
    const from = point({ x: mark.area.x, y: mark.area.y });
    return {
      kind: "area",
      area: {
        x: clampShare(from.x),
        y: clampShare(from.y),
        w: clampShare(from.x + (mark.area.w * source.w) / frame.w) - clampShare(from.x),
        h: clampShare(from.y + (mark.area.h * source.h) / frame.h) - clampShare(from.y),
      },
    };
  };
  return { point, place };
}

/** The number for a new comment: one after the highest any pin shows. */
export function nextCanvasCommentNumber(pins: ReadonlyArray<{ readonly number: number }>): number {
  return pins.reduce((highest, pin) => Math.max(highest, pin.number), 0) + 1;
}

/** Where the item's work lives, for the agent to open: its file, or its address. */
function visualLocation(visual: CanvasVisual): string {
  switch (visual.kind) {
    case "render":
      return visual.path ?? `T3 html_render "${visual.title}"`;
    case "page":
      if (visual.resource._tag === "preview") return visual.resource.url;
      return visual.resource._tag === "media-file" || visual.resource._tag === "workspace-file"
        ? visual.resource.path
        : visual.title;
    case "image":
    case "video":
      if ("uri" in visual.media) return visual.media.uri;
      return ("path" in visual.media.resource ? visual.media.resource.path : null) ?? visual.title;
  }
}

function percent(value: number): number {
  return Math.round(Math.min(1, Math.max(0, value)) * 100);
}

function targetName(tagName: string, text: string): string {
  // A tag a page made up, such as a custom element's, is still only a name.
  const tag = /^[a-z][a-z0-9-]{0,40}$/i.test(tagName) ? tagName.toLowerCase() : "element";
  const line = pageText(text);
  const short = line.length > 40 ? `${line.slice(0, 39).trimEnd()}…` : line;
  return short ? `<${tag}> "${short}"` : `<${tag}>`;
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  "#39": "'",
  nbsp: " ",
};

/** The text an element's HTML shows. */
function htmlText(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_entity, name: string) => ENTITIES[name] ?? "");
}

function savedTarget(
  element: { readonly tagName?: unknown; readonly htmlPreview?: unknown } | undefined,
) {
  if (typeof element?.tagName !== "string") return null;
  const html = typeof element.htmlPreview === "string" ? element.htmlPreview : "";
  return targetName(element.tagName, htmlText(html));
}

/** The element a pin moves with: the first one its comment is on, by selector and words. */
function savedAnchor(
  element: { readonly selector?: unknown; readonly htmlPreview?: unknown } | undefined,
): PageAnchor | null {
  if (typeof element?.selector !== "string" || element.selector === "") return null;
  const html = typeof element.htmlPreview === "string" ? element.htmlPreview : "";
  return {
    selector: element.selector,
    text: htmlText(html).replace(/\s+/g, "").slice(0, PAGE_ANCHOR_TEXT_CHARS),
  };
}

/** A place on a page as the agent reads it, in the page's px. */
export interface CanvasPageRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** A place a new comment points at, with what the page found there. */
export interface CanvasCommentTarget {
  readonly mark: CanvasMark;
  /** The elements there: the one under a spot, or those inside an area. */
  readonly elements: ReadonlyArray<PickedPageElement>;
  /** Where an area is on its page, when the item is a page. */
  readonly pageRect: CanvasPageRect | null;
}

/** The most elements one comment hands the agent. */
const COMMENT_ELEMENTS_MAX = 8;

function placeText(target: CanvasCommentTarget): string {
  const { mark } = target;
  if (mark.kind === "spot") {
    return `the spot ${percent(mark.at.x)}% from the left and ${percent(mark.at.y)}% from the top`;
  }
  const { area } = mark;
  const across = `${percent(area.x)}–${percent(area.x + area.w)}% across`;
  const down = `${percent(area.y)}–${percent(area.y + area.h)}% down`;
  const rect = target.pageRect;
  const px =
    rect === null
      ? ""
      : ` (page px x ${Math.round(rect.x)}–${Math.round(rect.x + rect.w)}, y ${Math.round(rect.y)}–${Math.round(rect.y + rect.h)})`;
  return `the area ${across} and ${down}${px}`;
}

function placesText(targets: ReadonlyArray<CanvasCommentTarget>): string {
  if (targets.length === 1) return placeText(targets[0]!);
  const places = targets.map((target, index) => `(${index + 1}) ${placeText(target)}`);
  return `${targets.length} places: ${places.join("; ")}`;
}

/**
 * What the agent reads about where a comment is, and how to answer it: on a line of its own,
 * so the comment's pin shows its own answer.
 */
function commentBrief(input: {
  readonly visual: CanvasVisual;
  readonly number: number;
  readonly kind: CanvasCommentKind;
  readonly targets: ReadonlyArray<CanvasCommentTarget>;
  readonly quote: string | null;
}): string {
  const tag = `#${input.number}`;
  const section = input.targets
    .flatMap((target) => target.elements)
    .find((element) => element.section)?.section;
  const within = section ? `, in its section "${pageText(section)}"` : "";
  const on = `on the canvas ${input.visual.kind} at ${placesText(input.targets)}${within}`;
  const words = input.quote ? `, on the words "${pageText(shortQuote(input.quote))}"` : "";
  return input.kind === "question"
    ? // oxlint-disable-next-line t3code/no-untranslated-copy -- an instruction sent to the agent
      `${input.visual.title}: canvas comment ${tag}, a question: answer it without editing files for this question. Handle separate change requests independently. It is ${on}${words}. In your reply, answer it on a line starting "${tag}: Answer:".`
    : // oxlint-disable-next-line t3code/no-untranslated-copy -- an instruction sent to the agent
      `${input.visual.title}: canvas comment ${tag}, a change request ${on}${words}. In your reply, give it a line starting "${tag}: Done:" with what you changed, "${tag}: Not changed:" with why, or "${tag}: Question:" with what you need to know.`;
}

export function canvasCommentAnnotation(input: {
  readonly visual: CanvasVisual;
  /** On a page: the part of it the item's frame showed, in its px. */
  readonly pageFrame?: PageBox | null;
  readonly targets: ReadonlyArray<CanvasCommentTarget>;
  readonly kind: CanvasCommentKind;
  readonly number: number;
  /** The words the comment is on, when it was made from selected text. */
  readonly quote: string | null;
  readonly comment: string;
  readonly nonce: string;
  readonly now: DateTime.Utc;
}): PreviewAnnotationPayload {
  const { visual, targets } = input;
  const first = targets[0];
  const at = first === undefined ? { x: 0, y: 0 } : markPinSpot(first.mark);
  const location = visualLocation(visual);
  const createdAt = DateTime.formatIso(input.now);
  const seen = new Set<string>();
  const elements = targets
    .flatMap((target) => target.elements)
    .filter((element) => {
      const key = element.selector ?? element.htmlPreview;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, COMMENT_ELEMENTS_MAX);
  // The first element is the one its pin moves with, and the one the chat keeps first.
  // A drawn rectangle belongs to the page, not to an arbitrary child inside it.
  const anchor =
    !(visual.kind === "page" && visual.resource._tag === "preview") &&
    first?.mark.kind === "spot" &&
    first.elements[0]?.selector
      ? { x: first.elements[0].rect.x, y: first.elements[0].rect.y }
      : null;
  const id = canvasCommentId({ itemId: visual.id, at }, input.nonce, {
    number: input.number,
    kind: input.kind,
    marks: targets.map((target) => target.mark),
    quote: input.quote,
    page: input.pageFrame ? { frame: input.pageFrame, anchor } : null,
  });
  return {
    id,
    pageUrl: location,
    pageTitle: commentBrief({
      visual,
      number: input.number,
      kind: input.kind,
      targets,
      quote: input.quote,
    }),
    comment: input.comment.trim(),
    elements: elements.map((element, index) => ({
      id: `${input.nonce}-element-${index + 1}`,
      element: {
        pageUrl: location,
        pageTitle: visual.title,
        tagName: element.tagName,
        selector: element.selector,
        htmlPreview: element.htmlPreview,
        componentName: null,
        source: null,
        stack: [],
        styles: element.styles,
        pickedAt: createdAt,
      },
      rect: {
        x: element.rect.x,
        y: element.rect.y,
        width: element.rect.w,
        height: element.rect.h,
      },
    })),
    regions: targets.flatMap((target, index) => {
      if (target.mark.kind !== "area") return [];
      // A page's area in its px; any other item's as shares of its size.
      const rect = target.pageRect ?? target.mark.area;
      return [
        {
          id: `${input.nonce}-area-${index + 1}`,
          rect: { x: rect.x, y: rect.y, width: rect.w, height: rect.h },
        },
      ];
    }),
    strokes: [],
    styleChanges: [],
    screenshot: null,
    createdAt,
  };
}

/** The items a comment on several is on, for the agent: each one's name and file. */
function itemsText(visuals: ReadonlyArray<CanvasVisual>): string {
  return visuals.map((visual) => `${visual.title} (${visualLocation(visual)})`).join("; ");
}

/** How the agent answers a comment: on a line of its own, so its pin shows the answer. */
function answerText(tag: string, kind: CanvasCommentKind | "follow-up"): string {
  switch (kind) {
    case "question":
      // oxlint-disable-next-line t3code/no-untranslated-copy -- an instruction sent to the agent
      return `In your reply, answer it on a line starting "${tag}: Answer:".`;
    case "change":
      // oxlint-disable-next-line t3code/no-untranslated-copy -- an instruction sent to the agent
      return `In your reply, give it a line starting "${tag}: Done:" with what you changed, "${tag}: Not changed:" with why, or "${tag}: Question:" with what you need to know.`;
    case "follow-up":
      // oxlint-disable-next-line t3code/no-untranslated-copy -- an instruction sent to the agent
      return `In your reply, give it a line starting "${tag}: Done:" with what you changed, "${tag}: Not changed:" with why, "${tag}: Question:" with what you need to know, or "${tag}: Answer:" when it only asks something.`;
  }
}

/**
 * One comment on several items as a whole, such as frames selected together. Its pin is on the
 * first, at `at`; the agent is told every item's file, before how to answer, then the list.
 */
export function canvasGroupCommentAnnotation(input: {
  readonly visuals: ReadonlyArray<CanvasVisual>;
  /** Where its pin sits on the first item, as shares of its size. */
  readonly at: CanvasPoint;
  readonly kind: CanvasCommentKind;
  readonly number: number;
  readonly comment: string;
  readonly nonce: string;
  readonly now: DateTime.Utc;
}): PreviewAnnotationPayload {
  const [first, ...others] = input.visuals;
  if (first === undefined) throw new Error("A comment needs an item to be on.");
  const tag = `#${input.number}`;
  const count = input.visuals.length;
  const what =
    input.kind === "question"
      ? `a question about ${count} canvas items together: answer it without editing files for this question. Handle separate change requests independently`
      : `a change request for ${count} canvas items together, each in its own file`;
  return {
    id: canvasCommentId({ itemId: first.id, at: input.at }, input.nonce, {
      number: input.number,
      kind: input.kind,
      frames: others.map((visual) => visual.id),
    }),
    pageUrl: visualLocation(first),
    // oxlint-disable-next-line t3code/no-untranslated-copy -- an instruction sent to the agent
    pageTitle: `Canvas comment ${tag}, ${what}. ${answerText(tag, input.kind)} The items: ${itemsText(input.visuals)}.`,
    comment: input.comment.trim(),
    elements: [],
    regions: [],
    strokes: [],
    styleChanges: [],
    screenshot: null,
    createdAt: DateTime.formatIso(input.now),
  };
}

/** The places a comment points at: its marks, or, for a single spot, its pin's spot. */
function commentMarks(pin: CanvasCommentPin): ReadonlyArray<CanvasMark> {
  return pin.marks.length > 0 ? pin.marks : [{ kind: "spot", at: pin.at }];
}

/** The first line of a comment, short enough to remind the agent which one it was. */
function commentGist(comment: string): string {
  const line = comment.split("\n", 1)[0]!.trim();
  return line.length > 120 ? `${line.slice(0, 119).trimEnd()}…` : line;
}

/**
 * A reply in a comment's thread: it keeps the comment's number and places, so the agent knows
 * what it follows up, and answers it on the comment's own line again.
 */
export function canvasCommentFollowUp(input: {
  readonly visual: CanvasVisual;
  /** For a comment on several items, the others it is on, as the canvas shows them. */
  readonly others?: ReadonlyArray<CanvasVisual>;
  readonly pin: CanvasCommentPin;
  readonly comment: string;
  readonly nonce: string;
  readonly now: DateTime.Utc;
}): PreviewAnnotationPayload {
  const { visual, pin } = input;
  const tag = `#${pin.number}`;
  if (pin.frames.length > 0) {
    const visuals = [visual, ...(input.others ?? [])];
    return {
      id: canvasCommentId({ itemId: pin.itemId, at: pin.at }, input.nonce, {
        number: pin.number,
        kind: pin.kind,
        followUp: true,
        frames: pin.frames,
      }),
      pageUrl: visualLocation(visual),
      // oxlint-disable-next-line t3code/no-untranslated-copy -- an instruction sent to the agent
      pageTitle: `A follow-up on canvas comment ${tag} ("${commentGist(pin.comment)}"), on ${pin.frames.length + 1} canvas items together. ${answerText(tag, "follow-up")} The items: ${itemsText(visuals)}.`,
      comment: input.comment.trim(),
      elements: [],
      regions: [],
      strokes: [],
      styleChanges: [],
      screenshot: null,
      createdAt: DateTime.formatIso(input.now),
    };
  }
  const targets = commentMarks(pin).map((mark) => ({ mark, elements: [], pageRect: null }));
  const on = `on the canvas ${visual.kind} at ${placesText(targets)}`;
  const what = pin.quote
    ? `, on the words "${pageText(shortQuote(pin.quote))}"`
    : pin.target
      ? `, on ${pin.target}`
      : "";
  return {
    id: canvasCommentId({ itemId: pin.itemId, at: pin.at }, input.nonce, {
      number: pin.number,
      kind: pin.kind,
      marks: pin.marks,
      quote: pin.quote,
      followUp: true,
      page: pin.page,
    }),
    pageUrl: visualLocation(visual),
    // oxlint-disable-next-line t3code/no-untranslated-copy -- an instruction sent to the agent
    pageTitle: `${visual.title}: a follow-up on canvas comment ${tag} ("${commentGist(pin.comment)}"), ${on}${what}. In your reply, give it a line starting "${tag}: Done:" with what you changed, "${tag}: Not changed:" with why, "${tag}: Question:" with what you need to know, or "${tag}: Answer:" when it only asks something.`,
    comment: input.comment.trim(),
    elements: [],
    regions: [],
    strokes: [],
    styleChanges: [],
    screenshot: null,
    createdAt: DateTime.formatIso(input.now),
  };
}

interface AnnotationRecord {
  readonly pageUrl?: string;
  readonly pageTitle?: string | null;
  readonly kind: "preview-annotation";
  readonly annotationId: string;
  readonly comment: string;
  readonly elements?: ReadonlyArray<{
    readonly tagName?: unknown;
    readonly selector?: unknown;
    readonly htmlPreview?: unknown;
  }>;
}

function isAnnotationRecord(value: unknown): value is AnnotationRecord {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record.kind === "preview-annotation" &&
    typeof record.annotationId === "string" &&
    typeof record.comment === "string"
  );
}

const MARKDOWN_IMAGE = /!\[[^\]]*\]\([^)]*\)/g;
const MARKDOWN_LINK = /\[((?:[^\]\\]|\\.)*)\]\([^)]*\)/g;

/** A reply's words without its markdown: links read as their labels. */
export function replyText(markdown: string): string {
  return markdown
    .replace(MARKDOWN_IMAGE, "")
    .replace(MARKDOWN_LINK, (_link, label: string) => label.replace(/\\(.)/g, "$1"))
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/(\*\*|__|`)/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Multiple comments can arrive while the same run is still preparing its answer. */
function answerAfter(
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  index: number,
): string | null {
  const start = items[index]?.item;
  const runId = start?.type === "user_message" ? start.runId : null;
  let answer: string | null = null;
  for (let next = index + 1; next < items.length; next += 1) {
    const { item } = items[next]!;
    if (item.type === "user_message" && (answer !== null || !runId || item.runId !== runId)) break;
    if (
      item.type === "assistant_message" &&
      !item.streaming &&
      item.phase !== "commentary" &&
      item.delivery !== "async"
    ) {
      answer = item.text;
    }
  }
  const text = answer === null ? "" : replyText(answer);
  return text.length > 0 ? text : null;
}

/** A reply's line about a numbered comment, such as `#3: Done: made it 56px`. */
const OUTCOME_LINE =
  /^[\s>]*(?:[-*•+]\s+|\d+[.)]\s+)?(?:comment\s+)?#(\d+)(?![\d\w])\s*[:.)\u2014–-]?\s*(.*)$/i;
const OUTCOME_KIND = /^(done|not changed|question|answer)\b\s*[:.\u2014–-]?\s*/i;

const OUTCOME_KINDS: Record<string, CanvasCommentOutcomeKind> = {
  done: "done",
  "not changed": "not-changed",
  question: "question",
  answer: "answer",
};

/**
 * The agent's line about comment `number` in its reply, with the lines that continue it up to
 * a blank line or the next comment's; null when the reply has no line for it.
 */
export function commentOutcome(reply: string, number: number): CanvasCommentOutcome | null {
  // Some agents put several numbered results in a single paragraph.
  const lines = reply.split(
    /\n|(?<=[^\s*•+-])[ \t]+(?=#\d+:\s*(?:done|not changed|question|answer):)/i,
  );
  const start = lines.findIndex((line) => Number(OUTCOME_LINE.exec(line)?.[1]) === number);
  if (start === -1) return null;
  const parts = [OUTCOME_LINE.exec(lines[start]!)![2]!.trim()];
  for (const line of lines.slice(start + 1)) {
    if (line.trim().length === 0 || OUTCOME_LINE.test(line)) break;
    parts.push(line.trim());
  }
  const text = parts.join(" ").trim();
  const kind = OUTCOME_KIND.exec(text);
  const said = kind === null ? text : text.slice(kind[0].length).trim();
  return {
    kind: kind === null ? null : (OUTCOME_KINDS[kind[1]!.toLowerCase()] ?? null),
    text: said.length > 0 ? said : text,
  };
}

type PinFields = Pick<
  CanvasCommentPin,
  "preview" | "comment" | "status" | "target" | "anchor" | "time" | "reply"
>;

/**
 * The thread's canvas comments, sent then waiting, each once. Sent ones are worked on while
 * their run is current and answered once a reply follows. Older ones are numbered by their
 * place. A follow-up joins the thread of the latest comment with its number.
 */
export function canvasCommentPins(
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  queued: ReadonlyArray<PreviewAnnotationPayload>,
  activeRunId: string | null = null,
): ReadonlyArray<CanvasCommentPin> {
  const found: Array<
    PinFields & { readonly annotationId: string; readonly details: CanvasCommentDetails }
  > = [];
  const seen = new Set<string>();
  const add = (
    annotationId: string,
    fields: PinFields,
    source: { pageUrl?: string; pageTitle?: string | null },
  ) => {
    if (seen.has(annotationId)) return;
    const details = parseCanvasCommentId(annotationId);
    if (details === null) return;
    seen.add(annotationId);
    const preview =
      source.pageUrl &&
      source.pageTitle?.includes(": canvas comment #") &&
      /^https?:/.test(source.pageUrl)
        ? { url: source.pageUrl, title: source.pageTitle.split(": canvas comment #", 1)[0]! }
        : null;
    found.push({ ...fields, annotationId, details, ...(preview ? { preview } : {}) });
  };
  items.forEach(({ item }, index) => {
    if (item.type !== "user_message") return;
    // Most messages carry no canvas comment: their replies are not read, which on a long
    // thread would be every answer, again on each streamed word.
    if (!(item.context?.records ?? []).some(isAnnotationRecord)) return;
    const working = item.runId !== null && item.runId === activeRunId;
    const reply = working ? null : answerAfter(items, index);
    const status: CanvasCommentStatus = working ? "working" : reply ? "answered" : "sent";
    const time = DateTime.formatIso(item.startedAt ?? item.updatedAt);
    for (const record of item.context?.records ?? []) {
      if (!isAnnotationRecord(record)) continue;
      add(
        record.annotationId,
        {
          comment: record.comment,
          status,
          target: savedTarget(record.elements?.[0]),
          anchor: savedAnchor(record.elements?.[0]),
          time,
          reply,
        },
        record,
      );
    }
  });
  for (const annotation of queued) {
    add(
      annotation.id,
      {
        comment: annotation.comment,
        status: "queued",
        target: savedTarget(annotation.elements[0]?.element),
        anchor: savedAnchor(annotation.elements[0]?.element),
        time: annotation.createdAt,
        reply: null,
      },
      annotation,
    );
  }
  const pins: CanvasCommentPin[] = [];
  for (const { annotationId, details, ...fields } of found) {
    const number = details.number ?? pins.length + 1;
    const entry: CanvasCommentEntry = {
      annotationId,
      comment: fields.comment,
      status: fields.status,
      time: fields.time,
      reply: fields.reply,
      outcome: fields.reply === null ? null : commentOutcome(fields.reply, number),
    };
    const thread = details.followUp ? pins.findLastIndex((pin) => pin.number === number) : -1;
    const pin = pins[thread];
    if (pin === undefined) {
      pins.push({
        ...details,
        ...fields,
        annotationId,
        number,
        outcome: entry.outcome,
        entries: [entry],
      });
      continue;
    }
    pins[thread] = {
      ...pin,
      status: entry.status,
      time: entry.time,
      reply: entry.reply,
      outcome: entry.outcome,
      entries: [...pin.entries, entry],
    };
  }
  return pins;
}

// Treat WebView messages as untrusted. The native owner supplies the identity and can
// only add a draft to its own thread. No command, file path or attachment is accepted.
const isCanvasDraft = Schema.is(
  Schema.Struct({
    url: Schema.String.check(Schema.isMaxLength(COMPOSER_CONTEXT_PAGE_URL_MAX_CHARS)),
    comment: Schema.String.check(Schema.isMaxLength(COMPOSER_CONTEXT_PREVIEW_COMMENT_MAX_CHARS)),
    kind: Schema.Literals(["question", "change"]),
    area: Schema.optional(
      Schema.Struct({ x: Schema.Number, y: Schema.Number, w: Schema.Number, h: Schema.Number }),
    ),
    x: Schema.Number,
    y: Schema.Number,
    width: Schema.Number,
    height: Schema.Number,
    selector: Schema.NullOr(Schema.String.check(Schema.isMaxLength(2048))),
    tag: Schema.NullOr(Schema.String.check(Schema.isMaxLength(64))),
    text: Schema.String.check(Schema.isMaxLength(200)),
  }),
);
const validRecord = Schema.is(PreviewAnnotationContextRecord);

export function mobileCanvasComment(value: unknown, nonce: string) {
  if (!isCanvasDraft(value)) return null;
  const { url, comment, kind, area, x, y, width, height, selector, tag, text }: CanvasDraft = value;
  if (
    !comment.trim() ||
    !/^(?:https?:\/\/|file:\/\/\/)/i.test(url) ||
    ![x, y].every((n) => n >= 0 && n <= 1) ||
    ![width, height].every((n) => Number.isInteger(n) && n > 0 && n <= 60000)
  )
    return null;
  if (
    area &&
    !(
      area.x >= 0 &&
      area.y >= 0 &&
      area.w > 0 &&
      area.h > 0 &&
      area.x + area.w <= 1 &&
      area.y + area.h <= 1
    )
  )
    return null;
  const annotationId = canvasCommentId({ itemId: nonce, at: { x, y } }, nonce, {
    kind,
    marks: area ? [{ kind: "area", area }] : [],
  });
  const record: PreviewAnnotationContextRecord = {
    version: 1,
    kind: "preview-annotation",
    annotationId,
    contextId: toKindScopedComposerContextId("preview-annotation", nonce),
    pageUrl: url,
    pageTitle: null,
    styleChanges: [],
    label: sanitizeComposerContextLabel(comment.trim().slice(0, 64), "preview-annotation"),
    targetSummary: area
      ? `${width} × ${height}, area at (${Math.round(area.x * width)}, ${Math.round(area.y * height)}) sized ${Math.round(area.w * width)} × ${Math.round(area.h * height)} px`
      : `${width} × ${height}, ${Math.round(x * 100)}% from left, ${Math.round(y * 100)}% from top`,
    comment: `${kind === "question" ? "Question" : "Change"}: ${comment.trim()}`,
    ...(tag && selector
      ? {
          elements: [
            {
              pageUrl: url,
              pageTitle: null,
              tagName: tag,
              selector,
              htmlPreview: text,
              componentName: null,
              source: null,
              styles: "",
            },
          ],
          elementIds: [nonce],
        }
      : {}),
  };
  if (!validRecord(record)) return null;
  return { record, reference: formatComposerContextReference(record) };
}
