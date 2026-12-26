import * as DateTime from "effect/DateTime";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { AuthFilesystemWriteScope } from "@t3tools/contracts/auth";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type PreviewAnnotationPayload } from "@t3tools/contracts/ipc";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  MessageCircleIcon,
  PinIcon,
  MinusIcon,
  PlusIcon,
  EraserIcon,
  FrameIcon,
  Undo2Icon,
} from "lucide-react";
import {
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  memo,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useComposerDraftStore, useComposerPreviewAnnotations } from "~/composerDraftStore";
import { useStableCallback } from "~/hooks/useStableCallback";
import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "~/components/ui/empty";
import { observeResize } from "~/lib/observeResize";
import { cn, randomUUID } from "~/lib/utils";
import { useThreadVisibleTurnItems } from "~/state/entities";
import { useEnvironmentScope } from "~/state/session";
import {
  ABOVE_PAGES,
  CanvasToolbar,
  type CanvasTool,
  CommentCard,
  CommentComposer,
  ResolvedCommentsButton,
  SelectionCommentButton,
  COMMENT_CURSOR,
} from "./CanvasCommentViews";
import {
  type CanvasArea,
  canvasCommentAnnotation,
  canvasCommentFollowUp,
  canvasGroupCommentAnnotation,
  type CanvasCommentKind,
  type CanvasCommentPin,
  canvasCommentPins,
  type CanvasMark,
  type CanvasPageLayout,
  markPinSpot,
  nextCanvasCommentNumber,
  pageProjection,
  placeOnPage,
  previewForPin,
} from "@t3tools/client-runtime/preview/canvas-comments";
import {
  samePageBox,
  hoverPageElement,
  clearPagePick,
  PAGE_MAX_HEIGHT,
  type PageAnchor,
  type PageBox,
  type PageSelection,
  type PickedPageElement,
  readPageMessage,
  requestPageArea,
  requestPagePick,
} from "@t3tools/client-runtime/preview/canvas-page-bridge";
import {
  CANVAS_LAYOUT,
  copyVisualId,
  nextVariantPlacement,
  type CanvasBounds,
  canvasBounds,
  type CanvasNode,
  type CanvasPoint,
  type CanvasPlacement,
  type CanvasRow,
  canvasRows,
  type CanvasSize,
  type CanvasVisual,
  canResizePage,
  layoutCanvas,
  nodesTouching,
  visualVersion,
  withoutRemoved,
  commentItemIds,
} from "@t3tools/client-runtime/preview/canvas-rows";
import {
  type CanvasHistory,
  canvasHistory,
  freshVisuals,
  type ShownBefore,
  shownKey,
} from "@t3tools/client-runtime/preview/canvas-arrival";
import { useOwnerWindow, isElementOfAnyWindow } from "~/lib/ownerWindow";
import { useEarlierDesigns } from "./canvasChanges";
import { duplicablePath } from "@t3tools/client-runtime/preview/canvas-copies";
import { duplicatePageFile } from "./duplicatePage";
import {
  useCanvasCopies,
  useMovedCanvasItems,
  useRemovedCanvasItems,
  useResolvedCanvasComments,
  useThreadViewStore,
} from "./threadViewStore";
import { CanvasNodeView } from "./CanvasNodeView";
import {
  type Camera,
  fitCamera,
  zoomAround,
  liveItems,
  isOnScreen,
} from "@t3tools/client-runtime/preview/canvas-camera";

/** A mouse wheel notch zooms about 10%; a trackpad pinch sends many small deltas. */
const MAX_ZOOM_DELTA = 10;
/** As in relate-canvas: a name hides once the room above its item is under 5 px on screen. */
const LABEL_FADE_SCREEN_PX = 5;
/**
 * A frame's name keeps its size on screen; a row's title zooms with the canvas. Zoomed out, the
 * names would run into the title, which is too small to read by then, so it hides.
 */
const FRAME_NAME_SCREEN_PX = 22;
/** Screen px a press must travel before it moves an item rather than clicking it. */
const DRAG_THRESHOLD = 3;
/** Where the pin of a comment on several frames sits on the first, in screen px from its corner. */
const GROUP_PIN_INSET = { x: 6, y: 30 };
const NO_ANCHORS: ReadonlyArray<PageAnchor> = [];
const NO_PINS: ReadonlyArray<CanvasCommentPin> = [];
const NO_MARKS: ReadonlyArray<CanvasMark> = [];
const NO_RESOLVED: Readonly<Record<string, true>> = {};

/** How many threads keep where their canvas was left; the oldest is forgotten first. */
const REMEMBERED_THREADS = 50;

interface RememberedView {
  readonly camera: Camera | null;
  /** What the canvas showed when it was last open; later visuals are pointed out. */
  readonly known?: ShownBefore;
  /** Sizes measured last time, so reopening does not shift items while they load. */
  readonly sizes?: ReadonlyMap<string, CanvasSize>;
}

/**
 * Where each thread's canvas was left, so a trip to Chat and back keeps the view.
 * Device state for this tab only: a reload starts from the fit again.
 */
const rememberedViews = new Map<string, RememberedView>();

function rememberView(threadId: string, update: (view: RememberedView) => RememberedView) {
  const view = rememberedViews.get(threadId) ?? { camera: null };
  rememberedViews.delete(threadId);
  rememberedViews.set(threadId, update(view));
  for (const oldest of rememberedViews.keys()) {
    if (rememberedViews.size <= REMEMBERED_THREADS) break;
    rememberedViews.delete(oldest);
  }
}

/** The view counts as moving until this long after its last wheel event. */
const GESTURE_SETTLE_MS = 150;
/**
 * A zoom that drops this many frames shows pages by their colours while the view zooms, from then
 * on. Each zoom step makes every sandboxed page redraw at the new scale in its own process, and
 * no hint keeps its old pixels (`will-change`, a compositor animation or a view-transition
 * snapshot do not); a fast device keeps up, a slower one or a heavy page does not.
 */
const ZOOM_DROPPED_FRAMES = 3;
/**
 * Pages stand in only once a zoom runs on (a pinch, a spun wheel), not for one wheel notch, and
 * stay so through a short pause in it, so they do not flash between their two looks.
 */
const ZOOM_STEPS_BEFORE_STAND_INS = 3;
const ZOOM_STAND_IN_SETTLE_MS = 300;
/**
 * Stand-ins hold for the pages that dropped the frames, and for this long: then the next zoom
 * measures again, so lighter pages, or a device that is less busy, zoom live again.
 */
const STAND_INS_RECHECK_MS = 60_000;

/** Each item as an earlier render had it while it is the same, so an unchanged frame skips. */
function useSteadyNodes(nodes: ReadonlyArray<CanvasNode>): ReadonlyArray<CanvasNode> {
  const [kept, setKept] = useState(nodes);
  const steady = reuseUnchanged(kept, nodes);
  if (steady !== kept) setKept(steady);
  return steady;
}

function reuseUnchanged(
  previous: ReadonlyArray<CanvasNode>,
  next: ReadonlyArray<CanvasNode>,
): ReadonlyArray<CanvasNode> {
  const byId = new Map(previous.map((node) => [node.id, node]));
  let same = previous.length === next.length;
  const reused = next.map((node, index) => {
    const before = byId.get(node.id);
    const kept = before !== undefined && sameNode(before, node) ? before : node;
    if (kept !== previous[index]) same = false;
    return kept;
  });
  return same ? previous : reused;
}

function sameNode(a: CanvasNode, b: CanvasNode): boolean {
  if (a.kind !== b.kind || a.id !== b.id) return false;
  if (a.x !== b.x || a.y !== b.y || a.w !== b.w || a.h !== b.h) return false;
  if (a.kind === "visual" && b.kind === "visual" && Boolean(a.viewport) !== Boolean(b.viewport))
    return false;
  if (a.kind === "title" && b.kind === "title") return a.text === b.text;
  if (a.kind === "note" && b.kind === "note")
    return a.note === b.note || (a.note.itemId === b.note.itemId && a.note.text === b.note.text);
  // Avoid serializing megabytes of offline page markup when the board moves.
  if (
    a.kind === "visual" &&
    b.kind === "visual" &&
    a.visual.kind === "page" &&
    b.visual.kind === "page" &&
    a.visual.resource._tag === "preview"
  ) {
    return a.visual.resource === b.visual.resource && a.visual.title === b.visual.title;
  }
  const before = nodeContent(a);
  const after = nodeContent(b);
  return before === after || JSON.stringify(before) === JSON.stringify(after);
}

function nodeContent(node: CanvasNode) {
  return node.kind === "title" ? node.text : node.kind === "note" ? node.note : node.visual;
}

function samePoint(a: CanvasPoint | null | undefined, b: CanvasPoint | null | undefined): boolean {
  if (a === b) return true;
  return Boolean(a && b && a.x === b.x && a.y === b.y);
}

function samePageLayout(a: CanvasPageLayout | undefined, b: CanvasPageLayout): boolean {
  if (a === b) return true;
  if (!a || !samePageBox(a.frame, b.frame)) return false;
  const aKeys = Object.keys(a.anchors);
  const bKeys = Object.keys(b.anchors);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((key) => key in b.anchors && samePoint(a.anchors[key], b.anchors[key]));
}

function sameMark(a: CanvasMark, b: CanvasMark): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind) return false;
  if (a.kind === "spot" && b.kind === "spot") return samePoint(a.at, b.at);
  return (
    a.kind === "area" &&
    b.kind === "area" &&
    a.area.x === b.area.x &&
    a.area.y === b.area.y &&
    a.area.w === b.area.w &&
    a.area.h === b.area.h
  );
}

function sameMarks(a: ReadonlyArray<CanvasMark>, b: ReadonlyArray<CanvasMark>): boolean {
  return a === b || (a.length === b.length && a.every((mark, index) => sameMark(mark, b[index]!)));
}

function sameAnchors(a: ReadonlyArray<PageAnchor>, b: ReadonlyArray<PageAnchor>): boolean {
  return (
    a === b ||
    (a.length === b.length &&
      a.every(
        (anchor, index) => anchor.selector === b[index]!.selector && anchor.text === b[index]!.text,
      ))
  );
}

// Only the marker uses this cache. The open conversation reads the full, current pin.
function sameCommentPin(a: CanvasCommentPin, b: CanvasCommentPin): boolean {
  return (
    a === b ||
    (a.annotationId === b.annotationId &&
      a.number === b.number &&
      a.status === b.status &&
      a.kind === b.kind &&
      a.comment === b.comment &&
      samePoint(a.at, b.at) &&
      sameMarks(a.marks, b.marks))
  );
}

function samePinList(
  a: ReadonlyArray<CanvasCommentPin>,
  b: ReadonlyArray<CanvasCommentPin>,
): boolean {
  return (
    a === b || (a.length === b.length && a.every((pin, index) => sameCommentPin(pin, b[index]!)))
  );
}

/** Reuses unchanged per-node arrays so updating one frame never invalidates its siblings. */
function reuseRecordValues<T>(
  previous: Readonly<Record<string, T>>,
  next: Readonly<Record<string, T>>,
  same: (a: T, b: T) => boolean,
): Readonly<Record<string, T>> {
  const prevKeys = Object.keys(previous);
  const nextKeys = Object.keys(next);
  let allSame = prevKeys.length === nextKeys.length;
  const merged: Record<string, T> = {};
  for (const key of nextKeys) {
    const value = next[key]!;
    if (key in previous && same(previous[key]!, value)) {
      merged[key] = previous[key]!;
    } else {
      merged[key] = value;
      allSame = false;
    }
  }
  return allSame ? previous : merged;
}

function useSteadyRecord<T>(
  next: Readonly<Record<string, T>>,
  same: (a: T, b: T) => boolean,
): Readonly<Record<string, T>> {
  const [kept, setKept] = useState(next);
  const steady = reuseRecordValues(kept, next, same);
  if (steady !== kept) setKept(steady);
  return steady;
}

function useSteadyPoint(next: CanvasPoint | null): CanvasPoint | null {
  const [kept, setKept] = useState(next);
  if (samePoint(kept, next)) return kept;
  setKept(next);
  return next;
}

/**
 * Resolves pins and page anchors per node outside BoardCanvas's camera loop so pan and zoom
 * skip map construction and per-node props stay referentially stable across sibling frames.
 */
function useBoardPins(input: {
  readonly nodes: ReadonlyArray<CanvasNode>;
  readonly pins: ReadonlyArray<CanvasCommentPin>;
  readonly resolved: Readonly<Record<string, true>>;
  readonly showResolved: boolean;
  readonly previewRow: CanvasRow | null;
  readonly pageLayouts: Readonly<Record<string, CanvasPageLayout>>;
  readonly openPinId: string | null;
}) {
  const { nodes, pins, resolved, showResolved, previewRow, pageLayouts, openPinId } = input;
  const shownPins = pins.filter((pin) => showResolved || !resolved[pin.annotationId]);
  const pinOwners = new Map(
    nodes.flatMap((node) =>
      node.kind === "visual"
        ? [node.id, ...commentItemIds(node.visual)].map((id) => [id, node.id] as const)
        : [],
    ),
  );
  const recovered = new Map<string, string>();
  if (previewRow) {
    for (const pin of shownPins) {
      if (pinOwners.has(pin.itemId)) continue;
      const id = previewForPin(pin, previewRow.visuals);
      if (id) recovered.set(pin.annotationId, id);
    }
  }
  const previewIds = new Set(previewRow?.visuals.map((visual) => visual.id));
  const followsPreview = (pin: CanvasCommentPin) =>
    recovered.has(pin.annotationId) ||
    (previewIds.has(pin.itemId) && pin.marks[0]?.kind !== "area");
  const pinNodeId = (pin: CanvasCommentPin) =>
    recovered.get(pin.annotationId) ?? pinOwners.get(pin.itemId) ?? pin.itemId;
  const placedPins = shownPins.flatMap((pin) => {
    const layout = pageLayouts[pinNodeId(pin)];
    if (followsPreview(pin) && pin.anchor) {
      const corner = layout?.anchors[pin.anchor.selector];
      if (!corner || !layout) return [];
      return [{ ...pin, at: { x: corner.x / layout.frame.w, y: corner.y / layout.frame.h } }];
    }
    const placed = layout === undefined ? pin : placeOnPage(pin, layout);
    const { x, y } = placed.at;
    if (x < 0 || x > 1 || y < 0 || y > 1) return [];
    return [placed];
  });
  const pinGroups: Record<string, CanvasCommentPin[]> = {};
  for (const pin of placedPins) {
    const owner = pinNodeId(pin);
    const list = pinGroups[owner];
    if (list) list.push(pin);
    else pinGroups[owner] = [pin];
  }
  const anchorSets: Record<string, Record<string, PageAnchor>> = {};
  for (const pin of shownPins) {
    if (pin.anchor === null || (!pin.page?.anchor && !followsPreview(pin))) continue;
    const owner = pinNodeId(pin);
    const bySelector = anchorSets[owner];
    if (bySelector) bySelector[pin.anchor.selector] = pin.anchor;
    else anchorSets[owner] = { [pin.anchor.selector]: pin.anchor };
  }
  const anchorGroups: Record<string, ReadonlyArray<PageAnchor>> = {};
  for (const [id, bySelector] of Object.entries(anchorSets)) {
    anchorGroups[id] = Object.values(bySelector);
  }
  const openPin =
    openPinId === null ? null : (placedPins.find((pin) => pin.annotationId === openPinId) ?? null);
  const openPinOwnerId = openPin === null ? null : pinNodeId(openPin);
  const pinsOn = useSteadyRecord(pinGroups, samePinList);
  const anchorsOn = useSteadyRecord(anchorGroups, sameAnchors);
  return { pinOwners, pinsOn, anchorsOn, openPin, openPinOwnerId };
}

function sameSize(a: CanvasSize | undefined, b: CanvasSize): boolean {
  return a !== undefined && Math.abs(a.w - b.w) < 2 && Math.abs(a.h - b.h) < 2;
}

// The preview tab owns unsent notes. Do not keep detached windows alive or persist page data.
export interface CanvasNotebook {
  readonly labels: Map<string, string>;
  readonly comments: Map<string, CommentDraft>;
  readonly replies: Map<string, string>;
}

interface BoardViewProps {
  readonly previewRow: CanvasRow | null;
  readonly livePreviewId: string | null;
  readonly onOpenPreview: () => void;
  readonly notebook: CanvasNotebook;
  readonly onPin: (() => void) | undefined;
  readonly onRemovePreview: (ids: ReadonlySet<string>) => void;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** The thread's folder: its own worktree, or the project's checkout. */
  readonly workspaceRoot: string | null;
  /** A draft has no chat yet, so its canvas is empty. */
  readonly draft: boolean;
  /** Changes whenever the thread's workspace may have; pages and images re-read then. */
  readonly workspaceRevision: string | null;
  /** Height the floating composer covers at the bottom, kept clear when fitting. */
  readonly bottomInset: number;
  /** Sends a comment on a canvas item now, with what the message box holds. */
  readonly onSendComment: (annotation: PreviewAnnotationPayload) => void;
  /** The run the agent is working on, if any: comments sent in it are being worked on. */
  readonly activeRunId: string | null;
}

/** A place a comment being written points at, and what its page found there. */
interface DraftPlace {
  readonly mark: CanvasMark;
  /** The page's answer to this place carries it. */
  readonly requestId: string;
  readonly elements: ReadonlyArray<PickedPageElement>;
  readonly pageRect: PageBox | null;
}

/** A comment being written, at its pin: the first of its places. */
interface CommentDraft {
  readonly itemId: string;
  /** For a comment on several frames as a whole, the frames after the first. */
  readonly others: ReadonlyArray<string>;
  /** The page's frame, asked for the elements at its places. */
  readonly frame: Window | null;
  /** The part of the page its frame showed, in the page's px, so its pin follows the page. */
  readonly pageFrame: PageBox | null;
  readonly places: ReadonlyArray<DraftPlace>;
  /** The words it is on, when it was made from selected text. */
  readonly quote: string | null;
  readonly kind: CanvasCommentKind;
  readonly text: string;
}

function randomId(): string {
  return randomUUID().slice(0, 8);
}

const draftId = (draft: CommentDraft) => draft.places[0]!.requestId;

/** Words selected in a page in use, offered for a comment. */
interface SelectedWords {
  readonly nodeId: string;
  readonly frame: Window;
  readonly selection: PageSelection;
  /** The words' box on their item, as shares of its size. */
  readonly area: CanvasArea;
  /** Where the offer goes, on the canvas. */
  readonly left: number;
  readonly top: number;
}

/** An item's box on screen. */
interface ItemBox {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/** The offer to comment on selected words, about this size on screen. */
const SELECTION_OFFER_WIDTH = 104;
const SELECTION_OFFER_HEIGHT = 30;
/** A frame's label row on screen, which a selection's Comment button sits above. */
const SELECTION_LABEL_HEIGHT = 24;

function clampShare(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/** A box on screen as shares of an item's box on screen. */
function areaOn(
  item: ItemBox,
  box: {
    readonly left: number;
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
  },
): CanvasArea {
  const x = clampShare((box.left - item.left) / item.width);
  const y = clampShare((box.top - item.top) / item.height);
  return {
    x,
    y,
    w: clampShare((box.right - item.left) / item.width) - x,
    h: clampShare((box.bottom - item.top) / item.height) - y,
  };
}

/**
 * A thread's Canvas view: another view of its chat. Each request whose replies showed pages,
 * images or videos is a row of them, with the agent's answer beside them.
 */
// Memoized: the chat re-renders as the agent streams, and the canvas has nothing to redo then.
export const BoardView = memo(function BoardView(props: BoardViewProps) {
  // Hooks first: React Compiler caches no value that is used on both sides of a hook call.
  const readRef: ScopedThreadRef = { environmentId: props.environmentId, threadId: props.threadId };
  const items = useThreadVisibleTurnItems(props.draft ? null : readRef);
  const loadEarlier = useEarlierDesigns(props.draft ? null : readRef);
  const copies = useCanvasCopies(readRef);
  const removed = useRemovedCanvasItems(readRef);
  const queued = useComposerPreviewAnnotations(readRef);
  const threadRef = readRef;
  const allRows = [
    ...(props.previewRow ? [props.previewRow] : []),
    ...canvasRows(items, {
      threadId: props.threadId,
      workspaceRoot: props.workspaceRoot,
      copies,
    }),
  ];
  const history = canvasHistory(items, copies);
  const rows = withoutRemoved(allRows, removed);
  const removedCount = countVisuals(allRows) - countVisuals(rows);
  const pins = canvasCommentPins(items, queued, props.activeRunId);

  return (
    <div data-board-view className="absolute inset-0 z-10 flex flex-col bg-background">
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-muted/40 motion-safe:transition-opacity motion-safe:duration-150 motion-safe:starting:opacity-0">
        {rows.length === 0 && loadEarlier ? (
          <Button
            size="sm"
            variant="outline"
            className="absolute top-3 self-center"
            onClick={loadEarlier}
          >
            <T>Load earlier designs</T>
          </Button>
        ) : null}
        {rows.length === 0 && removedCount > 0 ? (
          <CanvasCleared threadRef={threadRef} count={removedCount} />
        ) : rows.length === 0 ? (
          <CanvasEmpty threadId={scopedThreadKey(threadRef)} newest={history.newest} />
        ) : (
          <BoardCanvas
            key={props.threadId}
            {...props}
            threadRef={threadRef}
            rows={rows}
            pins={pins}
            loadEarlier={loadEarlier}
            removedCount={removedCount}
            history={history}
          />
        )}
      </div>
    </div>
  );
});

function countVisuals(rows: ReadonlyArray<CanvasRow>): number {
  return rows.reduce((count, row) => count + row.visuals.length, 0);
}

/** Everything was taken off the canvas: the chat and the files still have it. */
function CanvasCleared(props: { readonly threadRef: ScopedThreadRef; readonly count: number }) {
  const restoreItems = useThreadViewStore((state) => state.restoreItems);
  return (
    <div className="flex flex-1 items-center justify-center p-6 pb-40">
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <FrameIcon />
          </EmptyMedia>
          <EmptyTitle>
            <T>Canvas cleared</T>
          </EmptyTitle>
          <EmptyDescription>
            <T>
              The pages are still in the chat and in their files. New ones the agent shows appear
              here.
            </T>
          </EmptyDescription>
        </EmptyHeader>
        <Button variant="outline" size="sm" onClick={() => restoreItems(props.threadRef)}>
          <Undo2Icon />
          <T>
            Bring back <Var>{props.count}</Var>
          </T>
        </Button>
      </Empty>
    </div>
  );
}

function CanvasEmpty(props: { readonly threadId: string; readonly newest: number | null }) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records outside React that this canvas was seen empty, so the first visuals to arrive are pointed out; not before the chat has loaded
  useEffect(() => {
    if (props.newest === null) return;
    const newest = props.newest;
    rememberView(props.threadId, (view) => ({ ...view, known: { keys: new Set(), newest } }));
  }, [props.threadId, props.newest]);
  return (
    <div className="flex flex-1 items-center justify-center p-6 pb-40">
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <FrameIcon />
          </EmptyMedia>
          <EmptyTitle>
            <T>Nothing to see yet</T>
          </EmptyTitle>
          <EmptyDescription>
            <T>
              Pages, images and videos the agent shows in this chat appear here, one row for each
              request.
            </T>
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    </div>
  );
}

/** Items being moved together: the one pressed, or every selected item with it. */
interface Drag {
  readonly ids: ReadonlyArray<string>;
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly from: Readonly<Record<string, CanvasPlacement>>;
  readonly view: Camera;
  readonly resize: CanvasSize | null;
  /** How far they have moved, in canvas px. */
  readonly by: CanvasPoint;
  readonly moved: boolean;
  /** Pressed in a selection of several: a click without moving selects just this one. */
  readonly narrowTo: string | null;
}

const MIN_VIEWPORT_WIDTH = 240;
const MAX_VIEWPORT_WIDTH = 3840;

function resizedViewport(size: CanvasSize, by: CanvasPoint): CanvasSize {
  return {
    w: Math.min(MAX_VIEWPORT_WIDTH, Math.max(MIN_VIEWPORT_WIDTH, Math.round(size.w + by.x))),
    h: Math.min(PAGE_MAX_HEIGHT, Math.max(160, Math.round(size.h + by.y))),
  };
}

function draggedTo(drag: Drag): Record<string, CanvasPlacement> {
  if (drag.resize) {
    const id = drag.ids[0]!;
    const start = drag.from[id]!;
    return { [id]: { ...start, viewport: resizedViewport(drag.resize, drag.by) } };
  }
  return Object.fromEntries(
    drag.ids.map((id) => [
      id,
      { ...drag.from[id]!, x: drag.from[id]!.x + drag.by.x, y: drag.from[id]!.y + drag.by.y },
    ]),
  );
}

/** A single gesture can start on the canvas or on a design and cross their boundary. */
interface Marquee {
  readonly itemId: string | null;
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly x: number;
  readonly y: number;
  /** The canvas element's corner on screen when it began. */
  readonly originX: number;
  readonly originY: number;
  readonly moved: boolean;
  /** Shift was held: what it touches joins the selection there was. */
  readonly add: boolean;
  readonly tool: CanvasTool;
}

function updateMarquee(box: Marquee, event: ReactPointerEvent<HTMLDivElement>): Marquee {
  const x = event.clientX - box.originX;
  const y = event.clientY - box.originY;
  const moved = Math.hypot(x - box.startX, y - box.startY) >= DRAG_THRESHOLD;
  return { ...box, x, y, moved };
}

function BoardCanvas(
  props: BoardViewProps & {
    readonly threadRef: ScopedThreadRef;
    readonly rows: ReadonlyArray<CanvasRow>;
    readonly pins: ReadonlyArray<CanvasCommentPin>;
    /** Visuals taken off this canvas, which "Bring back" restores. */
    readonly loadEarlier: (() => void) | null;
    readonly removedCount: number;
    readonly history: CanvasHistory;
  },
) {
  const ownerWindow = useOwnerWindow();
  const gt = useGT();
  const messages = useMessages();
  const addPreviewAnnotation = useComposerDraftStore((store) => store.addPreviewAnnotation);
  const removePreviewAnnotation = useComposerDraftStore((store) => store.removePreviewAnnotation);
  const [tool, setTool] = useState<CanvasTool>("move");
  const [commentDraft, setCommentDraft] = useState<CommentDraft | null>(null);
  const [parked, setParked] = useState(() => [...props.notebook.comments.values()]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the preview tab retains unsent text across board unmounts, outside React
  useLayoutEffect(() => {
    const saved = props.notebook.comments;
    saved.clear();
    for (const draft of parked) saved.set(draftId(draft), draft);
    if (commentDraft?.text.trim())
      saved.set(draftId(commentDraft), { ...commentDraft, frame: null });
  }, [parked, commentDraft, props.notebook]);
  const minimizeDraft = () => {
    if (!commentDraft) return;
    if (commentDraft.text.trim())
      setParked((previous) => [...previous, { ...commentDraft, frame: null }]);
    if (commentDraft.frame) clearPagePick(commentDraft.frame);
    setCommentDraft(null);
  };
  const [pausedId, setPausedId] = useState<string | null>(null);
  /** Where each page is now, as it reports it: its comments' pins are placed from it. */
  const [pageLayouts, setPageLayouts] = useState<Readonly<Record<string, CanvasPageLayout>>>({});
  const takeLayout = (id: string, layout: CanvasPageLayout) =>
    setPageLayouts((layouts) =>
      samePageLayout(layouts[id], layout) ? layouts : { ...layouts, [id]: layout },
    );
  const [openPinId, setOpenPinId] = useState<string | null>(null);
  const resolved = useResolvedCanvasComments(props.threadRef);
  const setCommentResolved = useThreadViewStore((state) => state.setCommentResolved);
  /** Resolved comments are hidden until asked for. */
  const [showResolved, setShowResolved] = useState(false);
  const resolvedCount = props.pins.filter((pin) => resolved[pin.annotationId]).length;
  const threadId = scopedThreadKey(props.threadRef);
  const moved = useMovedCanvasItems(props.threadRef);
  const moveItem = useThreadViewStore((state) => state.moveItem);
  const resetLayout = useThreadViewStore((state) => state.resetLayout);
  const [sizes, setSizes] = useState<ReadonlyMap<string, CanvasSize>>(
    () => rememberedViews.get(threadId)?.sizes ?? new Map(),
  );
  const measure = (id: string, size: CanvasSize) => {
    // Against the latest size, not this render's: a page can report twice before it redraws.
    setSizes((previous) => {
      if (sameSize(previous.get(id), size)) return previous;
      const next = new Map(previous);
      next.set(id, size);
      return next;
    });
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps measured sizes outside React, so reopening the canvas lays items out at their size at once
  useEffect(() => {
    rememberView(threadId, (view) => ({ ...view, sizes }));
  }, [threadId, sizes]);

  const [drag, setDrag] = useState<Drag | null>(null);
  const moveItems = useThreadViewStore((state) => state.moveItems);
  /** What the move tool picked out, to move or comment on together. */
  const [selection, setSelection] = useState<ReadonlyArray<string>>([]);
  const [marquee, setMarquee] = useState<Marquee | null>(null);
  /** Space is held: a drag on the canvas moves the view, as in design tools. */
  const [spaceHeld, setSpaceHeld] = useState(false);
  const textEdits = useThreadViewStore((s) => s.notesByThreadKey[scopedThreadKey(props.threadRef)]);
  const nodes = useSteadyNodes(
    layoutCanvas(
      props.rows,
      sizes,
      drag === null || !drag.moved ? moved : { ...moved, ...draggedTo(drag) },
      textEdits,
    ),
  );
  const bounds = canvasBounds(nodes);
  // Moved items are drawn over the rest, the latest moved on top. Stacked by z-index, not by
  // order in the DOM: moving an iframe in the DOM reloads its page.
  const layers = new Map(Object.keys(moved).map((id, index) => [id, index + 1]));
  const dragging = new Set(drag?.moved ? drag.ids : []);

  const [viewportElement, setViewportElement] = useState<HTMLDivElement | null>(null);
  const [boardVisible, setBoardVisible] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stop playback in hidden tabs and collapsed panels
  useEffect(() => {
    if (!viewportElement) return;
    const doc = viewportElement.ownerDocument;
    let visible = false;
    const update = () => setBoardVisible(visible && !doc.hidden);
    const observer = new IntersectionObserver(([entry]) => {
      visible = Boolean(entry?.isIntersecting);
      update();
    });
    observer.observe(viewportElement);
    doc.addEventListener("visibilitychange", update);
    return () => {
      observer.disconnect();
      doc.removeEventListener("visibilitychange", update);
    };
  }, [viewportElement]);
  const [viewport, setViewport] = useState<CanvasSize>({ w: 0, h: 0 });
  /** Null until the user moves the view: until then it follows the fit. */
  const [movedCamera, setMovedCamera] = useState<Camera | null>(() => {
    const previous = rememberedViews.get(threadId);
    // A newly pinned comparison should start with both versions visible.
    if (
      props.previewRow?.visuals.some(
        (v) => !previous?.known?.keys.has(shownKey({ id: v.id, version: "" })),
      )
    )
      return null;
    return previous?.camera ?? null;
  });
  /** Wheel events between frames build on the view they aim at, not on the last render's. */
  const aimedCamera = useRef<Camera | null>(movedCamera);
  const cameraFrame = useRef(0);
  const settleTimer = useRef(0);
  const wheelOrigin = useRef<{ readonly left: number; readonly top: number } | null>(null);
  /** Wheel gestures are under way: pages neither start nor stop, and the layer is kept. */
  const [wheeling, setWheeling] = useState(false);
  /** A zoom gesture has run on long enough for pages to stand in. */
  const [zooming, setZooming] = useState(false);
  const zoomSteps = useRef(0);
  /** The running pages that dropped frames as the view zoomed: they stand in while it zooms. */
  const [standInsFor, setStandInsFor] = useState<ReadonlyArray<string> | null>(null);
  const standInsExpired = useRef(false);
  const standInsTimer = useRef(0);
  const zoomWatch = useRef<{ last: number; best: number; dropped: number } | null>(null);
  // Auto-fit must never chase an item that is moving under the pointer.
  const camera = drag?.view ?? movedCamera ?? fitCamera(bounds, viewport, props.bottomInset);
  const moveCamera = (next: Camera | null) => {
    aimedCamera.current = next;
    setMovedCamera(next);
    rememberView(threadId, (view) => ({ ...view, camera: next }));
  };

  const zoomAnimation = useRef<{ frame: number; target: Camera } | null>(null);
  const [zoomAnimating, setZoomAnimating] = useState(false);
  const stopAnimation = () => {
    if (zoomAnimation.current) {
      cancelAnimationFrame(zoomAnimation.current.frame);
      zoomAnimation.current = null;
      setZoomAnimating(false);
    }
  };
  const stepZoom = (factor: number | null) => {
    const target =
      factor === null
        ? fitCamera(bounds, viewport, props.bottomInset)
        : zoomAround(
            zoomAnimation.current?.target ?? camera,
            factor,
            viewport.w / 2,
            (viewport.h - props.bottomInset) / 2,
          );
    stopAnimation();
    if (ownerWindow.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      moveCamera(factor === null ? null : target);
      return;
    }
    setZoomAnimating(true);
    const start = performance.now();
    const tick = (now: number) => {
      const progress = Math.min(1, Math.max(0, (now - start) / 160));
      if (progress === 1) {
        zoomAnimation.current = null;
        setZoomAnimating(false);
        moveCamera(factor === null ? null : target);
        return;
      }
      const t = 1 - (1 - progress) ** 3;
      moveCamera({
        x: camera.x + (target.x - camera.x) * t,
        y: camera.y + (target.y - camera.y) * t,
        z: camera.z + (target.z - camera.z) * t,
      });
      zoomAnimation.current = { frame: requestAnimationFrame(tick), target };
    };
    zoomAnimation.current = { frame: requestAnimationFrame(tick), target };
  };

  // Each visual at its version, so an item the agent changed arrives again, where it is.
  const shown = nodes.flatMap((node) =>
    node.kind === "visual" ? [{ id: node.id, version: node.visual.version ?? "" }] : [],
  );
  const visualIds = shown.map(shownKey).join("\n");
  const newest = props.history.newest;
  // The latest arrival: what the chat showed while the canvas was closed, then each new visual.
  const [arrival, setArrival] = useState(() => {
    const known = rememberedViews.get(threadId)?.known;
    return {
      visualIds,
      newest,
      fresh: known === undefined ? new Set<string>() : freshVisuals(known, shown, props.history),
    };
  });
  if (arrival.visualIds !== visualIds) {
    const before = { keys: new Set(arrival.visualIds.split("\n")), newest: arrival.newest };
    setArrival({ visualIds, newest, fresh: freshVisuals(before, shown, props.history) });
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records what this open canvas has shown, outside React, so its next opening points out only what arrived since
  useEffect(() => {
    const keys = new Set(visualIds.split("\n"));
    rememberView(threadId, (view) => ({ ...view, known: { keys, newest } }));
  }, [threadId, visualIds, newest]);
  const freshNodes = nodes.filter((node) => arrival.fresh.has(node.id));
  const freshOffScreen = freshNodes.filter((node) => !isOnScreen(node, camera, viewport)).length;

  const [pan, setPan] = useState<{
    readonly pointerId: number;
    readonly startX: number;
    readonly startY: number;
    readonly from: Camera;
  } | null>(null);
  const [activeNodeId, setActiveNodeId] = useState<string | null>(null);
  const moving = wheeling || pan !== null || zoomAnimating;
  const [liveIds, setLiveIds] = useState<ReadonlyArray<string>>([]);
  const nextLiveIds = moving ? liveIds : liveItems(nodes, camera, viewport, liveIds);
  if (nextLiveIds !== liveIds) setLiveIds(nextLiveIds);
  const live = new Set(liveIds);
  // Still running, they are as heavy as when they dropped frames; more pages only weigh more.
  const zoomStandIns = standInsFor !== null && standInsFor.every((id) => live.has(id));

  /** Counts the frames a zoom gesture drops, until it settles or drops enough to switch. */
  const watchZoomFrames = () => {
    const watch = { last: 0, best: Number.POSITIVE_INFINITY, dropped: 0 };
    zoomWatch.current = watch;
    const tick = (time: number) => {
      if (zoomWatch.current !== watch) return;
      if (watch.last > 0) {
        const gap = time - watch.last;
        watch.best = Math.min(watch.best, gap);
        // Late against the display's own rate, which the shortest gap seen tells.
        if (gap > Math.max(watch.best * 1.75, 20)) watch.dropped += 1;
      }
      watch.last = time;
      if (watch.dropped >= ZOOM_DROPPED_FRAMES) {
        zoomWatch.current = null;
        setStandInsFor(liveIds);
        standInsExpired.current = false;
        window.clearTimeout(standInsTimer.current);
        standInsTimer.current = window.setTimeout(() => {
          standInsExpired.current = true;
        }, STAND_INS_RECHECK_MS);
        return;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  };

  // A trackpad sends several wheel events a frame: they add up, and the view moves once a frame.
  const onWheel = useEffectEvent((event: WheelEvent) => {
    stopAnimation();
    event.preventDefault();
    if (drag || marquee || pan) return;
    // Read once a gesture: a read after the zoom changed styles would force a layout.
    const origin =
      wheelOrigin.current ?? (event.currentTarget as HTMLElement).getBoundingClientRect();
    wheelOrigin.current = origin;
    const from = aimedCamera.current ?? camera;
    let next: Camera;
    if (event.ctrlKey || event.metaKey) {
      // Between gestures, never in one, so pages do not change their look mid-zoom.
      if (zoomSteps.current === 0 && standInsExpired.current) {
        standInsExpired.current = false;
        setStandInsFor(null);
      }
      zoomSteps.current += 1;
      if (zoomSteps.current >= ZOOM_STEPS_BEFORE_STAND_INS && !zooming) setZooming(true);
      if (!zoomStandIns && zoomWatch.current === null) watchZoomFrames();
      const delta = Math.max(-MAX_ZOOM_DELTA, Math.min(MAX_ZOOM_DELTA, event.deltaY));
      next = zoomAround(
        from,
        Math.exp(-delta * 0.01),
        event.clientX - origin.left,
        event.clientY - origin.top,
      );
    } else {
      next = { ...from, x: from.x - event.deltaX, y: from.y - event.deltaY };
    }
    aimedCamera.current = next;
    if (!wheeling) setWheeling(true);
    if (cameraFrame.current === 0) {
      cameraFrame.current = requestAnimationFrame(() => {
        cameraFrame.current = 0;
        if (aimedCamera.current !== null) moveCamera(aimedCamera.current);
      });
    }
    window.clearTimeout(settleTimer.current);
    settleTimer.current = window.setTimeout(
      () => {
        wheelOrigin.current = null;
        zoomWatch.current = null;
        zoomSteps.current = 0;
        setWheeling(false);
        setZooming(false);
      },
      zoomStandIns && zooming ? ZOOM_STAND_IN_SETTLE_MS : GESTURE_SETTLE_MS,
    );
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the viewport's size, a DOM measurement, and takes non-passive wheel events React cannot register
  useEffect(() => {
    if (viewportElement === null) return;
    const listener = (event: WheelEvent) => onWheel(event);
    viewportElement.addEventListener("wheel", listener, { passive: false });
    const stopObserving = observeResize(viewportElement, (entries) => {
      const entry = entries.at(-1);
      if (entry) setViewport({ w: entry.contentRect.width, h: entry.contentRect.height });
    });
    return () => {
      viewportElement.removeEventListener("wheel", listener);
      stopObserving();
      if (zoomAnimation.current) cancelAnimationFrame(zoomAnimation.current.frame);
      cancelAnimationFrame(cameraFrame.current);
      cameraFrame.current = 0;
      window.clearTimeout(settleTimer.current);
      window.clearTimeout(standInsTimer.current);
      zoomWatch.current = null;
    };
  }, [viewportElement]);

  /** A box dragged out on the canvas, in canvas px. */
  const marqueeBox = (box: Marquee): CanvasBounds => {
    const left = (Math.min(box.startX, box.x) - camera.x) / camera.z;
    const top = (Math.min(box.startY, box.y) - camera.y) / camera.z;
    return {
      x: left,
      y: top,
      w: Math.abs(box.x - box.startX) / camera.z,
      h: Math.abs(box.y - box.startY) / camera.z,
    };
  };
  /** What a selection box picks out: what it touches, and with Shift what was selected. */
  const marqueeSelection = (box: Marquee): ReadonlyArray<string> => {
    const touched = nodesTouching(nodes, marqueeBox(box)).map((node) => node.id);
    return box.add ? [...new Set([...selection, ...touched])] : touched;
  };
  /** The frames a comment box touches: comments are on frames, not on titles or notes. */
  const marqueeFrames = (box: Marquee) => {
    const region = marqueeBox(box);
    const frames = nodesTouching(nodes, region).filter((node) => node.kind === "visual");
    // Drawing inside an overlapping design should not select the one behind it.
    const start = frames.find((frame) => frame.id === box.itemId);
    if (
      start &&
      region.x >= start.x &&
      region.y >= start.y &&
      region.x + region.w <= start.x + start.w &&
      region.y + region.h <= start.y + start.h
    ) {
      return [start];
    }
    return frames;
  };
  // While a box is dragged out, the selection is what it would pick.
  const selectedIds = new Set(
    marquee?.moved && marquee.tool === "move" ? marqueeSelection(marquee) : selection,
  );
  const selectedNodes = nodes.filter((node) => selectedIds.has(node.id));
  const selectedFrames = selectedNodes.filter((node) => node.kind === "visual");
  const focusId = activeNodeId ?? (selection.length === 1 ? selection[0] : null);
  const focused =
    focusId && boardVisible && tool === "move" && focusId !== pausedId
      ? nodes.find((node) => node.id === focusId)
      : null;
  const playingId = focused && isOnScreen(focused, camera, viewport) ? focused.id : null;
  if (pausedId !== null && pausedId !== focusId) setPausedId(null);

  /** A press on the empty canvas: a drag draws a box, or moves the view with Space held. */
  const startPress = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 && event.button !== 1) return;
    if (activeNodeId !== null) setActiveNodeId(null);
    if (openPinId !== null) setOpenPinId(null);
    const item =
      tool === "comment" && isElementOfAnyWindow(event.target)
        ? event.target.closest<HTMLElement>("[data-board-node]")
        : null;
    const panning = event.button === 1 || spaceHeld || (!item && event.pointerType === "touch");
    if (!panning) {
      if (tool !== "comment" || !event.shiftKey) minimizeDraft();
      if (item) {
        event.preventDefault();
        const frame = item.querySelector("iframe")?.contentWindow;
        if (frame) hoverPageElement(frame, -1, -1);
      }
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    // The middle button and a finger move the view too; a finger has no Space to hold.
    if (panning) {
      setPan({
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        from: camera,
      });
      return;
    }
    const origin = event.currentTarget.getBoundingClientRect();
    setMarquee({
      itemId: item?.dataset.boardNode ?? null,
      pointerId: event.pointerId,
      startX: event.clientX - origin.left,
      startY: event.clientY - origin.top,
      x: event.clientX - origin.left,
      y: event.clientY - origin.top,
      originX: origin.left,
      originY: origin.top,
      moved: false,
      add: event.shiftKey,
      tool,
    });
  };
  const movePress = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (pan !== null && pan.pointerId === event.pointerId) {
      moveCamera({
        ...pan.from,
        x: pan.from.x + event.clientX - pan.startX,
        y: pan.from.y + event.clientY - pan.startY,
      });
      return;
    }
    if (marquee === null || marquee.pointerId !== event.pointerId) return;
    setMarquee(updateMarquee(marquee, event));
  };
  const endPress = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (pan !== null && pan.pointerId === event.pointerId) {
      setPan(null);
      return;
    }
    if (marquee === null || marquee.pointerId !== event.pointerId) return;
    setMarquee(null);
    if (event.type === "pointercancel") return;
    // A quick release may land beyond the last pointermove.
    const box = updateMarquee(marquee, event);
    if (box.tool === "move") {
      if (box.moved) setSelection(marqueeSelection(box));
      else if (!box.add) setSelection([]);
      return;
    }
    const frames = box.moved ? marqueeFrames(box) : nodes.filter((node) => node.id === box.itemId);
    const first = frames[0];
    if (!first || first.kind !== "visual") return;
    const previous = box.add ? commentDraft : null;
    const ids = new Set(previous ? [previous.itemId, ...previous.others] : []);
    for (const frame of frames) ids.add(frame.id);
    if (ids.size > 1) {
      commentOnFrames([...ids], previous);
      return;
    }
    const item = event.currentTarget.querySelector<HTMLElement>(
      `[data-board-node="${CSS.escape(first.id)}"]`,
    );
    if (item) commentOnItem(first, item, box, previous);
  };

  const closeComment = () => {
    if (commentDraft?.frame) clearPagePick(commentDraft.frame);
    if (commentDraft !== null) {
      // Keeps the keys on the canvas: with nothing focused, typing goes to the message box.
      viewportElement?.focus({ preventScroll: true });
    }
    setCommentDraft(null);
  };
  const chooseTool = (next: CanvasTool) => {
    setActiveNodeId(null);
    if (next !== "comment") {
      minimizeDraft();
      for (const frame of viewportElement?.querySelectorAll("iframe") ?? []) {
        if (frame.contentWindow) hoverPageElement(frame.contentWindow, -1, -1);
      }
    }
    // The comment tool comments on what is pressed; a selection is the move tool's.
    else setSelection([]);
    setTool(next);
  };
  const commentOnItem = (
    node: CanvasNode,
    item: HTMLElement,
    box: Marquee,
    previous: CommentDraft | null,
  ) => {
    if (node.kind !== "visual") return;
    const rect = item.getBoundingClientRect();
    const iframe = node.visual.kind === "page" ? item.querySelector("iframe") : null;
    const frame = iframe?.contentWindow ?? null;
    const requestId = randomId();
    const add = previous !== null;
    const x = box.x + box.originX;
    const y = box.y + box.originY;
    const area = areaOn(rect, {
      left: Math.min(box.startX, box.x) + box.originX,
      top: Math.min(box.startY, box.y) + box.originY,
      right: Math.max(box.startX, box.x) + box.originX,
      bottom: Math.max(box.startY, box.y) + box.originY,
    });
    const mark: CanvasMark =
      box.moved && area.w > 0 && area.h > 0
        ? { kind: "area", area }
        : {
            kind: "spot",
            at: {
              x: clampShare((x - rect.left) / rect.width),
              y: clampShare((y - rect.top) / rect.height),
            },
          };
    let pageRect: PageBox | null = null;
    if (frame && iframe) {
      const bounds = iframe.getBoundingClientRect();
      const sx = iframe.offsetWidth / bounds.width;
      const sy = iframe.offsetHeight / bounds.height;
      if (mark.kind === "area") {
        pageRect = {
          x: (rect.left + area.x * rect.width - bounds.left) * sx,
          y: (rect.top + area.y * rect.height - bounds.top) * sy,
          w: area.w * rect.width * sx,
          h: area.h * rect.height * sy,
        };
        requestPageArea(frame, requestId, pageRect, add);
      } else {
        requestPagePick(
          frame,
          requestId,
          { x: (x - bounds.left) * sx, y: (y - bounds.top) * sy },
          add,
        );
      }
    }
    const place: DraftPlace = { mark, requestId, elements: [], pageRect };
    setCommentDraft({
      itemId: node.id,
      others: [],
      frame,
      pageFrame: frame ? (pageLayouts[node.id]?.frame ?? null) : null,
      places: previous ? [...previous.places, place] : [place],
      quote: previous?.quote ?? null,
      kind: previous?.kind ?? "change",
      text: previous?.text ?? "",
    });
  };
  const [words, setWords] = useState<SelectedWords | null>(null);
  const takeSelection = (event: MessageEvent, selection: PageSelection | null) => {
    if (selection === null) {
      if (words !== null && words.frame === event.source) setWords(null);
      return;
    }
    const iframe = [...(viewportElement?.querySelectorAll("[data-board-node] iframe") ?? [])].find(
      (frame): frame is HTMLIFrameElement =>
        frame instanceof HTMLIFrameElement && frame.contentWindow === event.source,
    );
    const item = iframe?.closest<HTMLElement>("[data-board-node]");
    const nodeId = item?.getAttribute("data-board-node");
    if (!iframe?.contentWindow || !item || !nodeId || !viewportElement) return;
    const frameRect = iframe.getBoundingClientRect();
    const canvasRect = viewportElement.getBoundingClientRect();
    const scale = frameRect.width / iframe.offsetWidth;
    const box = {
      left: frameRect.left + selection.rect.x * scale,
      top: frameRect.top + selection.rect.y * scale,
      right: frameRect.left + (selection.rect.x + selection.rect.w) * scale,
      bottom: frameRect.top + (selection.rect.y + selection.rect.h) * scale,
    };
    const above = box.top - canvasRect.top - SELECTION_OFFER_HEIGHT - 6;
    setWords({
      nodeId,
      frame: iframe.contentWindow,
      selection,
      area: areaOn(item.getBoundingClientRect(), box),
      left: Math.max(8, box.right - canvasRect.left - SELECTION_OFFER_WIDTH),
      top: above >= 8 ? above : box.bottom - canvasRect.top + 6,
    });
  };
  const leavePrototype = useStableCallback(() => {
    setActiveNodeId(null);
    setWords(null);
    viewportElement?.focus({ preventScroll: true });
  });
  const onPageMessage = useEffectEvent((event: MessageEvent) => {
    const message = readPageMessage(event.data);
    if (message === null) return;
    if (message.type === "exit") {
      if (activeNodeId === null) return;
      const active = viewportElement?.querySelector<HTMLIFrameElement>(
        `[data-board-node="${CSS.escape(activeNodeId)}"] iframe`,
      );
      if (!active?.contentWindow || event.source !== active.contentWindow) return;
      leavePrototype();
      return;
    }
    if (message.type === "selection") {
      takeSelection(event, message.selection);
      return;
    }
    if (message.type !== "picked" && message.type !== "area") return;
    if (commentDraft === null || event.source !== commentDraft.frame) return;
    const found = commentDraft.places.some((place) => place.requestId === message.requestId);
    if (!found) return;
    // Put the pin just outside a small target so the card never obscures its text.
    const node = nodes.find((item) => item.id === commentDraft.itemId);
    const box = message.type === "picked" ? message.element?.rect : null;
    const frame = commentDraft.pageFrame;
    const right = box ? box.x + box.w - (frame?.x ?? 0) : 0;
    const top = box ? box.y - (frame?.y ?? 0) : 0;
    const corner =
      node &&
      box &&
      box.w < node.w * 0.55 &&
      box.h < node.h * 0.4 &&
      right >= 0 &&
      right <= node.w &&
      top >= 0 &&
      top < node.h
        ? { kind: "spot" as const, at: { x: right / node.w, y: top / node.h } }
        : null;
    setCommentDraft((current) =>
      current?.frame !== event.source
        ? current
        : {
            ...current,
            places: current.places.map((place) =>
              place.requestId !== message.requestId
                ? place
                : message.type === "picked"
                  ? {
                      ...place,
                      mark: corner ?? place.mark,
                      elements: message.element === null ? [] : [message.element],
                    }
                  : { ...place, elements: message.elements, pageRect: message.rect },
            ),
          },
    );
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- takes what a sandboxed page reports for a comment (its elements, its selected words); only the page can see them
  useLayoutEffect(() => {
    const listener = (event: MessageEvent) => onPageMessage(event);
    ownerWindow.addEventListener("message", listener);
    return () => ownerWindow.removeEventListener("message", listener);
  }, [ownerWindow]);

  const commentOnWords = () => {
    if (words === null) return;
    minimizeDraft();
    const { selection } = words;
    setActiveNodeId(null);
    setTool("comment");
    setOpenPinId(null);
    setCommentDraft({
      itemId: words.nodeId,
      others: [],
      frame: words.frame,
      pageFrame: pageLayouts[words.nodeId]?.frame ?? null,
      places: [
        {
          mark: { kind: "area", area: words.area },
          requestId: randomId(),
          elements: selection.element === null ? [] : [selection.element],
          pageRect: selection.pageRect,
        },
      ],
      quote: selection.text,
      kind: commentDraft?.kind ?? "change",
      text: "",
    });
    setWords(null);
  };

  const draftNode =
    commentDraft === null ? null : (nodes.find((node) => node.id === commentDraft.itemId) ?? null);
  const draftSpot =
    commentDraft?.places[0] === undefined ? null : markPinSpot(commentDraft.places[0].mark);
  const areaSize = (node: CanvasNode, mark: CanvasMark | undefined) =>
    mark?.kind === "area"
      ? { w: node.w * mark.area.w * camera.z, h: node.h * mark.area.h * camera.z }
      : null;
  const draftPin =
    draftSpot === null || draftNode === null
      ? null
      : {
          left: (draftNode.x + draftSpot.x * draftNode.w) * camera.z + camera.x,
          top: (draftNode.y + draftSpot.y * draftNode.h) * camera.z + camera.y,
        };
  // A comment on a later copy of a file is on the file, which now shows once.
  const { pinOwners, pinsOn, anchorsOn, openPin, openPinOwnerId } = useBoardPins({
    nodes,
    pins: props.pins,
    resolved,
    showResolved,
    previewRow: props.previewRow,
    pageLayouts,
    openPinId,
  });
  const nodeOf = (itemId: string) =>
    nodes.find((node) => node.id === (pinOwners.get(itemId) ?? itemId)) ?? null;
  /** The frames a comment on several is on, as the canvas shows them now. */
  const visualsOf = (ids: ReadonlyArray<string>): ReadonlyArray<CanvasVisual> =>
    ids.flatMap((id) => {
      const node = nodeOf(id);
      return node?.kind === "visual" ? [node.visual] : [];
    });
  const openPinNode =
    openPinOwnerId === null ? null : (nodes.find((node) => node.id === openPinOwnerId) ?? null);
  const submitComment = (how: "send" | "queue") => {
    if (commentDraft === null || draftNode?.kind !== "visual") return;
    if (commentDraft.text.trim().length === 0) return;
    const others = visualsOf(commentDraft.others);
    const annotation =
      others.length > 0
        ? canvasGroupCommentAnnotation({
            visuals: [draftNode.visual, ...others],
            at: draftSpot ?? { x: 0, y: 0 },
            kind: commentDraft.kind,
            number: nextCanvasCommentNumber(props.pins),
            comment: commentDraft.text,
            nonce: randomId(),
            now: DateTime.nowUnsafe(),
          })
        : canvasCommentAnnotation({
            visual: draftNode.visual,
            pageFrame: commentDraft.pageFrame,
            targets: commentDraft.places.map((place) => ({
              mark: place.mark,
              elements: place.elements,
              pageRect: place.pageRect,
            })),
            kind: commentDraft.kind,
            number: nextCanvasCommentNumber(props.pins),
            quote: commentDraft.quote,
            comment: commentDraft.text,
            nonce: randomId(),
            now: DateTime.nowUnsafe(),
          });
    if (how === "send") props.onSendComment(annotation);
    else addPreviewAnnotation(props.threadRef, annotation);
    closeComment();
  };
  const replyToComment = (pin: CanvasCommentPin, text: string, how: "send" | "queue") => {
    if (openPinNode?.kind !== "visual" || text.trim().length === 0) return;
    const annotation = canvasCommentFollowUp({
      visual: openPinNode.visual,
      others: visualsOf(pin.frames),
      pin,
      comment: text,
      nonce: randomId(),
      now: DateTime.nowUnsafe(),
    });
    if (how === "send") props.onSendComment(annotation);
    else addPreviewAnnotation(props.threadRef, annotation);
    // A reply picks the conversation up again.
    if (resolved[pin.annotationId]) setCommentResolved(props.threadRef, pin.annotationId, false);
  };

  const startDrag = (
    node: CanvasNode,
    event: ReactPointerEvent<HTMLDivElement>,
    resize = false,
  ) => {
    // With Space held the press goes on to the canvas, which moves the view, over items too.
    if (event.button !== 0 || node.id === activeNodeId || spaceHeld) return;
    if (isElementOfAnyWindow(event.target) && event.target.closest("a,button,textarea,input")) {
      event.stopPropagation();
      return;
    }
    // Comment gestures share the viewport capture, even when they start inside a frame.
    if (tool === "comment") {
      if (node.kind !== "visual") event.stopPropagation();
      return;
    }
    event.stopPropagation();
    if (activeNodeId !== null) setActiveNodeId(null);
    if (openPinId !== null) setOpenPinId(null);
    // Keep the double click on the text while a drag still bubbles to its canvas item.
    const label = isElementOfAnyWindow(event.target)
      ? event.target.closest("[data-canvas-text]")
      : null;
    (label ?? event.currentTarget).setPointerCapture(event.pointerId);
    // Shift adds it to the selection or takes it out; a press on a selected item moves them all.
    const selected = selection.includes(node.id);
    let ids: ReadonlyArray<string>;
    if (!resize && event.shiftKey) {
      ids = selected ? selection.filter((id) => id !== node.id) : [...selection, node.id];
      setSelection(ids);
      if (selected) return;
    } else {
      ids = selected ? selection : [node.id];
      if (!selected) setSelection(ids);
    }
    const group = nodes.filter((item) => ids.includes(item.id));
    setDrag({
      ids: group.map((item) => item.id),
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      view: camera,
      resize: resize ? { w: node.w, h: node.h } : null,
      from: Object.fromEntries(
        group.map((item) => [
          item.id,
          {
            ...(moved[item.id]?.viewport !== undefined
              ? { viewport: moved[item.id]!.viewport }
              : {}),
            x: item.x,
            y: item.y,
          },
        ]),
      ),
      by: { x: 0, y: 0 },
      moved: false,
      narrowTo: !event.shiftKey && selected && selection.length > 1 ? node.id : null,
    });
  };
  const dragAt = (start: Drag, event: ReactPointerEvent<HTMLDivElement>) => {
    const dx = event.clientX - start.startX;
    const dy = event.clientY - start.startY;
    if (!start.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return start;
    return { ...start, moved: true, by: { x: dx / start.view.z, y: dy / start.view.z } };
  };
  const moveDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (drag?.pointerId === event.pointerId) setDrag(dragAt(drag, event));
  };
  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (drag === null || drag.pointerId !== event.pointerId) return;
    setDrag(null);
    if (event.type === "pointercancel") return;
    const final = dragAt(drag, event);
    if (final.moved) {
      moveCamera(final.view);
      moveItems(props.threadRef, draggedTo(final));
    } else if (final.narrowTo !== null) setSelection([final.narrowTo]);
  };

  const draftGroups: Record<string, ReadonlyArray<CanvasMark>> = {};
  if (commentDraft !== null) {
    draftGroups[commentDraft.itemId] = commentDraft.places.map((place) => place.mark);
  }
  const draftMarksOn = useSteadyRecord(draftGroups, sameMarks);
  /** The pin of the comment being written, at its first place once it has one. */
  const draftPinAt = useSteadyPoint(draftSpot);

  /** A comment on a whole section of a page, outlined as an area. */
  const commentOnSection = (nodeId: string, frame: Window, area: CanvasArea, pageRect: PageBox) => {
    minimizeDraft();
    const requestId = randomId();
    const view = pageLayouts[nodeId]?.frame;
    const node = nodes.find((item) => item.id === nodeId);
    const scroll = node?.kind === "visual" && node.viewport !== undefined;
    requestPageArea(
      frame,
      requestId,
      scroll && view
        ? {
            ...pageRect,
            x: pageRect.x - view.x,
            y: pageRect.y - view.y,
          }
        : pageRect,
    );
    setSelection([]);
    setActiveNodeId(null);
    setTool("comment");
    setOpenPinId(null);
    setCommentDraft({
      itemId: nodeId,
      others: [],
      frame,
      pageFrame: pageLayouts[nodeId]?.frame ?? null,
      places: [{ mark: { kind: "area", area }, requestId, elements: [], pageRect }],
      quote: null,
      kind: commentDraft?.kind ?? "change",
      text: "",
    });
  };
  /**
   * One comment on several frames as a whole, its pin near the first one's corner. The agent
   * gets each frame's file; the frames are outlined while it is written and when it is open.
   */
  const commentOnFrames = (ids: ReadonlyArray<string>, previous: CommentDraft | null = null) => {
    const frames = nodes
      .filter((node) => node.kind === "visual" && ids.includes(node.id))
      .toSorted((a, b) => a.y - b.y || a.x - b.x);
    const first = frames[0];
    if (first === undefined) return;
    if (!previous) minimizeDraft();
    else if (previous.frame) clearPagePick(previous.frame);
    setSelection([]);
    setTool("comment");
    setOpenPinId(null);
    const at = {
      x: clampShare(GROUP_PIN_INSET.x / camera.z / first.w),
      y: clampShare(GROUP_PIN_INSET.y / camera.z / first.h),
    };
    setCommentDraft({
      itemId: first.id,
      others: frames.slice(1).map((node) => node.id),
      frame: null,
      pageFrame: null,
      places: [{ mark: { kind: "spot", at }, requestId: randomId(), elements: [], pageRect: null }],
      quote: null,
      kind: previous?.kind ?? "change",
      text: previous?.text ?? "",
    });
  };
  const removeItems = useThreadViewStore((state) => state.removeItems);
  const restoreItems = useThreadViewStore((state) => state.restoreItems);
  /** Takes visuals off the canvas, and closes what was open on them. */
  const addCopy = useThreadViewStore((state) => state.addCopy);
  const canWriteFiles = useEnvironmentScope(
    props.threadRef.environmentId,
    AuthFilesystemWriteScope,
  );
  /** The page being duplicated, while its copy is written. */
  const [copyingId, setCopyingId] = useState<string | null>(null);
  /** Copies a page's file beside it; the copy shows right after it, to try changes on. */
  const duplicateVisual = async (visual: CanvasVisual) => {
    const path = duplicablePath(visual, props.workspaceRoot);
    if (path === null || props.workspaceRoot === null || copyingId !== null) return;
    setCopyingId(visual.id);
    const knownPaths = new Set<string>();
    for (const node of nodes) {
      if (node.kind !== "visual") continue;
      const nodePath = duplicablePath(node.visual, props.workspaceRoot);
      if (nodePath !== null) knownPaths.add(nodePath);
    }
    const result = await duplicatePageFile({
      m: messages,
      environmentId: props.threadRef.environmentId,
      workspaceRoot: props.workspaceRoot,
      path,
      knownPaths,
    });
    setCopyingId(null);
    if (result._tag === "copied") {
      // Beside an original its user moved; otherwise its row puts it there.
      const original = nodes.find((node) => node.id === visual.id);
      if (original?.kind === "visual" && moved[visual.id] !== undefined) {
        const to = nextVariantPlacement(original, nodes);
        moveItem(props.threadRef, copyVisualId(result.path), to);
      }
      addCopy(props.threadRef, { path: result.path, of: visual.id });
      return;
    }
    const title = visual.title;
    toastManager.add({
      type: "error",
      title: gt`Could not duplicate ${{ title }}`,
      description: result.reason,
    });
  };
  const removeVisuals = (visuals: ReadonlyArray<CanvasVisual>) => {
    const ids = new Set(visuals.map((visual) => visual.id));
    const fromPreview = visuals.filter((v) => v.kind === "page" && v.resource._tag === "preview");
    const files = visuals.filter((v) => !fromPreview.includes(v));
    for (const frame of fromPreview) props.notebook.labels.delete(frame.id + ":label");
    if (fromPreview.length) props.onRemovePreview(new Set(fromPreview.map((v) => v.id)));
    if (files.length)
      removeItems(
        props.threadRef,
        Object.fromEntries(files.map((visual) => [visual.id, visualVersion(visual)])),
      );
    if (commentDraft !== null && ids.has(commentDraft.itemId)) minimizeDraft();
    const discarded = new Set(fromPreview.map((v) => v.id));
    if (discarded.size)
      setParked((previous) => previous.filter((item) => !discarded.has(item.itemId)));
    if (activeNodeId !== null && ids.has(activeNodeId)) setActiveNodeId(null);
    setOpenPinId(null);
  };

  // Every frame gets the same handlers, which take its id, so moving the view re-renders no frame.
  const nodeById = (id: string) => nodes.find((node) => node.id === id) ?? null;
  const visualById = (id: string) => {
    const node = nodeById(id);
    return node?.kind === "visual" ? node.visual : null;
  };
  const onNodePause = useStableCallback((id: string, paused: boolean) => {
    setPausedId(paused ? id : null);
    if (!paused && activeNodeId !== id) {
      chooseTool("move");
      setSelection([id]);
    }
  });
  const showScreen = (id: string, screen: CanvasSize | null) => {
    const node = nodeById(id);
    if (
      node?.kind !== "visual" ||
      (screen ? node.viewport?.w === screen.w && node.viewport.h === screen.h : !node.viewport)
    )
      return;
    // A long reference needs its own column, otherwise it covers manually placed designs.
    // Keep its top edge under the pointer and leave the rest of the layout untouched.
    const capture =
      node.visual.kind === "page" && node.visual.resource._tag === "preview"
        ? node.visual.resource
        : null;
    const previous = moved[id]?.beforeExpand;
    const expand =
      capture &&
      !screen &&
      nodes.some(
        (other) =>
          other.id !== id &&
          other.y + other.h > node.y &&
          other.x < node.x + capture.width &&
          other.x + other.w > node.x,
      );
    const position =
      expand && capture
        ? { x: (bounds?.x ?? node.x) - capture.width - CANVAS_LAYOUT.gap, y: node.y }
        : (previous ?? { x: node.x, y: node.y });
    moveItem(props.threadRef, id, {
      ...position,
      viewport: screen,
      ...(expand ? { beforeExpand: { x: node.x, y: node.y } } : {}),
    });
    // A new viewport can change the location of the active comment.
    if (commentDraft?.itemId === id) minimizeDraft();
    setOpenPinId(null);
    moveCamera({
      ...camera,
      x: camera.x + (node.x - position.x) * camera.z,
      y: camera.y + (node.y - position.y) * camera.z,
    });
  };
  const onNodeScreen = useStableCallback(showScreen);
  const onNodeLayout = useStableCallback(takeLayout);
  const onNodeMeasure = useStableCallback(measure);
  const onNodeCommentSection = useStableCallback(commentOnSection);
  const onNodeRemove = useStableCallback((id: string) => {
    const visual = visualById(id);
    if (visual !== null) removeVisuals([visual]);
  });
  const onNodeDuplicate = useStableCallback((id: string) => {
    const visual = visualById(id);
    if (visual !== null) void duplicateVisual(visual);
  });
  const onNodeActivate = useStableCallback((id: string) => {
    // Resume the existing browser tab, including its form state, history and scroll position.
    if (id === props.livePreviewId) {
      props.onOpenPreview();
      return;
    }
    setSelection([]);
    setOpenPinId(null);
    setPausedId(null);
    setActiveNodeId(id);
  });
  const onNodeOpenPin = useStableCallback((annotationId: string | null) => {
    minimizeDraft();
    setOpenPinId(annotationId);
    // Keeps the keys on the canvas, so Esc closes the comment.
    viewportElement?.focus({ preventScroll: true });
  });
  const onNodePointerDown = useStableCallback(
    (id: string, event: ReactPointerEvent<HTMLDivElement>) => {
      const node = nodeById(id);
      if (node !== null) startDrag(node, event);
    },
  );
  const onNodePointerMove = useStableCallback(moveDrag);
  const onNodePointerUp = useStableCallback(endDrag);

  /** A box on the canvas, where it is on screen. */
  const onScreen = (box: CanvasBounds) => ({
    left: box.x * camera.z + camera.x,
    top: box.y * camera.z + camera.y,
    width: box.w * camera.z,
    height: box.h * camera.z,
  });
  const boxAround = (boxes: ReadonlyArray<CanvasBounds>): CanvasBounds | null => {
    if (boxes.length === 0) return null;
    const left = Math.min(...boxes.map((box) => box.x));
    const top = Math.min(...boxes.map((box) => box.y));
    const right = Math.max(...boxes.map((box) => box.x + box.w));
    const bottom = Math.max(...boxes.map((box) => box.y + box.h));
    return { x: left, y: top, w: right - left, h: bottom - top };
  };
  const selectionBox = boxAround(selectedNodes);
  const resizable =
    tool === "move" &&
    !marquee &&
    selectedNodes.length === 1 &&
    selectedNodes[0]?.kind === "visual" &&
    canResizePage(selectedNodes[0].visual) &&
    activeNodeId === null
      ? selectedNodes[0]
      : null;
  /** The frames a comment on several is on: while it is written, dragged out, or open. */
  const touchedFrames = marquee?.moved && marquee.tool === "comment" ? marqueeFrames(marquee) : [];
  // Show the same clipped region during the drag that the comment will retain.
  const marqueeStyle = (box: Marquee) => {
    const region = marqueeBox(box);
    const only = touchedFrames.length === 1 ? touchedFrames[0] : null;
    if (!only) return onScreen(region);
    const x = Math.max(region.x, only.x);
    const y = Math.max(region.y, only.y);
    return onScreen({
      x,
      y,
      w: Math.min(region.x + region.w, only.x + only.w) - x,
      h: Math.min(region.y + region.h, only.y + only.h) - y,
    });
  };
  const commentedFrames =
    touchedFrames.length > 1
      ? touchedFrames
      : commentDraft !== null && commentDraft.others.length > 0
        ? [commentDraft.itemId, ...commentDraft.others].flatMap((id) => nodeOf(id) ?? [])
        : openPin !== null && openPin.frames.length > 0
          ? [openPin.itemId, ...openPin.frames].flatMap((id) => nodeOf(id) ?? [])
          : [];
  const showTitleLabels =
    (CANVAS_LAYOUT.gap + CANVAS_LAYOUT.label) * camera.z >= FRAME_NAME_SCREEN_PX;
  const showVisualLabels = CANVAS_LAYOUT.label * camera.z >= LABEL_FADE_SCREEN_PX;
  const standInActive = zoomStandIns && zooming;
  const framesBox = boxAround(selectedFrames);
  // Above the selection's labels, or under it when that is off the top.
  const groupOffer =
    tool === "move" &&
    selectedFrames.length > 1 &&
    framesBox !== null &&
    drag === null &&
    marquee === null &&
    commentDraft === null
      ? (() => {
          const box = onScreen(framesBox);
          const above = box.top - SELECTION_LABEL_HEIGHT - SELECTION_OFFER_HEIGHT - 6;
          return {
            left: Math.max(8, box.left + box.width - SELECTION_OFFER_WIDTH),
            top: above >= 8 ? above : box.top + box.height + 6,
          };
        })()
      : null;
  return (
    <>
      <div
        className={cn(
          "absolute top-3 left-1/2 z-10 flex max-w-[calc(100%-1.5rem)] -translate-x-1/2 items-center gap-1 overflow-x-auto [scrollbar-width:none] rounded-xl border bg-popover/95 p-1 shadow-sm backdrop-blur-md [&>*]:shrink-0",
          ABOVE_PAGES,
        )}
      >
        <OnCanvasGround>
          <CanvasToolbar
            tool={tool}
            onTool={(next) => {
              if (next === "comment" && selectedFrames.length > 1) {
                commentOnFrames(selectedFrames.map((node) => node.id));
                return;
              }
              chooseTool(next);
              // Hands the keys back to the canvas, so V, C and Esc keep working after a click.
              viewportElement?.focus({ preventScroll: true });
            }}
          />
        </OnCanvasGround>
        <OnCanvasGround>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={gt`Zoom out`}
            onClick={() => stepZoom(0.8)}
          >
            <MinusIcon />
          </Button>
          <Button
            variant="ghost"
            size="xs"
            className="min-w-11"
            title={gt`Fit to screen`}
            onClick={() => stepZoom(null)}
          >
            {Math.round(camera.z * 100)}%
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={gt`Zoom in`}
            onClick={() => stepZoom(1.25)}
          >
            <PlusIcon />
          </Button>
        </OnCanvasGround>
        {props.livePreviewId ? (
          <OnCanvasGround>
            <Button
              variant="ghost"
              size="xs"
              aria-label={gt`Pin snapshot and return to preview`}
              title={
                props.onPin
                  ? gt`Pin snapshot and return to preview`
                  : gt`Remove a snapshot to pin another`
              }
              disabled={!props.onPin}
              onClick={props.onPin}
            >
              <PinIcon />
              <T>Pin</T>
            </Button>
          </OnCanvasGround>
        ) : null}
        {nodes.some((node) => moved[node.id] !== undefined) ? (
          <OnCanvasGround>
            <Button
              variant="outline"
              size="xs"
              className="pointer-events-auto"
              onClick={() => {
                stopAnimation();
                setSelection([]);
                resetLayout(props.threadRef);
                moveCamera(null);
              }}
            >
              <T>Reset layout</T>
            </Button>
          </OnCanvasGround>
        ) : null}
        {resolvedCount > 0 ? (
          <OnCanvasGround>
            <ResolvedCommentsButton
              count={resolvedCount}
              shown={showResolved}
              onShown={setShowResolved}
            />
          </OnCanvasGround>
        ) : null}
        {props.rows.length > (props.previewRow ? 1 : 0) ? (
          <OnCanvasGround>
            <Button
              variant="outline"
              size="icon-xs"
              className="pointer-events-auto"
              aria-label={gt`Clear canvas`}
              title={gt`Clear canvas`}
              onClick={() =>
                removeVisuals(
                  props.rows.slice(props.previewRow ? 1 : 0).flatMap((row) => row.visuals),
                )
              }
            >
              <EraserIcon />
            </Button>
          </OnCanvasGround>
        ) : null}
        {props.loadEarlier ? (
          <Button size="xs" variant="outline" onClick={props.loadEarlier}>
            <T>Load earlier designs</T>
          </Button>
        ) : null}
        {props.removedCount > 0 ? (
          <OnCanvasGround>
            <Button
              variant="outline"
              size="xs"
              className="pointer-events-auto"
              onClick={() => restoreItems(props.threadRef)}
            >
              <Undo2Icon />
              <T>
                Bring back <Var>{props.removedCount}</Var>
              </T>
            </Button>
          </OnCanvasGround>
        ) : null}
      </div>
      {freshOffScreen > 0 ? (
        <div
          className={cn(
            "pointer-events-none absolute inset-x-0 top-16 z-10 flex justify-center",
            ABOVE_PAGES,
          )}
        >
          <Button
            size="xs"
            className="pointer-events-auto"
            onClick={() =>
              moveCamera(fitCamera(canvasBounds(freshNodes), viewport, props.bottomInset))
            }
          >
            <T>
              Show <Var>{freshOffScreen}</Var> new
            </T>
          </Button>
        </div>
      ) : null}
      <div
        ref={setViewportElement}
        role="application"
        aria-label={gt`Canvas`}
        tabIndex={0}
        className={cn(
          "relative min-h-0 flex-1 touch-none overflow-hidden outline-none select-none",
          pan !== null ? "cursor-grabbing" : spaceHeld ? "cursor-grab" : "cursor-default",
        )}
        style={
          tool === "comment" && pan === null && !spaceHeld
            ? { cursor: marquee?.moved ? "crosshair" : COMMENT_CURSOR }
            : undefined
        }
        onPointerDownCapture={stopAnimation}
        onPointerDown={startPress}
        onPointerMove={movePress}
        onPointerUp={endPress}
        onPointerCancel={endPress}
        onBlur={() => setSpaceHeld(false)}
        onKeyUp={(event) => {
          if (event.key === " ") setSpaceHeld(false);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            if (drag !== null) setDrag(null);
            else if (marquee !== null) setMarquee(null);
            else if (commentDraft !== null) minimizeDraft();
            else if (openPinId !== null) setOpenPinId(null);
            else if (selection.length > 0) setSelection([]);
            else if (tool === "comment") setTool("move");
            else if (activeNodeId !== null) setActiveNodeId(null);
            else return;
            event.stopPropagation();
            return;
          }
          if (activeNodeId !== null) return;
          const plain = !event.metaKey && !event.ctrlKey && !event.altKey;
          const key = event.key.toLowerCase();
          if (event.key === " ") {
            event.preventDefault();
            setSpaceHeld(true);
            return;
          }
          if ((event.metaKey || event.ctrlKey) && key === "a") {
            event.preventDefault();
            setTool("move");
            minimizeDraft();
            setSelection(nodes.map((node) => node.id));
            return;
          }
          if (plain && (event.key === "Backspace" || event.key === "Delete")) {
            if (selectedFrames.length === 0) return;
            // Off the canvas only: "Bring back" returns them, and the files keep them.
            event.preventDefault();
            removeVisuals(
              selectedFrames.flatMap((node) => (node.kind === "visual" ? [node.visual] : [])),
            );
            setSelection([]);
            return;
          }
          if (plain && key === "c" && selectedFrames.length > 1) {
            event.preventDefault();
            commentOnFrames(selectedFrames.map((node) => node.id));
            return;
          }
          if (plain && (key === "c" || key === "v")) {
            event.preventDefault();
            chooseTool(key === "c" ? "comment" : "move");
          }
        }}
      >
        <div
          className="absolute top-0 left-0 origin-top-left"
          style={
            {
              transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.z})`,
              // Frames size their labels, pins and lines from these, so a zoom re-renders none.
              "--board-zoom": camera.z,
              "--z": camera.z,
              "--board-ring-width": `${3 / camera.z}px`,
              // While the view moves, the layer is kept and only moved, not drawn again each frame.
              willChange: moving ? "transform" : undefined,
            } as CSSProperties
          }
        >
          {nodes.map((node) => (
            <CanvasNodeView
              key={node.id}
              node={node}
              threadRef={props.threadRef}
              workspaceRoot={props.workspaceRoot}
              revision={props.workspaceRevision ?? "base"}
              layer={dragging.has(node.id) ? layers.size + 1 : (layers.get(node.id) ?? 0)}
              labelled={node.kind === "title" ? showTitleLabels : showVisualLabels}
              live={live.has(node.id)}
              standIn={
                standInActive &&
                node.kind === "visual" &&
                (node.visual.kind === "page" || node.visual.kind === "render")
              }
              active={node.id === activeNodeId}
              livePreview={node.id === props.livePreviewId}
              fresh={arrival.fresh.has(node.id)}
              dragging={dragging.has(node.id)}
              commenting={tool === "comment"}
              paused={playingId !== node.id}
              onPause={onNodePause}
              onRemove={onNodeRemove}
              canDuplicate={
                node.kind === "visual" &&
                canWriteFiles &&
                duplicablePath(node.visual, props.workspaceRoot) !== null
              }
              onDuplicate={onNodeDuplicate}
              duplicating={copyingId === node.id}
              screen={node.kind === "visual" ? (node.viewport ?? null) : null}
              onScreen={onNodeScreen}
              anchors={anchorsOn[node.id] ?? NO_ANCHORS}
              onLayout={onNodeLayout}
              onCommentSection={onNodeCommentSection}
              pins={pinsOn[node.id] ?? NO_PINS}
              resolved={pinsOn[node.id] ? resolved : NO_RESOLVED}
              draftMarks={draftMarksOn[node.id] ?? NO_MARKS}
              draftPinAt={commentDraft?.itemId === node.id ? draftPinAt : null}
              openPinId={openPinOwnerId === node.id ? openPinId : null}
              onOpenPin={onNodeOpenPin}
              onActivate={onNodeActivate}
              onExit={leavePrototype}
              onMeasure={onNodeMeasure}
              onPointerDown={onNodePointerDown}
              onPointerMove={onNodePointerMove}
              onPointerUp={onNodePointerUp}
            />
          ))}
        </div>
        {/* Drawn on screen rather than on the canvas, so lines keep their width at any zoom. */}
        {selectedNodes.map((node) =>
          node.id === activeNodeId ? null : (
            <div
              key={node.id}
              data-canvas-selected
              className={cn(
                "pointer-events-none absolute rounded-sm ring-2 ring-primary",
                ABOVE_PAGES,
              )}
              style={onScreen(node)}
            />
          ),
        )}
        {resizable && (!spaceHeld || drag?.resize) ? (
          <div
            data-canvas-resize
            role="slider"
            aria-label={resizable.visual.title}
            aria-valuemin={MIN_VIEWPORT_WIDTH}
            aria-valuemax={MAX_VIEWPORT_WIDTH}
            aria-valuenow={resizable.w}
            aria-valuetext={`${resizable.w} × ${resizable.h}`}
            tabIndex={0}
            className="absolute z-20 grid size-5 -translate-1/2 cursor-nwse-resize place-items-center rounded-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            style={{
              left: (resizable.x + resizable.w) * camera.z + camera.x,
              top: (resizable.y + resizable.h) * camera.z + camera.y,
            }}
            onPointerDown={(event) => startDrag(resizable, event, true)}
            onPointerMove={moveDrag}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onKeyDown={(event) => {
              const step = event.shiftKey ? 10 : 1;
              const x =
                event.key === "ArrowRight"
                  ? step
                  : event.key === "ArrowLeft"
                    ? -step
                    : event.key === "Home"
                      ? MIN_VIEWPORT_WIDTH - resizable.w
                      : event.key === "End"
                        ? MAX_VIEWPORT_WIDTH - resizable.w
                        : 0;
              const y = event.key === "ArrowDown" ? step : event.key === "ArrowUp" ? -step : 0;
              if (!x && !y) return;
              event.preventDefault();
              event.stopPropagation();
              stopAnimation();
              showScreen(resizable.id, resizedViewport(resizable, { x, y }));
            }}
          >
            <span className="size-2.5 rounded-xs border-2 border-primary bg-background shadow-sm" />
            {drag?.resize && drag.moved && (
              <span className="pointer-events-none absolute right-4 bottom-4 rounded-md bg-primary px-2 py-1 text-xs whitespace-nowrap text-primary-foreground tabular-nums shadow-sm">
                {resizable.w} × {resizable.h}
              </span>
            )}
          </div>
        ) : null}
        {selectedNodes.length > 1 && selectionBox !== null ? (
          <div
            className={cn("pointer-events-none absolute outline outline-primary/40", ABOVE_PAGES)}
            style={onScreen(selectionBox)}
          />
        ) : null}
        {commentedFrames.map((node) => (
          <div
            key={node.id}
            data-canvas-comment-frame
            className={cn(
              "pointer-events-none absolute rounded-xs bg-info/8 outline-2 outline-info",
              ABOVE_PAGES,
            )}
            style={onScreen(node)}
          />
        ))}
        {parked.map((draft) => {
          const node = nodeOf(draft.itemId);
          const first = draft.places[0];
          if (!node || !first) return null;
          const view = pageLayouts[node.id]?.frame;
          const projection = view && draft.pageFrame ? pageProjection(draft.pageFrame, view) : null;
          const at = markPinSpot(first.mark);
          const point = projection?.point(at) ?? at;
          if (point.x < 0 || point.x > 1 || point.y < 0 || point.y > 1) return null;
          return (
            <button
              key={draftId(draft)}
              type="button"
              aria-label={draft.text}
              data-canvas-unsent
              className="group/note absolute z-10 grid size-6 -translate-y-full place-items-center rounded-full rounded-bl-xs border border-primary bg-popover text-primary shadow-sm"
              style={{
                left: (node.x + point.x * node.w) * camera.z + camera.x,
                top: (node.y + point.y * node.h) * camera.z + camera.y,
              }}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={() => {
                minimizeDraft();
                setParked((previous) => previous.filter((item) => item !== draft));
                setTool("comment");
                setOpenPinId(null);
                setActiveNodeId(null);
                setCommentDraft(
                  projection && view
                    ? {
                        ...draft,
                        pageFrame: view,
                        places: draft.places.map((place) => ({
                          ...place,
                          mark: projection.place(place.mark),
                        })),
                      }
                    : draft,
                );
              }}
            >
              <MessageCircleIcon className="size-3.5" />
              <span className="pointer-events-none absolute bottom-0 left-8 hidden max-w-60 truncate rounded-md border bg-popover px-2 py-1 text-xs text-foreground shadow-sm group-hover/note:block group-focus-visible/note:block">
                {draft.text}
              </span>
            </button>
          );
        })}
        {marquee?.moved && touchedFrames.length < 2 ? (
          <div
            data-canvas-marquee
            className={cn(
              "pointer-events-none absolute rounded-xs",
              ABOVE_PAGES,
              marquee.tool === "comment"
                ? "bg-info/8 outline-2 outline-info"
                : "bg-foreground/4 outline outline-foreground/40",
            )}
            style={marqueeStyle(marquee)}
          />
        ) : null}
      </div>
      {groupOffer !== null ? (
        <SelectionCommentButton
          left={groupOffer.left}
          top={groupOffer.top}
          onComment={() => commentOnFrames(selectedFrames.map((node) => node.id))}
        />
      ) : null}
      {commentDraft !== null && draftNode?.kind === "visual" && draftPin !== null ? (
        <CommentComposer
          text={commentDraft.text}
          kind={commentDraft.kind}
          area={areaSize(draftNode, commentDraft.places[0]?.mark)}
          left={draftPin.left}
          top={draftPin.top}
          viewport={viewport}
          bottomInset={props.bottomInset}
          onChange={(text) => setCommentDraft((current) => current && { ...current, text })}
          onKind={(kind) => setCommentDraft((current) => current && { ...current, kind })}
          onCancel={closeComment}
          onMinimize={minimizeDraft}
          onSubmit={submitComment}
        />
      ) : null}
      {words !== null && words.nodeId === activeNodeId ? (
        <SelectionCommentButton left={words.left} top={words.top} onComment={commentOnWords} />
      ) : null}
      {openPin !== null && openPinNode?.kind === "visual" ? (
        <CommentCard
          key={openPin.annotationId}
          pin={openPin}
          area={areaSize(openPinNode, openPin.marks[0])}
          replyDrafts={props.notebook.replies}
          left={(openPinNode.x + openPin.at.x * openPinNode.w) * camera.z + camera.x}
          top={(openPinNode.y + openPin.at.y * openPinNode.h) * camera.z + camera.y}
          viewport={viewport}
          bottomInset={props.bottomInset}
          resolved={resolved[openPin.annotationId] === true}
          onClose={() => {
            setOpenPinId(null);
            viewportElement?.focus({ preventScroll: true });
          }}
          onResolve={(next) => {
            setCommentResolved(props.threadRef, openPin.annotationId, next);
            // A resolved comment leaves the canvas, unless resolved ones are shown.
            if (next && !showResolved) setOpenPinId(null);
          }}
          onRemove={(annotationId) => {
            removePreviewAnnotation(props.threadRef, annotationId);
            if (annotationId === openPin.annotationId) setOpenPinId(null);
          }}
          onReply={(text, how) => replyToComment(openPin, text, how)}
        />
      ) : null}
    </>
  );
}

/**
 * Lays a canvas control on the canvas's own ground, so a page behind it never shows through:
 * outline controls are see-through in dark mode, and look as they do on the empty canvas here.
 */
function OnCanvasGround(props: { readonly children: ReactNode }) {
  return (
    <span className="pointer-events-auto flex rounded-(--control-radius) bg-background">
      <span className="flex rounded-(--control-radius) bg-muted/40">{props.children}</span>
    </span>
  );
}
