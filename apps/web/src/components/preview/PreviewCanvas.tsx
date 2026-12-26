import { readCanvasSnapshot } from "@t3tools/client-runtime/preview/canvas-page-bridge";
import { CANVAS_SNAPSHOT_SCRIPT } from "@t3tools/shared/previewCanvas";
import type { PreviewAnnotationPayload } from "@t3tools/contracts/ipc";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { useContext } from "react";

import { useThreadFilesMutationId } from "~/hooks/useWorkspaceRevision";
import { PreviewLabels } from "~/board/CanvasNoteCard";
import { BoardView, type CanvasNotebook } from "~/board/BoardView";
import type { CanvasRow, PreviewFrame } from "@t3tools/client-runtime/preview/canvas-rows";
import type { ServerBrowserHandle } from "~/browser/ServerBrowserSurface";
import { browserSurfaceElementId } from "~/browser/browserSurfaceStore";
import { randomUUID } from "~/lib/utils";
import { PreviewCanvasContext } from "./previewCanvasContext";

export type { PreviewFrame };

export async function captureFrame(
  source: string | ServerBrowserHandle | null,
  url: string,
  title: string | null,
  owner: Document,
): Promise<PreviewFrame> {
  const frame = {
    _tag: "preview" as const,
    id: randomUUID(),
    title: title || new URL(url).hostname,
    url,
  };
  let src: string;
  let width: number;
  let height: number;
  if (typeof source === "string") {
    const guest = owner.getElementById(browserSurfaceElementId(source))?.querySelector("webview");
    if (!guest) throw new Error("Preview guest unavailable");
    const snapshot = readCanvasSnapshot(
      await guest.executeJavaScript?.(CANVAS_SNAPSHOT_SCRIPT).catch(() => null),
      url,
    );
    if (snapshot) return { ...frame, ...snapshot, raster: false };
    const image = await guest.capturePage();
    if (image.isEmpty()) throw new Error("Preview guest has no frame");
    src = image.toDataURL();
    const pixels = owner.createElement("img");
    pixels.src = src;
    await pixels.decode();
    width = Number(guest.dataset.previewCssWidth) || pixels.width;
    height = Number(guest.dataset.previewCssHeight) || pixels.height;
  } else {
    const snapshot = readCanvasSnapshot(await source?.snapshot(), url);
    if (snapshot) return { ...frame, ...snapshot, raster: false };
    const pixels = source?.canvas();
    if (!pixels || !pixels.width || !pixels.height) throw new Error("Preview stream has no frame");
    src = pixels.toDataURL();
    width = source?.pageSize()?.width ?? pixels.width;
    height = source?.pageSize()?.height ?? pixels.height;
  }
  return {
    ...frame,
    width,
    height,
    raster: true,
    html: `<body style="margin:0"><img data-t3-canvas style="display:block;width:100%;height:100%" src="${src}"></body>`,
  };
}

export default function PreviewCanvas(props: {
  readonly threadRef: ScopedThreadRef;
  readonly current: PreviewFrame | null;
  readonly notebook: CanvasNotebook;
  readonly pinned: ReadonlyArray<PreviewFrame>;
  readonly onPin: () => void;
  readonly onOpenPreview: () => void;
  readonly onRemove: (ids: ReadonlySet<string>) => void;
  readonly onSend: (annotation: PreviewAnnotationPayload) => void;
}) {
  const { dock, filesHead, ...host } = useContext(PreviewCanvasContext);
  const workspaceRevision = useThreadFilesMutationId(
    host.draft ? null : props.threadRef,
    filesHead,
  );
  const gt = useGT();
  const frames = props.current ? [...props.pinned, props.current] : props.pinned;
  const row: CanvasRow = {
    id: "preview",
    request: null,
    note: null,
    visuals: frames.map((frame, index) => ({
      kind: "page",
      resource: frame,
      id: frame.id,
      title: [
        frames.length > 1 ? String.fromCharCode(65 + index) : null,
        frame.title,
        frame.raster ? gt`Screenshot` : null,
      ]
        .filter(Boolean)
        .join(" · "),
    })),
  };
  return (
    <div
      role="region"
      aria-label={gt`Preview canvas`}
      className="absolute inset-0 isolate bg-background"
    >
      <PreviewLabels value={props.notebook.labels}>
        <BoardView
          {...props.threadRef}
          {...host}
          workspaceRevision={workspaceRevision}
          previewRow={frames.length ? row : null}
          notebook={props.notebook}
          livePreviewId={props.current?.id ?? null}
          onOpenPreview={props.onOpenPreview}
          onPin={props.current && props.pinned.length < 8 ? props.onPin : undefined}
          onRemovePreview={props.onRemove}
          onSendComment={props.onSend}
        />
      </PreviewLabels>
      <div className="pointer-events-none absolute inset-0 z-20" ref={dock} />
    </div>
  );
}
