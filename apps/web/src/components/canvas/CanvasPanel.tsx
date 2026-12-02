import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { type CanvasIndexError, createCanvasBoardAtom } from "@t3tools/client-runtime/state/canvas";
import type { ScopedThreadRef } from "@t3tools/contracts";
import {
  CANVAS_FOLDER,
  CANVAS_INDEX_FILE,
  type CanvasFrame,
  MAX_CANVAS_FRAMES,
} from "@t3tools/shared/canvas";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import { resolveWorkspaceFilePath } from "@t3tools/shared/path";
import { T, useGT, useLocale, useMessages } from "gt-react";
import {
  ArrowUpRight,
  LayoutGrid,
  Maximize,
  MessageSquarePlus,
  Minus,
  Plus,
  TriangleAlert,
} from "lucide-react";
import { type ReactNode, useEffectEvent, useLayoutEffect, useRef, useState } from "react";

import { useComposerHandleContext } from "~/composerHandleContext";
import { connectionAtomRuntime } from "~/connection/runtime";
import type { RightPanelSurface } from "~/rightPanelStore";
import { cn } from "~/lib/utils";
import { useFilesystemReadAccess } from "~/state/filesystem";
import { Button } from "../ui/button";
import { RefreshIcon } from "../ui/refresh-icon";
import { Spinner } from "../ui/spinner";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { addFileMentionToChat } from "../files/addFileMentionToChat";
import {
  FILE_SURFACE_SUBHEADER_CLASS,
  FileSurfaceAction,
  FileSurfaceNotice,
} from "../files/fileSurfaceChrome";
import { withRefreshRevision } from "../files/filePreviewMode";
import { WorkspaceBrowserPreview } from "../files/WorkspaceBrowserPreview";
import {
  attachCanvasCamera,
  type CanvasCamera,
  CANVAS_ZOOM_PROPERTY,
  FRAME_HEADER_HEIGHT,
} from "./canvasCamera";

type CanvasSurface = Extract<RightPanelSurface, { kind: "canvas" }>;

const canvasBoardAtom = createCanvasBoardAtom(connectionAtomRuntime);
const savedCameras = new WeakMap<CanvasSurface, { cwd: string; camera: CanvasCamera }>();
const EMPTY_LIVE_FRAMES: ReadonlySet<string> = new Set();

interface CanvasPanelProps {
  readonly surface: CanvasSurface;
  readonly threadRef: ScopedThreadRef;
  readonly draft: boolean;
  readonly cwd: string | undefined;
  readonly workspaceMutationId: string | null;
  readonly onOpenFile: (relativePath: string) => void;
}

export default function CanvasPanel(props: CanvasPanelProps) {
  const gt = useGT();
  const messages = useMessages();
  const { threadRef, cwd } = props;
  const [refreshRevision, setRefreshRevision] = useState(0);
  const workspaceMutationId = withRefreshRevision(props.workspaceMutationId, refreshRevision);
  const access = useFilesystemReadAccess(cwd ? threadRef.environmentId : null, messages);
  const atom = canvasBoardAtom({
    environmentId: threadRef.environmentId,
    cwd: access.canReadFiles ? cwd : null,
    workspaceMutationId,
  });
  const state = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  const reload = () => setRefreshRevision((revision) => revision + 1);

  if (!cwd) {
    return <CanvasMessage title={gt("This thread has no working folder.")} />;
  }
  if (access.isPending || state.kind === "loading") {
    return (
      <div
        className="flex min-h-0 flex-1 items-center justify-center gap-2 text-sm text-muted-foreground"
        role="status"
      >
        <Spinner />
        <T>Loading canvas…</T>
      </div>
    );
  }
  if (!access.canReadFiles || state.kind === "failure") {
    return (
      <CanvasMessage
        title={gt("Unable to load the canvas.")}
        role="alert"
        description={access.error}
      >
        {access.canReadFiles ? (
          <Button type="button" variant="outline" size="sm" onClick={() => refresh()}>
            <T>Try again</T>
          </Button>
        ) : null}
      </CanvasMessage>
    );
  }
  if (state.kind === "no-working-folder") {
    return <CanvasMessage title={gt("This thread has no working folder.")} />;
  }

  const notices = (
    <>
      {state.indexError && <CanvasIndexWarning error={state.indexError} />}
      {state.hiddenFrameCount > 0 && (
        <FileSurfaceNotice>
          {gt(
            "Showing the first {limit} frames. {count, plural, one {{count} frame is hidden.} other {{count} frames are hidden.}}",
            { limit: MAX_CANVAS_FRAMES, count: state.hiddenFrameCount },
          )}
        </FileSurfaceNotice>
      )}
    </>
  );

  return state.kind === "ready" ? (
    <CanvasBoardView
      key={cwd}
      {...props}
      cwd={cwd}
      workspaceMutationId={workspaceMutationId}
      frames={state.frames}
      notices={notices}
      onRefresh={reload}
    />
  ) : (
    <>
      {notices}
      <CanvasMessage
        title={gt("No canvas yet")}
        description={
          <T>
            Ask the agent to design something. A canvas is a board of HTML files in the{" "}
            <code>design.canvas</code> folder in this thread's working folder.
          </T>
        }
      >
        <Button type="button" variant="outline" size="sm" onClick={reload}>
          <RefreshIcon />
          {gt("Refresh")}
        </Button>
      </CanvasMessage>
    </>
  );
}

function CanvasMessage(props: {
  readonly title: string;
  readonly description?: ReactNode;
  readonly role?: "alert";
  readonly children?: ReactNode;
}) {
  return (
    <div
      className="scrollbar-gutter-both flex min-h-0 flex-1 flex-col items-center justify-center gap-2 overflow-y-auto px-6 py-4 text-center"
      role={props.role}
    >
      <LayoutGrid className="size-5 text-muted-foreground" aria-hidden />
      <h3 className="text-sm font-medium">{props.title}</h3>
      {props.description && (
        <p className="max-w-64 text-xs leading-relaxed text-muted-foreground">
          {props.description}
        </p>
      )}
      {props.children}
    </div>
  );
}

function CanvasIndexWarning({ error }: { readonly error: CanvasIndexError }) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(true);
  const message =
    error === "invalid"
      ? gt("{file} is invalid. Frames use the default layout.", { file: CANVAS_INDEX_FILE })
      : error === "truncated"
        ? gt("{file} is too large. Frames use the default layout.", { file: CANVAS_INDEX_FILE })
        : gt("{file} could not be read. Frames use the default layout.", {
            file: CANVAS_INDEX_FILE,
          });
  return (
    <div className="flex shrink-0 items-start gap-1 px-2 text-warning-foreground">
      <SharedTooltipTrigger
        label={message}
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={expanded ? gt("Collapse canvas warning") : gt("Expand canvas warning")}
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            <TriangleAlert className="size-3.5 text-warning-foreground" />
          </Button>
        }
      />
      {expanded && (
        <p role="status" className="py-1.5 text-xs">
          {message}
        </p>
      )}
    </div>
  );
}

function CanvasBoardView(
  props: Omit<CanvasPanelProps, "cwd"> & {
    readonly cwd: string;
    readonly frames: ReadonlyArray<CanvasFrame>;
    readonly notices: ReactNode;
    readonly onRefresh: () => void;
  },
) {
  const gt = useGT();
  const locale = useLocale();
  const viewport = useRef<HTMLDivElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const zoomLabel = useRef<HTMLSpanElement>(null);
  const controls = useRef<ReturnType<typeof attachCanvasCamera> | null>(null);
  const [liveFiles, setLiveFiles] = useState(EMPTY_LIVE_FRAMES);
  const { cwd, frames, surface } = props;
  const setInitialFrames = useEffectEvent((camera: ReturnType<typeof attachCanvasCamera>) => {
    camera.setFrames(frames);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- binds the camera to the viewport DOM and retains its position while the canvas tab is inactive
  useLayoutEffect(() => {
    if (!viewport.current || !layer.current || !zoomLabel.current) return;
    const saved = savedCameras.get(surface);
    const camera = attachCanvasCamera({
      viewport: viewport.current,
      layer: layer.current,
      zoomLabel: zoomLabel.current,
      locale,
      initialCamera: saved?.cwd === cwd ? saved.camera : undefined,
      onVisibleFrames: setLiveFiles,
    });
    setInitialFrames(camera);
    controls.current = camera;
    return () => {
      const position = camera.dispose();
      if (position) savedCameras.set(surface, { cwd, camera: position });
      controls.current = null;
    };
  }, [cwd, locale, surface]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- gives the imperative camera the latest frame geometry
  useLayoutEffect(() => {
    controls.current?.setFrames(frames);
  }, [frames]);

  return (
    <>
      <div className={cn(FILE_SURFACE_SUBHEADER_CLASS, "gap-1 px-2")} data-surface-subheader>
        <FileSurfaceAction label={gt("Refresh")} onPress={props.onRefresh}>
          <RefreshIcon />
        </FileSurfaceAction>
        <div className="flex-1" />
        <FileSurfaceAction
          label={gt("Zoom out")}
          onPress={() => controls.current?.zoomBy(1 / 1.25)}
        >
          <Minus className="size-3.5" />
        </FileSurfaceAction>
        <SharedTooltipTrigger
          label={gt("Reset zoom to 100%")}
          render={
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={gt("Reset zoom to 100%")}
              onClick={() => controls.current?.resetZoom()}
            >
              <span ref={zoomLabel} className="min-w-10 text-center tabular-nums" />
            </Button>
          }
        />
        <FileSurfaceAction label={gt("Zoom in")} onPress={() => controls.current?.zoomBy(1.25)}>
          <Plus className="size-3.5" />
        </FileSurfaceAction>
        <FileSurfaceAction label={gt("Fit all frames")} onPress={() => controls.current?.fit()}>
          <Maximize className="size-3.5" />
        </FileSurfaceAction>
      </div>
      {props.notices}
      <div
        ref={viewport}
        className="relative min-h-0 flex-1 touch-none cursor-grab overflow-clip bg-muted/25 select-none [background-image:radial-gradient(var(--border)_1px,transparent_1px)] [background-size:16px_16px] data-panning:cursor-grabbing"
      >
        <div ref={layer} className="group/board absolute inset-0 origin-top-left">
          {frames.map((frame) => (
            <CanvasFrameView
              key={frame.file}
              frame={frame}
              live={liveFiles.has(frame.file)}
              cwd={cwd}
              threadRef={props.threadRef}
              draft={props.draft}
              workspaceMutationId={props.workspaceMutationId}
              onOpenFile={props.onOpenFile}
            />
          ))}
        </div>
      </div>
    </>
  );
}

function CanvasFrameView(props: {
  readonly frame: CanvasFrame;
  readonly live: boolean;
  readonly cwd: string;
  readonly threadRef: ScopedThreadRef;
  readonly draft: boolean;
  readonly workspaceMutationId: string | null;
  readonly onOpenFile: (relativePath: string) => void;
}) {
  const gt = useGT();
  const composerRef = useComposerHandleContext();
  const { frame } = props;
  const path = `${CANVAS_FOLDER}/${frame.file}`;
  const size = `${frame.width} × ${frame.height}`;
  return (
    <div
      className="absolute"
      style={{ left: frame.x, top: frame.y, width: frame.width, height: frame.height }}
    >
      <div
        className="group/header @container absolute bottom-full left-0 flex origin-bottom-left items-center gap-1.5 ps-1 text-sm group-data-compact/board:items-end group-data-compact/board:leading-4"
        style={{
          height: FRAME_HEADER_HEIGHT,
          width: `calc(${frame.width}px * var(${CANVAS_ZOOM_PROPERTY}, 1))`,
          transform: `scale(calc(1 / var(${CANVAS_ZOOM_PROPERTY}, 1)))`,
        }}
      >
        <span className="min-w-0 truncate font-medium">{frame.name}</span>
        <span className="min-w-0 flex-1 basis-0 truncate text-xs text-muted-foreground">
          {size}
        </span>
        <div className="ms-auto flex shrink-0 items-center group-data-compact/board:opacity-0 group-data-compact/board:group-hover/header:opacity-100 group-data-compact/board:focus-within:opacity-100 @max-[8rem]:hidden">
          <FileSurfaceAction
            label={gt("Open {name} in a file tab", { name: frame.name })}
            onPress={() => props.onOpenFile(path)}
          >
            <ArrowUpRight className="size-3.5" />
          </FileSurfaceAction>
          <FileSurfaceAction
            label={gt("Add to chat")}
            onPress={() =>
              addFileMentionToChat(composerRef?.current, serializeComposerFileLink(path))
            }
          >
            <MessageSquarePlus className="size-3.5" />
          </FileSurfaceAction>
        </div>
      </div>
      <div className="flex size-full overflow-hidden rounded-sm bg-background ring-1 ring-border">
        {props.live ? (
          <WorkspaceBrowserPreview
            staticPreview
            environmentId={props.threadRef.environmentId}
            threadRef={props.threadRef}
            draft={props.draft}
            absolutePath={resolveWorkspaceFilePath(path, props.cwd)}
            workspaceRoot={props.cwd}
            title={frame.name}
            workspaceMutationId={props.workspaceMutationId}
          />
        ) : (
          <div className="m-auto min-w-0 overflow-hidden px-2 text-center text-muted-foreground">
            <p className="truncate text-sm">{frame.name}</p>
            <p className="whitespace-nowrap text-xs">{size}</p>
          </div>
        )}
      </div>
    </div>
  );
}
