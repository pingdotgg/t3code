import { type AssetResource } from "@t3tools/contracts/assets";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  HTML_RENDER_COLUMN_WIDTH,
  htmlRenderFileName,
  htmlRenderFitHeight,
} from "@t3tools/shared/htmlRender";
import { T, Var } from "gt-react";
import {
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useAssetUrlState } from "~/assets/assetUrls";
import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";
import { HtmlRenderDocument } from "~/components/files/BrowserDocumentFrame";
import { cn, randomUUID } from "~/lib/utils";
import { SectionCommentButton, UNZOOM } from "./CanvasCommentViews";
import {
  type CanvasArea,
  type CanvasPageLayout,
} from "@t3tools/client-runtime/preview/canvas-comments";
import {
  samePageBox,
  offlineCanvasPage,
  freezePage,
  PAGE_MAX_HEIGHT,
  PAGE_VIEWPORT_HEIGHT,
  PAGE_VIEWPORT_WIDTH,
  type PageAnchor,
  type PageBlock,
  type PageBox,
  type PageMessage,
  pageFrameSize,
  type PageSection,
  readPageMessage,
  requestPageAnchors,
  withCanvasBridge,
} from "@t3tools/client-runtime/preview/canvas-page-bridge";
import {
  type CanvasMedia,
  type PreviewFrame,
  type CanvasSize,
  type CanvasVisual,
  fitMediaSize,
  isDrawing,
} from "@t3tools/client-runtime/preview/canvas-rows";
import { useOwnerWindow } from "~/lib/ownerWindow";

/** What a page drew when it last ran: its box, its colour and the blocks it is made of. */
interface PageSketch {
  readonly box: PageBox;
  readonly color: string | null;
  readonly blocks: ReadonlyArray<PageBlock>;
}

/** How many pages keep their sketch; the one drawn longest ago is forgotten first. */
const REMEMBERED_SKETCHES = 300;

/**
 * Each page's sketch, by its frame, so a page that stops running (zoomed out, or the canvas
 * closed) still shows its shapes and colours, and one that starts again shows them as it loads.
 * Device state for this tab only, as `rememberedViews` is.
 */
const pageSketches = new Map<string, PageSketch>();

function rememberSketch(key: string, sketch: PageSketch) {
  pageSketches.delete(key);
  pageSketches.set(key, sketch);
  for (const oldest of pageSketches.keys()) {
    if (pageSketches.size <= REMEMBERED_SKETCHES) break;
    pageSketches.delete(oldest);
  }
}

export function CanvasVisualView(props: {
  readonly onExit: () => void;
  readonly visual: CanvasVisual;
  readonly threadRef: ScopedThreadRef;
  readonly revision: string;
  readonly live: boolean;
  readonly active: boolean;
  readonly paused: boolean;
  readonly screen: CanvasSize | null;
  readonly standIn: boolean;
  readonly onCommentSection: (frame: Window, area: CanvasArea, pageRect: PageBox) => void;
  /** The elements its comments are on, and where it reports the page is now. */
  readonly anchors: ReadonlyArray<PageAnchor>;
  readonly onLayout: (layout: CanvasPageLayout) => void;
  readonly onMeasure: (size: CanvasSize) => void;
}) {
  const { visual } = props;
  switch (visual.kind) {
    case "render":
      return props.live ? (
        <CanvasRender
          onExit={props.onExit}
          paused={props.paused}
          visual={visual}
          threadRef={props.threadRef}
          active={props.active}
          standIn={props.standIn}
          onMeasure={props.onMeasure}
        />
      ) : (
        <CanvasPlaceholder title={visual.title} />
      );
    case "page":
      if (visual.resource._tag === "preview")
        return props.live ? (
          <OfflinePage
            wholePage={!props.screen && !visual.resource.raster}
            onMeasure={props.onMeasure}
            frame={visual.resource}
            onCommentSection={props.onCommentSection}
            active={props.active}
            title={visual.title}
            anchors={props.anchors}
            onLayout={props.onLayout}
          />
        ) : (
          <CanvasPlaceholder title={visual.title} />
        );
      return props.live ? (
        <CanvasPage
          sketchKey={`${props.threadRef.environmentId}:${visual.id}:${props.screen ? "screen" : "whole"}`}
          resource={visual.resource}
          title={visual.title}
          environmentId={props.threadRef.environmentId}
          revision={props.revision}
          active={props.active}
          paused={props.paused}
          screen={props.screen}
          standIn={props.standIn}
          onCommentSection={props.onCommentSection}
          anchors={props.anchors}
          onLayout={props.onLayout}
          onMeasure={props.onMeasure}
        />
      ) : (
        <PagePlaceholder
          sketchKey={`${props.threadRef.environmentId}:${visual.id}:${props.screen ? "screen" : "whole"}`}
          title={visual.title}
          screen={props.screen}
        />
      );
    case "image":
    case "video":
      // Gate the component itself so distant files never request an asset URL.
      if (!props.live) return <CanvasPlaceholder title={visual.title} />;
      return (
        <CanvasMediaView
          media={visual.media}
          title={visual.title}
          video={visual.kind === "video"}
          drawing={isDrawing(visual)}
          environmentId={props.threadRef.environmentId}
          revision={props.revision}
          paused={props.paused}
          onMeasure={props.onMeasure}
        />
      );
  }
}

// Messages can arrive back to back before React commits. Pair each measurement
// with the last one from the same iframe, including a just-restored scroll position.
function usePageLayout(onLayout: (layout: CanvasPageLayout) => void) {
  const frame = useRef<PageBox | null>(null);
  const anchors = useRef<CanvasPageLayout["anchors"]>({});
  return (message: PageMessage, screen: boolean) => {
    if (message.type === "anchors") {
      anchors.current = Object.fromEntries(
        message.anchors.map(({ selector, at }) => [selector, at]),
      );
    } else if (screen && message.type === "viewport") {
      frame.current = message.frame;
    } else if (!screen && message.type === "box") {
      frame.current = frameOn(message.box);
    } else return;
    if (frame.current) onLayout({ frame: frame.current, anchors: anchors.current });
  };
}

function OfflinePage(props: {
  readonly wholePage: boolean;
  readonly onMeasure: (size: CanvasSize) => void;
  readonly onCommentSection: (frame: Window, area: CanvasArea, pageRect: PageBox) => void;
  readonly anchors: ReadonlyArray<PageAnchor>;
  readonly onLayout: (layout: CanvasPageLayout) => void;
  readonly frame: PreviewFrame;
  readonly active: boolean;
  readonly title: string;
}) {
  const ownerWindow = useOwnerWindow();
  const [nonce] = useState(() => randomUUID());
  const { html, width, height } = props.frame;
  const srcDoc = offlineCanvasPage(html, width, height, nonce, props.wholePage);
  const scheme = /^<html\b[^>]*\bdata-t3-scheme="(dark|light)"/i.exec(html)?.[1];
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [sections, setSections] = useState<ReadonlyArray<PageSection>>([]);
  const [view, setView] = useState<PageBox>({ x: 0, y: 0, w: width, h: height });
  const reportLayout = usePageLayout(props.onLayout);
  const receive = useEffectEvent((event: MessageEvent) => {
    if (!event.source || event.source !== frameRef.current?.contentWindow) return;
    const message = readPageMessage(event.data);
    if (message?.type === "sections") setSections(message.sections);
    if (message?.type === "viewport") {
      setView((previous) => (samePageBox(previous, message.frame) ? previous : message.frame));
    }
    if (message?.type === "box" && props.wholePage) {
      const size = pageFrameSize(message.box);
      setView({ x: 0, y: 0, ...size });
      props.onMeasure(size);
    }
    if (message) reportLayout(message, !props.wholePage);
  });
  const requestAnchors = () => {
    const frame = frameRef.current?.contentWindow;
    if (frame) requestPageAnchors(frame, props.anchors);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- isolated documents report their scroll offset, sections and verified pin anchors
  useLayoutEffect(() => {
    const listen = (event: MessageEvent) => receive(event);
    ownerWindow.addEventListener("message", listen);
    return () => ownerWindow.removeEventListener("message", listen);
  }, [ownerWindow]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the isolated page which comment anchors to track when its comments change
  useEffect(() => {
    const frame = frameRef.current?.contentWindow;
    if (frame) requestPageAnchors(frame, props.anchors);
  }, [props.anchors]);
  return (
    <SectionOverlay
      sections={sections}
      view={view}
      active={props.active}
      onComment={props.onCommentSection}
    >
      <iframe
        ref={frameRef}
        onLoad={requestAnchors}
        sandbox="allow-scripts"
        srcDoc={srcDoc}
        style={{ colorScheme: scheme }}
        title={props.title}
        width={width}
        height={height}
        className={cn("block size-full border-0 bg-white", !props.active && "pointer-events-none")}
      />
    </SectionOverlay>
  );
}

function CanvasPlaceholder(props: { readonly title: string }) {
  return (
    <div className="flex size-full items-center justify-center bg-muted/60 p-8 text-center text-4xl text-muted-foreground">
      {props.title}
    </div>
  );
}

/** A page that is not running: its sketch from when it last ran, or else its name. */
function PagePlaceholder(props: {
  readonly sketchKey: string;
  readonly title: string;
  readonly screen: CanvasSize | null;
}) {
  // As it was when the page stopped: it does not change while the page is not running.
  const [sketch] = useState(() => pageSketches.get(props.sketchKey) ?? null);
  if (sketch === null) return <CanvasPlaceholder title={props.title} />;
  const view = pageView(sketch.box, props.screen);
  return (
    <div className="relative size-full overflow-hidden bg-white">
      <PageSketchView sketch={sketch} left={-view.x} top={-view.y} height={view.height} />
    </div>
  );
}

/** A page in blocks of its colours, as a map shows a coarse tile until the detail comes. */
function PageSketchView(props: {
  readonly sketch: Pick<PageSketch, "color" | "blocks">;
  readonly left: number;
  readonly top: number;
  readonly height: number;
}) {
  return (
    <svg
      aria-hidden
      data-canvas-sketch
      className="pointer-events-none absolute"
      style={{ left: props.left, top: props.top, background: props.sketch.color ?? undefined }}
      width={PAGE_VIEWPORT_WIDTH}
      height={props.height}
    >
      {props.sketch.blocks.map((block) => (
        <rect
          key={`${block.x},${block.y},${block.w},${block.h},${block.color}`}
          x={block.x}
          y={block.y}
          width={block.w}
          height={block.h}
          rx={block.r}
          fill={block.color}
          opacity={block.o}
        />
      ))}
    </svg>
  );
}

/** A page the agent rendered in the chat, from the copy T3 saved of it. */
function CanvasRender(props: {
  readonly paused: boolean;
  readonly onExit: () => void;
  readonly visual: Extract<CanvasVisual, { readonly kind: "render" }>;
  readonly threadRef: ScopedThreadRef;
  readonly active: boolean;
  readonly standIn: boolean;
  readonly onMeasure: (size: CanvasSize) => void;
}) {
  const { attachmentId, title } = props.visual.htmlRender;
  const resource: AssetResource = {
    _tag: "attachment",
    attachmentId,
    fileName: htmlRenderFileName(title),
    mimeType: "text/html",
    disposition: "inline",
  };
  // The frame keeps the first URL it loads, so later mints do not reload the page.
  const [src, setSrc] = useState<string | null>(null);
  const asset = useLongLivedAssetUrl(src === null ? props.threadRef.environmentId : null, resource);
  if (src === null && asset._tag === "Success") setSrc(asset.url);
  if (src === null) {
    return asset._tag === "Failure" ? <MissingFile name={title} /> : null;
  }
  return (
    <div
      className={cn("size-full", props.active ? "" : "pointer-events-none")}
      style={{ visibility: props.standIn ? "hidden" : undefined }}
    >
      <HtmlRenderDocument
        canvasPaused={props.paused}
        src={src}
        title={title}
        threadRef={props.threadRef}
        className="block size-full"
        containScroll
        {...(props.active ? { onUnhandledEscape: props.onExit } : {})}
        onContentHeight={(height) =>
          props.onMeasure({
            w: HTML_RENDER_COLUMN_WIDTH,
            h: htmlRenderFitHeight(props.visual.htmlRender, HTML_RENDER_COLUMN_WIDTH, height),
          })
        }
      />
    </div>
  );
}

interface LoadedPage {
  /** The file as the agent wrote it; a new link to the same text keeps the page running. */
  readonly source: string;
  /** Where it was served from, which its links and files resolve against. */
  readonly base: string;
}

/** A page shown as one screen: the size a desktop browser shows it at. */
export const PAGE_SCREEN_SIZE: CanvasSize = { w: PAGE_VIEWPORT_WIDTH, h: PAGE_VIEWPORT_HEIGHT };

/**
 * Where a page sits in its frame: shown as one screen from its top left, as a browser shows it;
 * whole, it hugs what it draws.
 */
function pageView(box: PageBox | null, screen: CanvasSize | null) {
  const x = screen ? 0 : (box?.x ?? 0);
  const y = screen ? 0 : (box?.y ?? 0);
  const height = screen
    ? screen.h
    : Math.max(PAGE_VIEWPORT_HEIGHT, y + Math.min(box?.h ?? 0, PAGE_MAX_HEIGHT));
  return { x, y, height };
}

/** The part of a page its frame shows, in the page's px, from what the page draws. */
function frameOn(box: PageBox): PageBox {
  return { x: box.x, y: box.y, ...pageFrameSize(box) };
}

/**
 * A page the agent wrote, framed to what it draws. It runs with the canvas bridge, which
 * measures it and finds the element under a comment's pin.
 */
function CanvasPage(props: {
  /** Where its sketch is remembered. */
  readonly sketchKey: string;
  readonly resource: AssetResource;
  readonly title: string;
  readonly environmentId: EnvironmentId;
  readonly revision: string;
  readonly active: boolean;
  /** Its motion is held still. */
  readonly paused: boolean;
  /** One screen that scrolls inside, rather than the whole page at once. */
  readonly screen: CanvasSize | null;
  /** The canvas zooms on a device that cannot redraw pages each step: its colours stand in. */
  readonly standIn: boolean;
  readonly onCommentSection: (frame: Window, area: CanvasArea, pageRect: PageBox) => void;
  /** The elements its comments are on, and where it reports the page is now. */
  readonly anchors: ReadonlyArray<PageAnchor>;
  readonly onLayout: (layout: CanvasPageLayout) => void;
  readonly onMeasure: (size: CanvasSize) => void;
}) {
  const ownerWindow = useOwnerWindow();
  const asset = useAssetUrlState(props.environmentId, props.resource, props.revision);
  const url = asset._tag === "Success" ? asset.url : null;
  const [page, setPage] = useState<LoadedPage | "failed" | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the page's file to run it with the canvas bridge; the sandboxed frame cannot be reached otherwise
  useEffect(() => {
    if (url === null) return;
    const controller = new AbortController();
    void fetch(url, { signal: controller.signal })
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.text();
      })
      .then((source) =>
        setPage((previous) =>
          previous !== null && previous !== "failed" && previous.source === source
            ? previous
            : { source, base: new URL(url, ownerWindow.location.href).href },
        ),
      )
      .catch(() => {
        if (!controller.signal.aborted) setPage("failed");
      });
    return () => controller.abort();
  }, [url, ownerWindow]);
  // From its sketch, so a page that starts again is framed and drawn as it was while it loads.
  const [remembered] = useState(() => pageSketches.get(props.sketchKey) ?? null);
  const [sketch, setSketch] = useState(remembered);
  const latest = useRef(remembered);
  const box = sketch?.box ?? null;
  /** The colour the page paints and the blocks it is made of, as it reports them. */
  const color = sketch?.color ?? null;
  const blocks = sketch?.blocks ?? [];
  /** The page has drawn itself since this frame started it. */
  const [drawn, setDrawn] = useState(false);
  const [sections, setSections] = useState<ReadonlyArray<PageSection>>([]);
  const [screenView, setScreenView] = useState<PageBox>({
    x: 0,
    y: 0,
    ...(props.screen ?? PAGE_SCREEN_SIZE),
  });
  const reportLayout = usePageLayout(props.onLayout);
  const frameRef = useRef<HTMLIFrameElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the sandboxed page which elements its comments are on, so it says where they move; only the page can find them
  useEffect(() => {
    const target = frameRef.current?.contentWindow;
    if (target) requestPageAnchors(target, props.anchors);
  }, [props.anchors]);
  const onMessage = useEffectEvent((event: MessageEvent) => {
    if (event.source === null || event.source !== frameRef.current?.contentWindow) return;
    const message = readPageMessage(event.data);
    if (message?.type === "sections") setSections(message.sections);
    if (message?.type === "viewport" && props.screen) {
      setScreenView((previous) =>
        samePageBox(previous, message.frame) ? previous : message.frame,
      );
    }
    if (message) reportLayout(message, props.screen !== null);
    // A single bridge measurement emits box and blocks before React may commit either.
    if (message?.type !== "box" && message?.type !== "blocks") return;
    const last = latest.current;
    const next =
      message.type === "box"
        ? { box: message.box, color: message.color, blocks: last?.blocks ?? [] }
        : last && { ...last, blocks: message.blocks };
    if (!next) return;
    latest.current = next;
    setSketch(next);
    rememberSketch(props.sketchKey, next);
    if (message.type !== "box") return;
    setDrawn(true);
    if (!props.screen) props.onMeasure(pageFrameSize(message.box));
    // A page that loaded again has forgotten which elements to follow.
    const target = frameRef.current?.contentWindow;
    if (target) {
      freezePage(target, props.paused);
      if (props.anchors.length) requestPageAnchors(target, props.anchors);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds a sandboxed page's motion still, or lets it go; only the page can reach its own animations
  useEffect(() => {
    const frame = frameRef.current?.contentWindow;
    if (frame) freezePage(frame, props.paused);
  }, [props.paused]);
  // Attach at commit: a fast page reports its size before passive effects run.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- takes the size a sandboxed page reports; only the page can measure itself
  useLayoutEffect(() => {
    const listener = (event: MessageEvent) => onMessage(event);
    ownerWindow.addEventListener("message", listener);
    return () => ownerWindow.removeEventListener("message", listener);
  }, [ownerWindow]);
  if (asset._tag === "Failure" || page === "failed") return <MissingFile name={props.title} />;
  const { x, y, height } = pageView(box, props.screen);
  if (page === null) {
    return remembered === null ? null : (
      <div className="relative size-full overflow-hidden bg-white">
        <PageSketchView sketch={remembered} left={-x} top={-y} height={height} />
      </div>
    );
  }
  const view = props.screen ? screenView : box === null ? null : frameOn(box);
  const wholePage = !props.screen;
  const srcDoc = withCanvasBridge(page.source, page.base, wholePage);
  return (
    <SectionOverlay
      sections={sections}
      view={view}
      active={props.active}
      onComment={props.onCommentSection}
    >
      {/* Same sandbox as T3's HTML file viewer: scripts run, but with an opaque origin. */}
      <iframe
        ref={frameRef}
        onLoad={(event) => {
          const frame = event.currentTarget.contentWindow;
          if (frame) freezePage(frame, props.paused);
        }}
        srcDoc={srcDoc}
        title={props.title}
        sandbox="allow-scripts allow-forms allow-popups allow-downloads"
        className={cn("absolute border-0", props.active ? "" : "pointer-events-none")}
        style={{
          left: -x,
          top: -y,
          width: props.screen?.w ?? PAGE_VIEWPORT_WIDTH,
          height,
          // Hidden, not removed: the page keeps running and shows again, as it was, at once.
          visibility: props.standIn ? "hidden" : undefined,
        }}
      />
      {props.standIn || (!drawn && remembered !== null) ? (
        <PageSketchView sketch={{ color, blocks }} left={-x} top={-y} height={height} />
      ) : null}
    </SectionOverlay>
  );
}

/** A section shortcut applies to the visible part of the section, even after scrolling. */
function SectionOverlay(props: {
  readonly children: ReactNode;
  readonly sections: ReadonlyArray<PageSection>;
  readonly view: PageBox | null;
  readonly active: boolean;
  readonly onComment: (frame: Window, area: CanvasArea, pageRect: PageBox) => void;
}) {
  const [hovered, setHovered] = useState<number | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const { view, sections } = props;
  const show = !props.active && view !== null && sections.length >= 2;
  const hover = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!show || event.buttons) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.height <= 0) return;
    const y = view.y + ((event.clientY - rect.top) * view.h) / rect.height;
    setHovered(
      sections.findIndex((section) => y >= section.rect.y && y < section.rect.y + section.rect.h),
    );
  };
  return (
    <div
      ref={root}
      className="relative size-full overflow-hidden bg-white"
      onPointerMove={hover}
      onPointerLeave={() => setHovered(null)}
    >
      {props.children}
      {show
        ? sections.map((section, index) => {
            const rect = section.rect;
            const left = Math.max(rect.x, view.x);
            const top = Math.max(rect.y, view.y);
            const w = Math.min(rect.x + rect.w, view.x + view.w) - left;
            const h = Math.min(rect.y + rect.h, view.y + view.h) - top;
            if (w <= 0 || h <= 0) return null;
            return (
              <PageSectionEdge
                key={`${rect.y}:${section.label}`}
                number={index + 1}
                section={section}
                top={top - view.y}
                labelled={hovered === index}
                labelWidth={`calc(${view.w}px * var(--z) - 16px)`}
                onComment={() => {
                  const frame = root.current?.querySelector("iframe")?.contentWindow;
                  if (frame)
                    props.onComment(
                      frame,
                      {
                        x: (left - view.x) / view.w,
                        y: (top - view.y) / view.h,
                        w: w / view.w,
                        h: h / view.h,
                      },
                      { x: left, y: top, w, h },
                    );
                }}
              />
            );
          })
        : null}
    </div>
  );
}

/**
 * Where a section of a page starts, shown on hover: a thin line, and, for the section under the
 * pointer, its label, which starts a comment on the whole section.
 */
function PageSectionEdge(props: {
  readonly number: number;
  readonly section: PageSection;
  /** In the frame's px. */
  readonly top: number;
  readonly labelled: boolean;
  /** The most room the label has on screen, as a CSS length. */
  readonly labelWidth: string;
  readonly onComment: () => void;
}) {
  return (
    <div
      data-canvas-section={props.number}
      className="pointer-events-none absolute inset-x-0 opacity-0 group-hover/item:opacity-100 has-focus-visible:opacity-100"
      style={{ top: props.top }}
    >
      {props.number > 1 ? (
        <div
          className="absolute inset-x-0 top-0 border-t border-dashed border-muted-foreground/60"
          style={{ borderTopWidth: "calc(1px / var(--z))" }}
        />
      ) : null}
      {props.labelled ? (
        <div className="absolute top-0 right-0 origin-top-right p-2" style={{ transform: UNZOOM }}>
          <SectionCommentButton
            number={props.number}
            label={props.section.label}
            maxWidth={props.labelWidth}
            onComment={props.onComment}
          />
        </div>
      ) : null}
    </div>
  );
}

function CanvasMediaView(props: {
  readonly media: CanvasMedia;
  readonly title: string;
  readonly video: boolean;
  /** A drawing scales up cleanly, so a small one shows larger. */
  readonly drawing: boolean;
  readonly environmentId: EnvironmentId;
  readonly revision: string;
  /** A video holds still. */
  readonly paused: boolean;
  readonly onMeasure: (size: CanvasSize) => void;
}) {
  const resource = "resource" in props.media ? props.media.resource : null;
  const videoRef = useRef<HTMLVideoElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- plays or holds the video element, which has no prop for it
  useEffect(() => {
    const video = videoRef.current;
    if (video === null) return;
    if (props.paused) video.pause();
    else void video.play().catch(() => undefined);
  }, [props.paused]);
  const asset = useAssetUrlState(
    resource === null ? null : props.environmentId,
    resource,
    props.revision,
  );
  const url = "uri" in props.media ? props.media.uri : asset._tag === "Success" ? asset.url : null;
  if (url === null) {
    return asset._tag === "Failure" ? <MissingFile name={props.title} /> : null;
  }
  return props.video ? (
    <video
      ref={videoRef}
      src={url}
      muted
      loop
      autoPlay={!props.paused}
      preload="metadata"
      playsInline
      className="size-full object-cover"
      onLoadedMetadata={(event) =>
        props.onMeasure(
          fitMediaSize({ w: event.currentTarget.videoWidth, h: event.currentTarget.videoHeight }),
        )
      }
    />
  ) : (
    <img
      src={url}
      alt={props.title}
      decoding="async"
      draggable={false}
      className="size-full object-contain"
      onLoad={(event) =>
        props.onMeasure(
          fitMediaSize(
            { w: event.currentTarget.naturalWidth, h: event.currentTarget.naturalHeight },
            props.drawing,
          ),
        )
      }
    />
  );
}

function MissingFile(props: { readonly name: string }) {
  return (
    <div className="flex size-full items-center justify-center bg-muted/60 p-8 text-center text-3xl text-muted-foreground">
      <T>
        Can't open <Var>{props.name}</Var>
      </T>
    </div>
  );
}
