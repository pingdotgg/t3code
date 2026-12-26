import { type AssetResource } from "@t3tools/contracts/assets";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT } from "gt-react";
import {
  CopyPlusIcon,
  ExternalLinkIcon,
  FrameIcon,
  MonitorIcon,
  SmartphoneIcon,
  TabletIcon,
  ChevronDownIcon,
  PauseIcon,
  PlayIcon,
  XIcon,
} from "lucide-react";
import { type PointerEvent as ReactPointerEvent, memo, useEffect, useRef, useState } from "react";
import { useAssetUrlState } from "~/assets/assetUrls";
import {
  Menu,
  MenuTrigger,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuShortcut,
} from "~/components/ui/menu";
import { Button } from "~/components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import { CommentPinView, DraftPinView, COMMENT_CURSOR, UNZOOM } from "./CanvasCommentViews";
import {
  type CanvasArea,
  type CanvasCommentPin,
  type CanvasMark,
  type CanvasPageLayout,
} from "@t3tools/client-runtime/preview/canvas-comments";
import {
  CANVAS_VIEWPORTS,
  hoverPageElement,
  type PageAnchor,
  type PageBox,
} from "@t3tools/client-runtime/preview/canvas-page-bridge";
import {
  type CanvasNode,
  type PreviewFrame,
  type CanvasPoint,
  type CanvasSize,
  type CanvasVisual,
  canResizePage,
} from "@t3tools/client-runtime/preview/canvas-rows";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { CanvasLabel, CanvasNoteCard } from "./CanvasNoteCard";
import { CanvasVisualView, PAGE_SCREEN_SIZE } from "./CanvasVisualView";

// Memoized: the frames are rendered in one list, so without it a change to one remakes them all.
export const CanvasNodeView = memo(function CanvasNodeView(props: {
  readonly node: CanvasNode;
  readonly threadRef: ScopedThreadRef;
  readonly workspaceRoot: string | null;
  readonly revision: string;
  /** Its place in the stack: moved items over the rest, the latest moved on top. */
  readonly layer: number;
  /** Zoomed in far enough that its name shows above it; for a row's title, that it shows. */
  readonly labelled: boolean;
  readonly live: boolean;
  /** Pages show their colours in place of themselves while the canvas zooms. */
  readonly standIn: boolean;
  readonly active: boolean;
  /** Shown since the canvas was last open. */
  readonly fresh: boolean;
  readonly livePreview: boolean;
  readonly dragging: boolean;
  /** The comment tool is on: a click places a pin instead of moving the item. */
  readonly commenting: boolean;
  /** Its motion is held still. */
  readonly paused: boolean;
  readonly onPause: (id: string, paused: boolean) => void;
  /** Takes it off the canvas; the chat and its file keep it. */
  readonly onRemove: (id: string) => void;
  /** Its page can be copied beside it, to try changes on. */
  readonly canDuplicate: boolean;
  readonly onDuplicate: (id: string) => void;
  readonly duplicating: boolean;
  /** A page shown as one screen that scrolls inside, rather than whole. */
  readonly screen: CanvasSize | null;
  readonly onScreen: (id: string, screen: CanvasSize | null) => void;
  readonly onCommentSection: (
    id: string,
    frame: Window,
    area: CanvasArea,
    pageRect: PageBox,
  ) => void;
  /** The elements its comments are on, and where it reports the page is now. */
  readonly anchors: ReadonlyArray<PageAnchor>;
  readonly onLayout: (id: string, layout: CanvasPageLayout) => void;
  readonly pins: ReadonlyArray<CanvasCommentPin>;
  /** The thread's resolved comments, by their first message's id. */
  readonly resolved: Readonly<Record<string, true>>;
  /** The places of the comment being written here, and its pin once it has a place. */
  readonly draftMarks: ReadonlyArray<CanvasMark>;
  readonly draftPinAt: CanvasPoint | null;
  readonly openPinId: string | null;
  readonly onOpenPin: (annotationId: string | null) => void;
  readonly onActivate: (id: string) => void;
  readonly onExit: () => void;
  readonly onMeasure: (id: string, size: CanvasSize) => void;
  readonly onPointerDown: (id: string, event: ReactPointerEvent<HTMLDivElement>) => void;
  readonly onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => void;
  readonly onPointerUp: (event: ReactPointerEvent<HTMLDivElement>) => void;
}) {
  const {
    node,
    threadRef,
    workspaceRoot,
    revision,
    layer,
    labelled,
    live,
    standIn,
    active,
    fresh,
    livePreview,
    dragging,
    commenting,
    paused,
    onPause,
    onRemove,
    canDuplicate,
    onDuplicate,
    duplicating,
    screen,
    onScreen,
    onCommentSection,
    anchors,
    onLayout,
    pins,
    resolved,
    draftMarks,
    draftPinAt,
    openPinId,
    onOpenPin,
    onActivate,
    onExit,
    onMeasure: onNodeMeasure,
    onPointerDown,
    onPointerMove,
    onPointerUp,
  } = props;
  const gt = useGT();
  const id = node.id;
  const hoverFrameRef = useRef<number | null>(null);
  const hoverPendingRef = useRef<{
    readonly target: HTMLDivElement;
    readonly clientX: number;
    readonly clientY: number;
  } | null>(null);
  const cancelHover = () => {
    hoverPendingRef.current = null;
    if (hoverFrameRef.current !== null) {
      cancelAnimationFrame(hoverFrameRef.current);
      hoverFrameRef.current = null;
    }
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels a pending hover animation frame when the node unmounts
  useEffect(
    () => () => {
      hoverPendingRef.current = null;
      if (hoverFrameRef.current !== null) {
        cancelAnimationFrame(hoverFrameRef.current);
        hoverFrameRef.current = null;
      }
    },
    [],
  );
  const interactive =
    node.kind === "visual" &&
    node.visual.kind !== "image" &&
    node.visual.kind !== "video" &&
    (livePreview ||
      node.visual.kind !== "page" ||
      node.visual.resource._tag !== "preview" ||
      !node.visual.resource.raster);
  const handleActivate = () => onActivate(id);
  return (
    <div
      data-board-node={id}
      data-fresh={fresh || undefined}
      className={cn(
        "group/item absolute rounded-sm",
        active ? "" : dragging ? "cursor-grabbing" : commenting ? "cursor-default" : "cursor-grab",
      )}
      style={{
        left: node.x,
        top: node.y,
        width: node.w,
        height: node.h,
        zIndex: layer === 0 ? undefined : layer,
        ...(commenting && node.kind === "visual" && !active ? { cursor: COMMENT_CURSOR } : {}),
      }}
      onPointerDown={(event) => {
        cancelHover();
        onPointerDown(id, event);
      }}
      onPointerMove={(event) => {
        onPointerMove(event);
        if (!commenting || event.buttons) return;
        hoverPendingRef.current = {
          target: event.currentTarget,
          clientX: event.clientX,
          clientY: event.clientY,
        };
        if (hoverFrameRef.current !== null) return;
        hoverFrameRef.current = requestAnimationFrame(() => {
          hoverFrameRef.current = null;
          const pending = hoverPendingRef.current;
          hoverPendingRef.current = null;
          if (!pending) return;
          const frame = pending.target.querySelector("iframe");
          if (!frame?.contentWindow) return;
          const rect = frame.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return;
          hoverPageElement(
            frame.contentWindow,
            ((pending.clientX - rect.left) * frame.offsetWidth) / rect.width,
            ((pending.clientY - rect.top) * frame.offsetHeight) / rect.height,
          );
        });
      }}
      onPointerLeave={(event) => {
        cancelHover();
        const frame = event.currentTarget.querySelector("iframe");
        if (frame?.contentWindow) hoverPageElement(frame.contentWindow, -1, -1);
      }}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onDoubleClick={interactive && !commenting ? handleActivate : undefined}
    >
      <CanvasNodeBody
        id={id}
        kind={node.kind}
        titleText={node.kind === "title" ? node.text : null}
        note={node.kind === "note" ? node.note : null}
        visual={node.kind === "visual" ? node.visual : null}
        threadRef={threadRef}
        workspaceRoot={workspaceRoot}
        revision={revision}
        labelled={labelled}
        live={live}
        standIn={standIn}
        active={active}
        livePreview={livePreview}
        commenting={commenting}
        paused={paused}
        onPause={onPause}
        onRemove={onRemove}
        canDuplicate={canDuplicate}
        onDuplicate={onDuplicate}
        duplicating={duplicating}
        screen={screen}
        onScreen={onScreen}
        onCommentSection={onCommentSection}
        anchors={anchors}
        onLayout={onLayout}
        pins={pins}
        resolved={resolved}
        draftMarks={draftMarks}
        draftPinAt={draftPinAt}
        openPinId={openPinId}
        onOpenPin={onOpenPin}
        onActivate={onActivate}
        onExit={onExit}
        onMeasure={onNodeMeasure}
        openPreviewLabel={gt`Open preview`}
      />
    </div>
  );
});

// Memoized without node coordinates so dragging a frame or markdown note skips inner re-renders.
const CanvasNodeBody = memo(function CanvasNodeBody(props: {
  readonly id: string;
  readonly kind: CanvasNode["kind"];
  readonly titleText: string | null;
  readonly note: CanvasNode extends infer N
    ? N extends { readonly kind: "note"; readonly note: infer T }
      ? T | null
      : never
    : never;
  readonly visual: CanvasVisual | null;
  readonly threadRef: ScopedThreadRef;
  readonly workspaceRoot: string | null;
  readonly revision: string;
  readonly labelled: boolean;
  readonly live: boolean;
  readonly standIn: boolean;
  readonly active: boolean;
  readonly livePreview: boolean;
  readonly commenting: boolean;
  readonly paused: boolean;
  readonly onPause: (id: string, paused: boolean) => void;
  readonly onRemove: (id: string) => void;
  readonly canDuplicate: boolean;
  readonly onDuplicate: (id: string) => void;
  readonly duplicating: boolean;
  readonly screen: CanvasSize | null;
  readonly onScreen: (id: string, screen: CanvasSize | null) => void;
  readonly onCommentSection: (
    id: string,
    frame: Window,
    area: CanvasArea,
    pageRect: PageBox,
  ) => void;
  readonly anchors: ReadonlyArray<PageAnchor>;
  readonly onLayout: (id: string, layout: CanvasPageLayout) => void;
  readonly pins: ReadonlyArray<CanvasCommentPin>;
  readonly resolved: Readonly<Record<string, true>>;
  readonly draftMarks: ReadonlyArray<CanvasMark>;
  readonly draftPinAt: CanvasPoint | null;
  readonly openPinId: string | null;
  readonly onOpenPin: (annotationId: string | null) => void;
  readonly onActivate: (id: string) => void;
  readonly onExit: () => void;
  readonly onMeasure: (id: string, size: CanvasSize) => void;
  readonly openPreviewLabel: string;
}) {
  const {
    id,
    kind,
    titleText,
    note,
    visual,
    threadRef,
    workspaceRoot,
    revision,
    labelled,
    live,
    standIn,
    active,
    livePreview,
    commenting,
    paused,
    onPause,
    onRemove,
    canDuplicate,
    onDuplicate,
    duplicating,
    screen,
    onScreen,
    onCommentSection,
    anchors,
    onLayout,
    pins,
    resolved,
    draftMarks,
    draftPinAt,
    openPinId,
    onOpenPin,
    onActivate,
    onExit,
    onMeasure: onNodeMeasure,
    openPreviewLabel,
  } = props;
  const onMeasure = (size: CanvasSize) => onNodeMeasure(id, size);
  if (kind === "title") {
    return labelled && titleText !== null ? (
      <CanvasLabel id={id} threadRef={threadRef} text={titleText} heading />
    ) : null;
  }
  if (kind === "note") {
    return note !== null ? (
      <CanvasNoteCard
        noteId={id}
        itemId={note.itemId}
        text={note.text}
        threadRef={threadRef}
        workspaceRoot={workspaceRoot}
        onMeasure={onMeasure}
      />
    ) : null;
  }
  if (visual === null) return null;
  const moving =
    (visual.kind === "page" && visual.resource._tag !== "preview") ||
    visual.kind === "video" ||
    visual.kind === "render";
  return (
    <>
      {labelled ? (
        <div
          className="absolute bottom-full left-0 flex origin-bottom-left items-end pb-1 text-xs whitespace-nowrap text-muted-foreground"
          onPointerDown={commenting ? (event) => event.stopPropagation() : undefined}
          // As wide as the frame on screen, so the pause button sits over its right edge.
          style={{ width: "calc(var(--z) * 100%)", transform: UNZOOM }}
        >
          <CanvasLabel
            snapshot={visual.kind === "page" && visual.resource._tag === "preview"}
            readOnly={commenting}
            id={id + ":label"}
            threadRef={threadRef}
            text={visual.title}
          />
          {livePreview && !commenting ? (
            <span className={HOVER_ACTION}>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={openPreviewLabel}
                      onPointerDown={(event) => event.stopPropagation()}
                      onDoubleClick={(event) => event.stopPropagation()}
                      onClick={() => onActivate(id)}
                    />
                  }
                >
                  <PlayIcon />
                </TooltipTrigger>
                <TooltipPopup side="top">{openPreviewLabel}</TooltipPopup>
              </Tooltip>
            </span>
          ) : null}
          {canResizePage(visual) ? (
            <PageViewButton
              original={visual.resource._tag === "preview" ? visual.resource : null}
              screen={screen}
              onScreen={(next) => onScreen(id, next)}
            />
          ) : null}
          {visual.kind === "page" && visual.resource._tag !== "preview" ? (
            <>
              {canDuplicate ? (
                <DuplicateButton busy={duplicating} onDuplicate={() => onDuplicate(id)} />
              ) : null}
              <OpenPageButton
                resource={visual.resource}
                environmentId={threadRef.environmentId}
                revision={revision}
              />
            </>
          ) : null}
          {moving ? <PauseButton paused={paused} onPause={(next) => onPause(id, next)} /> : null}
          <RemoveButton onRemove={() => onRemove(id)} />
        </div>
      ) : null}
      <div
        className={cn(
          "size-full overflow-hidden rounded-sm bg-background shadow-sm ring-1 ring-border",
          active && "ring-2 ring-primary",
        )}
      >
        <CanvasVisualView
          onExit={onExit}
          visual={visual}
          threadRef={threadRef}
          revision={revision}
          live={live}
          active={active}
          paused={paused}
          screen={screen}
          standIn={standIn}
          onCommentSection={(frame, area, pageRect) => onCommentSection(id, frame, area, pageRect)}
          anchors={anchors}
          onLayout={(layout) => onLayout(id, layout)}
          onMeasure={onMeasure}
        />
      </div>
      {pins.map((pin) => (
        <CommentPinView
          key={pin.annotationId}
          pin={pin}
          open={openPinId === pin.annotationId}
          resolved={resolved[pin.annotationId] === true}
          onToggle={() => onOpenPin(openPinId === pin.annotationId ? null : pin.annotationId)}
        />
      ))}
      {draftMarks.length > 0 ? <DraftPinView marks={draftMarks} pinAt={draftPinAt} /> : null}
    </>
  );
});

/**
 * Holds a page's or video's motion still, to comment on a moment, or lets it go. It shows on
 * hover, and stays while the item is held still.
 */
/** A frame action shown on hover: hidden, it takes no room from the frame's title. */
const HOVER_ACTION =
  "-my-1 max-w-0 shrink-0 overflow-hidden opacity-0 group-hover/item:ml-1 group-hover/item:max-w-none group-hover/item:opacity-100 has-focus-visible:ml-1 has-focus-visible:max-w-none has-focus-visible:opacity-100";
/** A frame action that stays in view, because it shows a state the frame is in. */
const SHOWN_ACTION = "-my-1 ml-1 shrink-0";

function PauseButton(props: {
  readonly paused: boolean;
  readonly onPause: (paused: boolean) => void;
}) {
  const gt = useGT();
  return (
    <span className={props.paused ? HOVER_ACTION : SHOWN_ACTION}>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={props.paused ? gt`Play` : gt`Pause`}
              aria-pressed={props.paused}
              data-canvas-pause={props.paused ? "paused" : "playing"}
              onPointerDown={(event) => event.stopPropagation()}
              onDoubleClick={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                props.onPause(!props.paused);
              }}
            />
          }
        >
          {props.paused ? <PlayIcon /> : <PauseIcon />}
        </TooltipTrigger>
        <TooltipPopup side="top">
          {props.paused ? <T>Play again</T> : <T>Pause its motion, to comment on a moment</T>}
        </TooltipPopup>
      </Tooltip>
    </span>
  );
}

/** Over a frame's top right, shown on hover: takes it off the canvas. */
function RemoveButton(props: { readonly onRemove: () => void }) {
  const gt = useGT();
  return (
    <span className={HOVER_ACTION}>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={gt`Remove from canvas`}
              data-canvas-remove
              onPointerDown={(event) => event.stopPropagation()}
              onDoubleClick={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                props.onRemove();
              }}
            />
          }
        >
          <XIcon />
        </TooltipTrigger>
        <TooltipPopup side="top">
          <T>Remove from canvas. The chat and the file keep it.</T>
        </TooltipPopup>
      </Tooltip>
    </span>
  );
}

function PageViewButton(props: {
  readonly original: PreviewFrame | null;
  readonly screen: CanvasSize | null;
  readonly onScreen: (screen: CanvasSize | null) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const views = [
    {
      id: "whole",
      size: null,
      label: gt`Full page`,
      icon: FrameIcon,
    },
    ...(props.original
      ? [
          {
            id: "original",
            size: { w: props.original.width, h: props.original.height },
            label: gt`Original`,
            icon: FrameIcon,
          },
        ]
      : []),
    { id: "desktop", size: PAGE_SCREEN_SIZE, label: gt`Desktop`, icon: MonitorIcon },
    { id: "tablet", size: CANVAS_VIEWPORTS.tablet, label: gt`Tablet`, icon: TabletIcon },
    { id: "mobile", size: CANVAS_VIEWPORTS.mobile, label: gt`Mobile`, icon: SmartphoneIcon },
  ].filter(
    ({ id, size }) =>
      id === "original" ||
      !size ||
      !props.original ||
      size.w !== props.original.width ||
      size.h !== props.original.height,
  );
  const current = views.find(
    (v) => v.size?.w === props.screen?.w && v.size?.h === props.screen?.h,
  ) ?? { id: "custom", icon: FrameIcon, label: `${props.screen?.w} × ${props.screen?.h}` };
  return (
    <span
      className={cn("order-last", props.screen || open ? SHOWN_ACTION : HOVER_ACTION)}
      onPointerDown={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      <Menu open={open} onOpenChange={setOpen}>
        <MenuTrigger
          render={
            <Button
              variant="ghost"
              size="xs"
              aria-label={gt`Page viewport`}
              data-canvas-page-view={current.id}
            />
          }
        >
          <current.icon />
          {current.label}
          <ChevronDownIcon />
        </MenuTrigger>
        <MenuPopup align="end" className="min-w-52">
          <MenuRadioGroup
            value={current.id}
            onValueChange={(id) => {
              const view = views.find((option) => option.id === id);
              if (view) props.onScreen(view.size);
            }}
          >
            {views.map(({ id, label, icon: Icon, size }) => (
              <MenuRadioItem key={id} value={id} closeOnClick>
                <span className="flex items-center gap-2">
                  <Icon />
                  {label}
                  {size && (
                    <MenuShortcut>
                      {size.w} × {size.h}
                    </MenuShortcut>
                  )}
                </span>
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuPopup>
      </Menu>
    </span>
  );
}

/** Copies a page beside itself, so a change can be tried without losing the original. */
function DuplicateButton(props: { readonly busy: boolean; readonly onDuplicate: () => void }) {
  const gt = useGT();
  return (
    <span className={HOVER_ACTION}>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={gt`Duplicate`}
              disabled={props.busy}
              data-canvas-duplicate
              onPointerDown={(event) => event.stopPropagation()}
              onDoubleClick={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                props.onDuplicate();
              }}
            />
          }
        >
          <CopyPlusIcon />
        </TooltipTrigger>
        <TooltipPopup side="top">
          <T>Duplicate, to try changes on a copy</T>
        </TooltipPopup>
      </Tooltip>
    </span>
  );
}

/** Opens a page in a new tab, as a website, in the sandbox the server serves pages in. */
function OpenPageButton(props: {
  readonly resource: AssetResource;
  readonly environmentId: EnvironmentId;
  readonly revision: string;
}) {
  const ownerWindow = useOwnerWindow();
  const gt = useGT();
  const asset = useAssetUrlState(props.environmentId, props.resource, props.revision);
  const url = asset._tag === "Success" ? asset.url : null;
  return (
    <span className={HOVER_ACTION}>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={gt`Open in a new tab`}
              disabled={url === null}
              data-canvas-open-page
              onPointerDown={(event) => event.stopPropagation()}
              onDoubleClick={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                if (url !== null) ownerWindow.open(url, "_blank", "noopener,noreferrer");
              }}
            />
          }
        >
          <ExternalLinkIcon />
        </TooltipTrigger>
        <TooltipPopup side="top">
          <T>Open as a website in a new tab</T>
        </TooltipPopup>
      </Tooltip>
    </span>
  );
}
