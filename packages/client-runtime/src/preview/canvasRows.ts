import { resolveMediaSource } from "../mediaSource.ts";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { splitFilePathPosition } from "@t3tools/shared/fileLinks";
import {
  HTML_RENDER_COLUMN_WIDTH,
  htmlRenderFrameHeight,
  type HtmlRenderReference,
} from "@t3tools/shared/htmlRender";
import {
  classifyMarkdownImageSource,
  extractMarkdownLinkHrefs,
  normalizeMarkdownLinkDestination,
  splitMarkdownLinkSearchAndHash,
} from "@t3tools/shared/markdownLinks";
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";

/**
 * A thread's canvas is another view of its chat: each request whose replies showed pages,
 * images or videos becomes a row of them, titled by the request, with the agent's answer as a
 * note beside them. Replies with only words stay off it.
 */

type TurnItem = OrchestrationV2ProjectedTurnItem["item"];

export interface CanvasSize {
  readonly w: number;
  readonly h: number;
}

export type CanvasMedia = { readonly uri: string } | { readonly resource: AssetResource };

/**
 * What a visual adds once later requests have shown the same file: it stays where it first
 * appeared and changes there, as an item on a board does.
 */
interface CanvasVisualHistory {
  /** The chat item that last changed it: a new one means it changed. */
  readonly version?: string;
  /** The ids of its later copies, which comments made on them still point at. */
  readonly aliases?: ReadonlyArray<string>;
}

export interface PreviewFrame {
  readonly _tag: "preview";
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly html: string;
  readonly width: number;
  readonly height: number;
  readonly raster: boolean;
}

export type CanvasVisual = CanvasVisualHistory &
  (
    | {
        readonly kind: "render";
        readonly id: string;
        readonly title: string;
        readonly htmlRender: HtmlRenderReference;
        /** The file the agent rendered, when it named one. */
        readonly path: string | null;
      }
    | {
        readonly kind: "page";
        readonly id: string;
        readonly title: string;
        readonly resource: AssetResource | PreviewFrame;
      }
    | {
        readonly kind: "image" | "video";
        readonly id: string;
        readonly title: string;
        readonly media: CanvasMedia;
      }
  );

export interface CanvasNote {
  /** The chat message the note shows. */
  readonly itemId: string;
  readonly text: string;
}

export interface CanvasRow {
  /** The request's chat item, or the first item of a thread that starts without one. */
  readonly id: string;
  readonly request: string | null;
  readonly visuals: ReadonlyArray<CanvasVisual>;
  readonly note: CanvasNote | null;
}

export interface CanvasContext {
  readonly threadId: ThreadId;
  /** Relative links in replies are read from here. */
  readonly workspaceRoot: string | null;
  /** Pages its user duplicated, each shown just after the one it copies. */
  readonly copies?: ReadonlyArray<CanvasCopy>;
}

/**
 * A page its user duplicated on the canvas, to try changes on: a file of its own beside the
 * one it copies. This device keeps where it goes; once the agent changes it, so does the chat.
 */
export interface CanvasCopy {
  /** The copy's file, as an absolute path. */
  readonly path: string;
  /** The id of the visual it copies. */
  readonly of: string;
}

/** A duplicated page's id on the canvas, which its comments keep. */
export function copyVisualId(path: string): string {
  return `copy:${path}`;
}

/** The file a page frame shows, for copying: an HTML file, by its absolute path. */
export function pageFilePath(visual: CanvasVisual): string | null {
  const path =
    visual.kind === "render"
      ? visual.path
      : visual.kind === "page" && visual.resource._tag === "media-file"
        ? visual.resource.path
        : null;
  return path !== null && PAGE_PATH.test(path) ? path : null;
}

/**
 * Every id its comments may carry: those it had when the file showed before, and the one it has
 * as a duplicate, which a comment made on the device that duplicated it keeps.
 */
export function commentItemIds(visual: CanvasVisual): ReadonlyArray<string> {
  const path = pageFilePath(visual);
  return [...(visual.aliases ?? []), ...(path === null ? [] : [copyVisualId(path)])];
}

/** A duplicated page, as the canvas shows it before the agent has changed it. */
function copyVisual(copy: CanvasCopy, context: CanvasContext): CanvasVisual {
  return {
    kind: "page",
    id: copyVisualId(copy.path),
    title: fileName(copy.path),
    resource: { _tag: "media-file", threadId: context.threadId, path: copy.path },
  };
}

/** A visual and the file or address it shows, so a row shows each one once. */
interface FoundVisual {
  readonly visual: CanvasVisual;
  readonly key: string;
}

const PAGE_PATH = /\.html?$/i;
/** Markdown images in a note are already items on the canvas beside it. */
const MARKDOWN_IMAGE = /!\[(?:[^\]\\]|\\.)*\]\((?:[^()\s]|\([^()\s]*\))*(?:\s+"[^"]*")?\)/g;

function fileName(path: string): string {
  return path.split(/[\\/]/).at(-1) || path;
}

function isAbsolutePath(path: string): boolean {
  return path.startsWith("/") || /^[a-z]:[\\/]/i.test(path) || path.startsWith("\\\\");
}

/** A path from a tool, made absolute against the thread's folder. */
function absolutePath(path: string, workspaceRoot: string | null): string | null {
  if (isAbsolutePath(path)) return path;
  if (workspaceRoot === null) return null;
  return `${workspaceRoot.replace(/[\\/]+$/, "")}/${path.replace(/^\.?[\\/]+/, "")}`;
}

/** A page, image or video file on this computer, from a literal path. */
function visualFromFile(
  path: string,
  id: string,
  context: CanvasContext,
  relative: boolean,
): FoundVisual | null {
  if (PAGE_PATH.test(path)) {
    return {
      key: path,
      visual: {
        kind: "page",
        id,
        title: fileName(path),
        resource: {
          _tag: "media-file",
          threadId: context.threadId,
          path,
          ...(relative ? { hostOnly: true as const } : {}),
        },
      },
    };
  }
  const media = resolveMediaSource(path, {
    threadId: context.threadId,
    workspaceRoot: context.workspaceRoot,
    resolvedFilePath: path,
  });
  if (media === null || media.access !== "environment") return null;
  const resource = relative ? { ...media.resource, hostOnly: true as const } : media.resource;
  return { key: path, visual: { kind: media.kind, id, title: media.name, media: { resource } } };
}

/** The files a completed edit wrote; a deleted file has nothing to show. */
function writtenPaths(item: Extract<TurnItem, { readonly type: "file_change" }>): string[] {
  if (item.changes !== undefined && item.changes.length > 0) {
    return item.changes
      .filter((change) => !/^(delete|deleted|remove|removed)$/i.test(change.operation))
      .map((change) => change.path);
  }
  return [item.fileName];
}

function visualFromHref(href: string, id: string, context: CanvasContext): FoundVisual | null {
  const destination = normalizeMarkdownLinkDestination(href);
  if (PAGE_PATH.test(splitMarkdownLinkSearchAndHash(destination).path)) {
    const source = classifyMarkdownImageSource(destination, context.workspaceRoot);
    // A page on the web stays a link: the canvas shows the work on this computer.
    if (source._tag !== "WorkspaceFile") return null;
    const path = splitFilePathPosition(source.path).path;
    return {
      key: path,
      visual: {
        kind: "page",
        id,
        title: fileName(path),
        resource: {
          _tag: "media-file",
          threadId: context.threadId,
          path,
          ...(source.relative ? { hostOnly: true as const } : {}),
        },
      },
    };
  }
  const media = resolveMediaSource(href, {
    threadId: context.threadId,
    workspaceRoot: context.workspaceRoot,
  });
  if (media === null || media.access === "unavailable") return null;
  return media.access === "direct"
    ? {
        key: media.uri,
        visual: { kind: media.kind, id, title: media.name, media: { uri: media.uri } },
      }
    : {
        key: media.resource.path,
        visual: { kind: media.kind, id, title: media.name, media: { resource: media.resource } },
      };
}

function renderedPath(input: unknown): string | null {
  if (typeof input !== "object" || input === null) return null;
  const path = (input as { readonly path?: unknown }).path;
  return typeof path === "string" && path.length > 0 ? path : null;
}

/**
 * Each chat item's visuals and final note, by the folder they were read against. Items are immutable and keep
 * their identity while unchanged, so a streamed word re-reads only the message it lands in.
 */
interface CanvasContent {
  readonly visuals: ReadonlyArray<FoundVisual>;
  readonly answer: CanvasNote | null;
}
const contentByItem = new WeakMap<TurnItem, Map<string, CanvasContent>>();

function itemContent(item: TurnItem, context: CanvasContext): CanvasContent {
  const key = `${context.threadId}\u0000${context.workspaceRoot ?? ""}`;
  let byContext = contentByItem.get(item);
  if (byContext === undefined) {
    byContext = new Map();
    contentByItem.set(item, byContext);
  }
  const cached = byContext.get(key);
  if (cached !== undefined) return cached;
  let answer: CanvasNote | null = null;
  if (
    item.type === "assistant_message" &&
    !item.streaming &&
    item.phase !== "commentary" &&
    item.delivery !== "async"
  ) {
    const text = noteText(item.text, context);
    if (text) answer = { itemId: item.id, text };
  }
  const found = { visuals: readItemVisuals(item, context), answer };
  byContext.set(key, found);
  return found;
}

/** The visuals one chat item showed or wrote, in the order the chat shows them. */
function readItemVisuals(item: TurnItem, context: CanvasContext): ReadonlyArray<FoundVisual> {
  if (item.type === "dynamic_tool" && item.status === "completed") {
    const htmlRender = htmlRenderFromToolItem(item);
    if (htmlRender === undefined) return [];
    const named = renderedPath(item.input);
    const path = named === null ? null : absolutePath(named, context.workspaceRoot);
    return [
      {
        key: path ?? `render:${htmlRender.attachmentId}`,
        visual: { kind: "render", id: item.id, title: htmlRender.title, htmlRender, path },
      },
    ];
  }
  if (item.type === "file_change" && item.status === "completed") {
    return writtenPaths(item).flatMap((path, index) => {
      const absolute = absolutePath(path, context.workspaceRoot);
      if (absolute === null) return [];
      return visualFromFile(absolute, `${item.id}#${index}`, context, !isAbsolutePath(path)) ?? [];
    });
  }
  if (item.type !== "assistant_message" || !item.text.includes("](")) return [];
  return extractMarkdownLinkHrefs(item.text).flatMap(
    (href, index) => visualFromHref(href, `${item.id}#${index}`, context) ?? [],
  );
}

function noteText(text: string, context: CanvasContext): string {
  // Only strip whole lines that have their own destination on the board. Keep prose,
  // inline links and references to supporting documents in the explanation.
  return text
    .replace(MARKDOWN_IMAGE, "")
    .split("\n")
    .filter((line) => {
      const content = line.trim().replace(/^(?:[-*+]|\d+[.)])\s+/, "");
      if (/^(?:\*\*)?#\d+:\s*(?:\*\*)?\s*(?:done|not changed|question|answer):/i.test(content))
        return false;
      const link = /^\[[^\]]+\]\(((?:[^()\s]|\([^()\s]*\))+)\)$/.exec(content);
      return !link?.[1] || !visualFromHref(link[1], "", context);
    })
    .join("\n")
    .trim();
}

/**
 * A file an earlier request showed, shown again: it keeps its place and id, and takes the new
 * copy when the agent wrote or rendered it again. A reply that only links it changes nothing.
 */
function updatedVisual(shown: CanvasVisual, again: CanvasVisual, changed: boolean): CanvasVisual {
  const aliases = [...(shown.aliases ?? []), again.id];
  // Preserve the editable file and its section controls when chat also displays a render.
  const next = shown.kind === "page" && again.kind === "render" ? shown : again;
  return changed ? { ...next, id: shown.id, version: again.id, aliases } : { ...shown, aliases };
}

/**
 * The thread's visual work in rows, one for each request that showed something new. A file
 * appears once, where it first appeared; later requests that change it change it there.
 */
export function canvasRows(
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  context: CanvasContext,
): ReadonlyArray<CanvasRow> {
  const rows: CanvasRow[] = [];
  /** Where each file or address first appeared: its row's visuals, and its place there. */
  const placed = new Map<
    string,
    { readonly visuals: CanvasVisual[]; readonly rowIndex: number; readonly index: number }
  >();
  const copiesOf = new Map<string, CanvasCopy[]>();
  for (const copy of context.copies ?? []) {
    if (!PAGE_PATH.test(copy.path)) continue;
    const siblings = copiesOf.get(copy.of);
    if (siblings) siblings.push(copy);
    else copiesOf.set(copy.of, [copy]);
  }
  /** Puts a visual's copies right after it, and theirs after them. */
  const placeCopies = (
    into: { visuals: CanvasVisual[]; keys: Map<string, number> },
    id: string,
  ) => {
    for (const copy of copiesOf.get(id) ?? []) {
      if (placed.has(copy.path)) continue;
      const visual = copyVisual(copy, context);
      into.keys.set(copy.path, into.visuals.length);
      placed.set(copy.path, {
        visuals: into.visuals,
        rowIndex: rows.length,
        index: into.visuals.length,
      });
      into.visuals.push(visual);
      placeCopies(into, visual.id);
    }
  };
  let row: {
    id: string;
    request: string | null;
    visuals: CanvasVisual[];
    /** Where each file or address sits in `visuals`. */
    keys: Map<string, number>;
    answer: CanvasNote | null;
    edited: Set<number>;
  } | null = null;
  const finishRow = () => {
    if (row === null) return;
    const { id, request, visuals, answer, edited } = row;
    if (visuals.length > 0) {
      rows.push({ id, request, visuals, note: answer });
    } else if (answer && edited.size === 1) {
      // Edits replace a design in place. Keep its explanation current in that same row.
      const [index] = edited;
      if (index === undefined) return;
      const earlier = rows[index];
      if (earlier) rows[index] = { ...earlier, note: answer };
    }
  };
  for (const { item } of items) {
    if (item.type === "user_message") {
      finishRow();
      row = {
        id: item.id,
        request: item.text,
        visuals: [],
        keys: new Map(),
        answer: null,
        edited: new Set(),
      };
      continue;
    }
    row ??= {
      id: item.id,
      request: null,
      visuals: [],
      keys: new Map(),
      answer: null,
      edited: new Set(),
    };
    const content = itemContent(item, context);
    for (const found of content.visuals) {
      const earlier = placed.get(found.key);
      if (earlier !== undefined && earlier.visuals !== row.visuals) {
        const shownBefore = earlier.visuals[earlier.index];
        if (shownBefore !== undefined) {
          if (item.type !== "assistant_message") row.edited.add(earlier.rowIndex);
          earlier.visuals[earlier.index] = updatedVisual(
            shownBefore,
            found.visual,
            item.type !== "assistant_message",
          );
        }
        continue;
      }
      const shown = row.keys.get(found.key);
      if (shown === undefined) {
        row.keys.set(found.key, row.visuals.length);
        placed.set(found.key, {
          visuals: row.visuals,
          rowIndex: rows.length,
          index: row.visuals.length,
        });
        row.visuals.push(found.visual);
        placeCopies(row, found.visual.id);
      } else if (found.visual.kind === "render" && row.visuals[shown]?.kind === "page") {
        row.visuals[shown] = updatedVisual(row.visuals[shown], found.visual, false);
        placeCopies(row, found.visual.id);
      }
    }
    if (content.answer) row.answer = content.answer;
  }
  finishRow();
  return rows;
}

/** Relative links count without knowing the folder, so any path stands in for it. */
const DETECTION_ROOT = "/";

/**
 * The latest chat item that showed a visual, which a canvas opened since has shown. Changes
 * only when a new visual appears, so reading it on every streamed word costs no render.
 */
/** The visuals their user took off a thread's canvas, each with the version it had then. */
export type RemovedCanvasItems = Readonly<Record<string, string>>;

/** A visual's version as removal records it, so a later change brings it back. */
export function visualVersion(visual: CanvasVisual): string {
  return visual.version ?? "";
}

/** The rows without the visuals their user removed; a row left with none goes too. */
export function withoutRemoved(
  rows: ReadonlyArray<CanvasRow>,
  removed: RemovedCanvasItems,
): ReadonlyArray<CanvasRow> {
  if (Object.keys(removed).length === 0) return rows;
  return rows.flatMap((row) => {
    const visuals = row.visuals.filter((visual) => removed[visual.id] !== visualVersion(visual));
    if (visuals.length === row.visuals.length) return [row];
    return visuals.length === 0 ? [] : [{ ...row, visuals }];
  });
}

export function latestCanvasChangeId(
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): string | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]?.item;
    if (item === undefined) continue;
    const context = { threadId: item.threadId, workspaceRoot: DETECTION_ROOT };
    if (itemContent(item, context).visuals.length > 0) return item.id;
  }
  return null;
}

// Layout, in board px, as relate-canvas lays out a row.
export const CANVAS_LAYOUT = {
  gap: 80,
  /** Room above each visual for its name. */
  label: 64,
  blockGap: 160,
  wrap: 6000,
  titleFont: 64,
  titleHeight: 88,
  noteWidth: 720,
  pageWidth: 1280,
  pageHeight: 800,
  videoHeight: 720,
  maxImageWidth: 1280,
  /** A small image shows at least this long on its longer side; a drawing scales cleanly. */
  minImageSide: 240,
  minDrawingSide: 480,
  /** A row's title wraps at the row's width, or this when the row is narrower. */
  minTitleWidth: 1200,
  titleLines: 2,
} as const;

const TITLE_MAX_CHARS = 200;
/** Width of an average character of the title, as a share of its font size. */
const TITLE_CHAR_WIDTH = 0.56;

export type CanvasNode =
  | {
      readonly kind: "title";
      readonly id: string;
      readonly x: number;
      readonly y: number;
      readonly w: number;
      readonly h: number;
      readonly text: string;
    }
  | {
      readonly kind: "note";
      readonly id: string;
      readonly x: number;
      readonly y: number;
      readonly w: number;
      readonly h: number;
      readonly note: CanvasNote;
    }
  | {
      readonly kind: "visual";
      readonly id: string;
      readonly x: number;
      readonly y: number;
      readonly w: number;
      readonly h: number;
      readonly visual: CanvasVisual;
      readonly viewport?: CanvasSize;
    };

export interface CanvasPoint {
  readonly x: number;
  readonly y: number;
}

export function canResizePage(
  visual: CanvasVisual,
): visual is Extract<CanvasVisual, { kind: "page" }> {
  return visual.kind === "page" && (visual.resource._tag !== "preview" || !visual.resource.raster);
}

/** User-sized HTML frames reflow inside this viewport, independently of canvas zoom. */
export interface CanvasPlacement extends CanvasPoint {
  /** Absent keeps a capture at its original size. Null explicitly expands the document. */
  readonly viewport?: CanvasSize | null;
  /** Return an expanded reference to its old slot when switching back to a device. */
  readonly beforeExpand?: CanvasPoint;
}

/** A moved design starts its own row of variants. Skip occupied positions on that row. */
export function nextVariantPlacement(
  original: Extract<CanvasNode, { kind: "visual" }>,
  nodes: ReadonlyArray<CanvasNode>,
): CanvasPlacement {
  const { gap } = CANVAS_LAYOUT;
  let x = original.x + original.w + gap;
  const row = nodes
    .filter((node) => node.y < original.y + original.h && node.y + node.h > original.y)
    .sort((a, b) => a.x - b.x);
  for (const node of row) {
    if (node.x >= x + original.w + gap) break;
    x = Math.max(x, node.x + node.w + gap);
  }
  return { x, y: original.y, ...(original.viewport ? { viewport: original.viewport } : {}) };
}

/** A link in a message, `[label](href)`, which a title shows as its label. */
const MESSAGE_LINK = /\[((?:[^\]\\]|\\.)*)\]\([^)\s]*\)/g;

/** The request's first line, short enough to title a row. */
export function requestTitle(request: string | null): string | null {
  const line =
    request
      ?.replace(MESSAGE_LINK, (_link, label: string) => label.replace(/\\(.)/g, "$1"))
      .trim()
      .split("\n", 1)[0]
      ?.trim() ?? "";
  if (line.length === 0) return null;
  return line.length > TITLE_MAX_CHARS ? `${line.slice(0, TITLE_MAX_CHARS - 1).trimEnd()}…` : line;
}

/** The title's box: as wide as its text, wrapping at `maxWidth` onto at most two lines. */
function titleBox(text: string, maxWidth: number): { text: string; w: number; h: number } {
  const charWidth = CANVAS_LAYOUT.titleFont * TITLE_CHAR_WIDTH;
  const perLine = Math.max(8, Math.floor(maxWidth / charWidth));
  const length = [...text].length;
  const lines = Math.min(CANVAS_LAYOUT.titleLines, Math.ceil(length / perLine));
  const room = perLine * CANVAS_LAYOUT.titleLines;
  return {
    // Words wrap before the box is full, so a title that nearly fills it ends early.
    text:
      length > room
        ? `${[...text]
            .slice(0, room - 4)
            .join("")
            .trimEnd()}…`
        : text,
    w: lines > 1 ? maxWidth : Math.round(length * charWidth) + 8,
    h: lines * CANVAS_LAYOUT.titleHeight,
  };
}

/** A first guess at a note's height, until the canvas measures the rendered text. */
function estimatedNoteHeight(text: string): number {
  const charsPerLine = 38;
  const lines = text
    .split("\n")
    .reduce((sum, line) => sum + Math.max(1, Math.ceil([...line].length / charsPerLine)), 0);
  return 40 + lines * 41;
}

/** A visual's size before the canvas knows better. */
function defaultVisualSize(visual: CanvasVisual): CanvasSize {
  switch (visual.kind) {
    case "render":
      return {
        w: HTML_RENDER_COLUMN_WIDTH,
        h: htmlRenderFrameHeight(visual.htmlRender, HTML_RENDER_COLUMN_WIDTH),
      };
    case "page":
      return visual.resource._tag === "preview"
        ? { w: visual.resource.width, h: visual.resource.height }
        : { w: CANVAS_LAYOUT.pageWidth, h: CANVAS_LAYOUT.pageHeight };
    case "image":
      return { w: CANVAS_LAYOUT.pageWidth, h: CANVAS_LAYOUT.pageHeight };
    case "video":
      return { w: CANVAS_LAYOUT.pageWidth, h: CANVAS_LAYOUT.videoHeight };
  }
}

/**
 * An image or video at its own size, at most as wide as a desktop page; an icon-sized one is
 * enlarged so it can be seen next to pages.
 */
export function fitMediaSize(natural: CanvasSize, drawing = false): CanvasSize {
  const w = Math.max(1, natural.w);
  const h = Math.max(1, natural.h);
  const minSide = drawing ? CANVAS_LAYOUT.minDrawingSide : CANVAS_LAYOUT.minImageSide;
  const scale = Math.min(CANVAS_LAYOUT.maxImageWidth / w, Math.max(1, minSide / Math.max(w, h)));
  return { w: Math.round(w * scale), h: Math.round(h * scale) };
}

/** Whether an image is a drawing, which scales up without blurring. */
export function isDrawing(visual: CanvasVisual): boolean {
  return visual.kind === "image" && /\.svg$/i.test(visual.title);
}

/** Local revisions apply to one answer. The row key itself holds the user's own note. */
export function agentNoteKey(noteId: string, itemId: string): string {
  return `${noteId}:agent:${itemId}`;
}

const EMPTY_NOTE: CanvasNote = { itemId: "", text: "" };

export function noteNodeId(row: CanvasRow): string {
  return `${row.id}:note`;
}

/**
 * Where each row's title, visuals and note go: rows stack in chat order, each a line of its
 * visuals that wraps when it grows too wide. An item the user moved stays where they put it,
 * and the rest keep their places around it.
 */
export function layoutCanvas(
  rows: ReadonlyArray<CanvasRow>,
  sizes: ReadonlyMap<string, CanvasSize>,
  moved: Readonly<Record<string, CanvasPlacement>>,
  textEdits?: Readonly<Record<string, string>>,
): ReadonlyArray<CanvasNode> {
  const nodes: CanvasNode[] = [];
  const at = (id: string, x: number, y: number) => moved[id] ?? { x, y };
  let top = 0;
  for (const row of rows) {
    // The row's items first, from its top, so the title can wrap at the row's width.
    type Placed = { readonly x: number; readonly y: number; readonly size: CanvasSize } & (
      | { readonly kind: "visual"; readonly visual: CanvasVisual }
      | { readonly kind: "note"; readonly note: CanvasNote }
    );
    const items: Placed[] = [];
    let x = 0;
    let lineTop = CANVAS_LAYOUT.label;
    let lineHeight = 0;
    let rowWidth = 0;
    const place = (
      size: CanvasSize,
      item:
        | { readonly kind: "visual"; readonly visual: CanvasVisual }
        | { readonly kind: "note"; readonly note: CanvasNote },
    ) => {
      if (x > 0 && x + size.w > CANVAS_LAYOUT.wrap) {
        lineTop += lineHeight + CANVAS_LAYOUT.gap + CANVAS_LAYOUT.label;
        x = 0;
        lineHeight = 0;
      }
      items.push({ ...item, x, y: lineTop, size });
      rowWidth = Math.max(rowWidth, x + size.w);
      x += size.w + CANVAS_LAYOUT.gap;
      lineHeight = Math.max(lineHeight, size.h);
    };
    for (const visual of row.visuals) {
      // Expanding a browser capture should not push the chat designs down the board.
      const capture = visual.kind === "page" && visual.resource._tag === "preview";
      const size = capture
        ? defaultVisualSize(visual)
        : (sizes.get(visual.id) ?? defaultVisualSize(visual));
      place(size, { kind: "visual", visual });
    }
    const noteId = noteNodeId(row);
    // A compact writing affordance also works for file-only turns. A captured browser
    // reference has its own annotations and must keep its original fit.
    if (row.note || row.visuals.some((v) => v.kind !== "page" || v.resource._tag !== "preview")) {
      const note = row.note ?? EMPTY_NOTE;
      const size =
        sizes.get(noteId) ??
        (row.note || textEdits?.[noteId]
          ? {
              w: CANVAS_LAYOUT.noteWidth,
              h: estimatedNoteHeight(note.text || textEdits?.[noteId] || ""),
            }
          : { w: 240, h: 80 });
      place(size, { kind: "note", note });
    }

    const request = requestTitle(row.request);
    if (request !== null) {
      const id = `${row.id}:title`;
      const title = titleBox(
        textEdits?.[id] ?? request,
        Math.max(rowWidth, CANVAS_LAYOUT.minTitleWidth),
      );
      nodes.push({
        kind: "title",
        id,
        ...at(id, 0, top),
        w: title.w,
        h: title.h,
        text: textEdits?.[id] ? request : title.text,
      });
      top += title.h + CANVAS_LAYOUT.gap;
    }
    for (const item of items) {
      const id = item.kind === "note" ? noteId : item.visual.id;
      // Apply the viewport after placement so a resize never moves another design.
      const { x, y } = at(id, item.x, top + item.y);
      const chosen = moved[id]?.viewport;
      const viewport =
        item.kind === "visual" && canResizePage(item.visual)
          ? chosen === undefined && item.visual.resource._tag === "preview"
            ? item.size
            : chosen
          : undefined;
      const { w, h } = viewport ?? (chosen === null ? sizes.get(id) : undefined) ?? item.size;
      const box = { id, x, y, w, h, ...(viewport ? { viewport } : {}) };
      nodes.push(
        item.kind === "note"
          ? { kind: "note", ...box, note: item.note }
          : { kind: "visual", ...box, visual: item.visual },
      );
    }
    top += lineTop + lineHeight + CANVAS_LAYOUT.blockGap;
  }
  return nodes;
}

export interface CanvasBounds {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** The items a box on the canvas touches, in reading order: down the rows, then across. */
export function nodesTouching(
  nodes: ReadonlyArray<CanvasNode>,
  box: CanvasBounds,
): ReadonlyArray<CanvasNode> {
  return nodes
    .filter(
      (node) =>
        node.x < box.x + box.w &&
        node.x + node.w > box.x &&
        node.y < box.y + box.h &&
        node.y + node.h > box.y,
    )
    .sort((a, b) => a.y - b.y || a.x - b.x);
}

export function canvasBounds(nodes: ReadonlyArray<CanvasNode>): CanvasBounds | null {
  if (nodes.length === 0) return null;
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const node of nodes) {
    left = Math.min(left, node.x);
    top = Math.min(top, node.y - (node.kind === "visual" ? CANVAS_LAYOUT.label : 0));
    right = Math.max(right, node.x + node.w);
    bottom = Math.max(bottom, node.y + node.h);
  }
  return { x: left, y: top, w: right - left, h: bottom - top };
}
