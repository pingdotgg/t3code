import {
  beginStroke,
  moveStroke,
  endStroke,
  changeDrawing,
  drawingHistory,
  drawingShortcut,
  DRAWING_ICONS,
  DRAWING_TOOLS,
  LABEL_FONT_FAMILY,
  LABEL_FONT_WEIGHT,
  LABEL_SCREEN_SIZE,
  PRIMARY_COLOR,
  STROKE_COLORS,
  labelColors,
  labelFont,
  labelOutlineWidth,
  positionLabel,
  type ActiveStroke,
  type DrawingTool,
  type LabelDraft,
  type TextLabel,
} from "@t3tools/shared/annotationDrawing";
import type { PreviewAnnotationRect } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { use, useEffect, useEffectEvent, useRef, useState, type PointerEvent } from "react";

import { isContextMenuOpen } from "../../contextMenuFallback";
import { createCanvas, readImageColorSpace } from "../../lib/imageCanvas";
import { encodeCanvas } from "../../lib/imageCompression";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { ZoomableImageNaturalSize } from "./ZoomableImage";

function DrawingIcon({ name }: { readonly name: keyof typeof DRAWING_ICONS }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={DRAWING_ICONS[name]} />
    </svg>
  );
}

/** The stored result of an edit: the new bytes and a URL that shows them. */
export interface EditedImage {
  readonly src: string;
  readonly file: File;
}

export interface ImageAnnotationTarget {
  readonly file: File;
  readonly name: string;
  readonly mimeType: string;
  readonly copy?: boolean;
  readonly save: (file: File) => Promise<EditedImage | "attached" | null>;
}

export interface ImageAnnotationStatus {
  readonly dirty: boolean;
  readonly saving: boolean;
}

type DrawnStroke = {
  readonly id: number;
  readonly color: string;
  readonly width: number;
  readonly path: string;
} & (
  | { readonly kind: "draw"; readonly bounds: PreviewAnnotationRect }
  | { readonly kind: "arrow" | "rectangle" }
);

type Mark = DrawnStroke | TextLabel;

function resolveColor(color: string): string {
  if (color !== PRIMARY_COLOR) return color;
  return (
    getComputedStyle(document.documentElement).getPropertyValue("--primary").trim() || "#2563eb"
  );
}

function annotatedFileName(name: string, mimeType: string): string {
  if (mimeType !== "image/png") return name;
  const dot = name.lastIndexOf(".");
  return `${dot > 0 ? name.slice(0, dot) : name}.png`;
}

function ImageTextLabel({ label }: { readonly label: TextLabel }) {
  return (
    <text
      x={label.x}
      y={label.y}
      fill={label.color}
      stroke={label.outline}
      strokeWidth={labelOutlineWidth(label.size)}
      fontFamily={LABEL_FONT_FAMILY}
      fontWeight={LABEL_FONT_WEIGHT}
      fontSize={label.size}
      direction="ltr"
      className="whitespace-pre [paint-order:stroke]"
    >
      {label.text}
    </text>
  );
}

/** Paints the marks over the original pixels; `null` when the browser cannot draw or encode it. */
async function flattenAnnotatedImage(
  target: ImageAnnotationTarget,
  marks: ReadonlyArray<Mark>,
  viewSize: { width: number; height: number },
): Promise<File | null> {
  const bitmap = await createImageBitmap(target.file, { imageOrientation: "from-image" }).catch(
    () => null,
  );
  if (!bitmap) return null;
  try {
    const colorSpace = await readImageColorSpace(target.file);
    const surface = createCanvas(bitmap.width, bitmap.height, colorSpace);
    if (!surface) return null;
    const { context } = surface;
    context.drawImage(bitmap, 0, 0);
    context.scale(bitmap.width / viewSize.width, bitmap.height / viewSize.height);
    context.lineCap = "round";
    context.lineJoin = "round";
    for (const mark of marks) {
      if (mark.kind === "text") {
        context.font = labelFont(mark.size);
        context.direction = "ltr";
        context.textAlign = "left";
        context.lineWidth = labelOutlineWidth(mark.size);
        context.strokeStyle = mark.outline;
        context.fillStyle = mark.color;
        context.strokeText(mark.text, mark.x, mark.y);
        context.fillText(mark.text, mark.x, mark.y);
      } else {
        context.strokeStyle = mark.color;
        context.lineWidth = mark.width;
        context.stroke(new Path2D(mark.path));
      }
    }
    const mimeType =
      target.mimeType === "image/jpeg" || target.mimeType === "image/webp"
        ? target.mimeType
        : "image/png";
    const blob = await encodeCanvas(surface.canvas, colorSpace, 0.92, mimeType);
    if (!blob) return null;
    return new File([blob], annotatedFileName(target.name, mimeType), {
      type: mimeType,
      lastModified: Date.now(),
    });
  } finally {
    bitmap.close();
  }
}

/**
 * Draws over an image in place: the surface covers the image exactly and the toolbar floats
 * above it, so nothing around the image moves while editing.
 */
export function ImageAnnotationOverlay({
  target,
  onStatusChange,
  onSaved,
  onExit,
}: {
  readonly target: ImageAnnotationTarget;
  readonly onStatusChange: (status: ImageAnnotationStatus) => void;
  readonly onSaved: (edited: EditedImage | "attached") => void;
  /** Leaves edit mode without changing the image. */
  readonly onExit: () => void;
}) {
  const gt = useGT();
  const naturalSize = use(ZoomableImageNaturalSize);
  const [tool, setTool] = useState<DrawingTool>("draw");
  const [color, setColor] = useState(PRIMARY_COLOR);
  const [history, setHistory] = useState(drawingHistory<Mark>);
  const marks = history.present;
  const [labelDraft, setLabelDraft] = useState<LabelDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const liveLayerRef = useRef<SVGGElement>(null);
  const activeStrokeRef = useRef<ActiveStroke | null>(null);
  const nextMarkIdRef = useRef(0);
  const labelInputRef = useRef<HTMLInputElement | null>(null);
  const doneButtonRef = useRef<HTMLButtonElement>(null);

  const attachLabelInput = (input: HTMLInputElement | null) => {
    labelInputRef.current = input;
    input?.focus({ preventScroll: true });
  };

  const commit = (action: readonly Mark[] | "undo" | "redo") => {
    if (saving || activeStrokeRef.current) return;
    const next = changeDrawing(history, action);
    setHistory(next);
    onStatusChange({ dirty: next.present.length > 0, saving });
  };

  const finishLabel = () => {
    if (!labelDraft) return marks;
    setLabelDraft(null);
    if (!labelDraft.mark) return marks;
    nextMarkIdRef.current += 1;
    const next = [...marks, labelDraft.mark];
    commit(next);
    return next;
  };

  const cancelLabel = () => {
    setLabelDraft(null);
    onStatusChange({ dirty: marks.length > 0, saving });
  };

  const selectTool = (next: DrawingTool) => {
    finishLabel();
    setTool(next);
  };

  const stepHistory = (action: "undo" | "redo") => {
    if (labelDraft) {
      if (action === "undo") cancelLabel();
      return;
    }
    commit(action);
  };

  const done = async () => {
    if (saving || activeStrokeRef.current) return;
    const next = finishLabel();
    if (next.length === 0) {
      onExit();
      return;
    }
    setSaving(true);
    setFailed(false);
    onStatusChange({ dirty: true, saving: true });
    const file = await flattenAnnotatedImage(target, next, naturalSize).catch(() => null);
    const edited = file ? await target.save(file).catch(() => null) : null;
    if (edited) {
      onSaved(edited);
      return;
    }
    setSaving(false);
    setFailed(true);
    onStatusChange({ dirty: true, saving: false });
  };

  const handleKey = useEffectEvent((event: globalThis.KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape" && labelDraft && !isContextMenuOpen()) {
      event.preventDefault();
      event.stopPropagation();
      cancelLabel();
      doneButtonRef.current?.focus({ preventScroll: true });
      return;
    }
    if (event.target instanceof HTMLInputElement) return;
    const shortcut = drawingShortcut(event);
    if (shortcut) {
      event.preventDefault();
      if (shortcut === "undo" || shortcut === "redo") stepHistory(shortcut);
      else selectTool(shortcut);
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    // Enter on a focused button presses that button instead.
    if (event.key === "Enter" && !(event.target instanceof HTMLButtonElement)) {
      event.preventDefault();
      void done();
      return;
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for drawing keys anywhere in the preview and moves focus to Done so Enter saves
  useEffect(() => {
    doneButtonRef.current?.focus({ preventScroll: true });
    const onKeyDown = (event: globalThis.KeyboardEvent) => handleKey(event);
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") handleKey(event);
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("keydown", onEscape, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("keydown", onEscape, true);
    };
  }, []);

  const toViewPoint = (event: PointerEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const scale = naturalSize.width / rect.width;
    return {
      x: Math.round((event.clientX - rect.left) * scale * 10) / 10,
      y: Math.round((event.clientY - rect.top) * scale * 10) / 10,
      scale,
    };
  };

  const onPointerDown = (event: PointerEvent<SVGSVGElement>) => {
    if (event.button !== 0 || saving || activeStrokeRef.current) return;
    doneButtonRef.current?.focus({ preventScroll: true });
    event.preventDefault();
    const { x, y, scale } = toViewPoint(event);
    if (tool === "erase") {
      // Arrows and rectangles erase only when their outline is hit, not anywhere in their box.
      const outlineId =
        event.target instanceof SVGPathElement ? event.target.dataset.outline : undefined;
      const index = marks.findLastIndex((mark) => {
        if (mark.kind !== "draw" && mark.kind !== "text") return outlineId === String(mark.id);
        if (outlineId !== undefined) return false;
        const { bounds } = mark;
        return (
          x >= bounds.x &&
          x <= bounds.x + bounds.width &&
          y >= bounds.y &&
          y <= bounds.y + bounds.height
        );
      });
      if (index >= 0) commit(marks.filter((_, candidate) => candidate !== index));
      return;
    }
    if (tool === "text") {
      finishLabel();
      setLabelDraft({
        anchor: { x, y },
        ...labelColors(color, resolveColor(PRIMARY_COLOR)),
        size: LABEL_SCREEN_SIZE * scale,
        input: "",
        mark: null,
      });
      labelInputRef.current?.focus({ preventScroll: true });
      return;
    }
    const layer = liveLayerRef.current;
    if (!layer) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    activeStrokeRef.current = beginStroke(
      layer,
      tool,
      event.pointerId,
      { x, y },
      resolveColor(color),
      scale,
    );
    onStatusChange({ dirty: true, saving });
  };

  const onPointerMove = (event: PointerEvent<SVGSVGElement>) => {
    const active = activeStrokeRef.current;
    if (active?.pointerId === event.pointerId) moveStroke(active, toViewPoint(event), naturalSize);
  };

  const finishStroke = (event: PointerEvent<SVGSVGElement>) => {
    const active = activeStrokeRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    activeStrokeRef.current = null;
    const stroke = endStroke(active, toViewPoint(event), naturalSize);
    if (!stroke || event.type !== "pointerup") {
      onStatusChange({ dirty: marks.length > 0, saving });
      return;
    }
    nextMarkIdRef.current += 1;
    const { kind, bounds, color, width, path } = stroke;
    commit([
      ...marks,
      {
        ...(kind === "draw" ? { kind, bounds } : { kind }),
        id: nextMarkIdRef.current,
        color,
        width,
        path,
      },
    ]);
  };

  const tools = {
    draw: [gt({ context: "drawing tool, freehand pen" })`Draw`, gt`Draw freehand (D)`],
    arrow: [gt`Arrow`, gt`Draw an arrow (A)`],
    rectangle: [gt({ context: "drawing tool, outlined box" })`Rectangle`, gt`Draw a rectangle (R)`],
    text: [gt`Text`, gt`Add a text label (T)`],
    erase: [gt({ context: "drawing tool, removes a stroke" })`Erase`, gt`Erase a stroke (E)`],
  } as const;
  const colorLabels: Record<string, string> = {
    [PRIMARY_COLOR]: gt`Theme color`,
    "#ef4444": gt({ context: "stroke color" })`Red`,
    "#f59e0b": gt({ context: "stroke color" })`Orange`,
    "#22c55e": gt({ context: "stroke color" })`Green`,
    "#ffffff": gt({ context: "stroke color" })`White`,
    "#000000": gt({ context: "stroke color" })`Black`,
  };

  return (
    <>
      <svg
        viewBox={`0 0 ${naturalSize.width} ${naturalSize.height}`}
        preserveAspectRatio="none"
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-label={gt`Draw on ${{ name: target.name }}`}
        role="img"
        className={cn(
          "absolute inset-0 size-full touch-none rounded-lg",
          tool === "text"
            ? "cursor-text"
            : tool === "erase"
              ? "cursor-pointer"
              : "cursor-crosshair",
        )}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={finishStroke}
        onPointerCancel={finishStroke}
        onLostPointerCapture={(event) => {
          if (event.target === event.currentTarget) finishStroke(event);
        }}
      >
        {marks.map((mark) =>
          mark.kind === "text" ? (
            <ImageTextLabel key={mark.id} label={mark} />
          ) : (
            <path
              key={mark.id}
              data-outline={mark.kind === "draw" ? undefined : mark.id}
              d={mark.path}
              stroke={mark.color}
              strokeWidth={mark.width}
            />
          ),
        )}
        {labelDraft?.mark && <ImageTextLabel label={labelDraft.mark} />}
        <g ref={liveLayerRef} />
      </svg>
      {labelDraft ? (
        <div
          className="absolute z-10 w-48 rounded-md bg-popover"
          style={{
            left: `clamp(0px, ${(labelDraft.anchor.x / naturalSize.width) * 100}%, calc(100% - 12rem))`,
            top:
              labelDraft.anchor.y > naturalSize.height / 2
                ? `max(0px, calc(${(labelDraft.anchor.y / naturalSize.height) * 100}% - 2.25rem))`
                : `calc(${(labelDraft.anchor.y / naturalSize.height) * 100}% + 1.75rem)`,
          }}
        >
          <Input
            ref={attachLabelInput}
            size="compact"
            aria-label={gt`Text label`}
            placeholder={gt`Text label`}
            value={labelDraft.input}
            onChange={(event) => {
              const input = event.target.value;
              const mark = positionLabel(labelDraft, input, naturalSize, nextMarkIdRef.current + 1);
              setLabelDraft({ ...labelDraft, input, mark });
              if (Boolean(mark) !== Boolean(labelDraft.mark))
                onStatusChange({ dirty: mark !== null || marks.length > 0, saving });
            }}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.nativeEvent.isComposing || event.keyCode === 229 || event.key !== "Enter")
                return;
              event.preventDefault();
              finishLabel();
              doneButtonRef.current?.focus({ preventScroll: true });
            }}
          />
        </div>
      ) : null}
      {/* Floats above the image and takes no layout space, so entering edit mode moves nothing. */}
      <div className="absolute bottom-full left-1/2 z-10 mb-2 flex w-max max-w-[calc(100vw-7rem)] -translate-x-1/2 flex-col items-center gap-1 rounded-lg border border-border bg-popover/95 p-1 text-popover-foreground shadow-lg backdrop-blur-xl">
        <div className="flex flex-wrap items-center justify-center gap-1">
          <ToggleGroup
            variant="default"
            size="sm"
            aria-label={gt`Drawing tool`}
            value={[tool]}
            onValueChange={(values) => {
              const next = values[0];
              if (next) selectTool(next as DrawingTool);
            }}
          >
            {DRAWING_TOOLS.map((name) => (
              <ToggleGroupItem
                key={name}
                value={name}
                aria-label={tools[name][1]}
                title={tools[name][1]}
              >
                <DrawingIcon name={name} />
                <span className="max-lg:sr-only">{tools[name][0]}</span>
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <div role="radiogroup" aria-label={gt`Stroke color`} className="flex items-center px-1">
            {STROKE_COLORS.map((swatch) => (
              <button
                key={swatch}
                type="button"
                role="radio"
                aria-checked={color === swatch}
                aria-label={colorLabels[swatch]}
                onClick={() => {
                  setColor(swatch);
                  if (tool === "erase") setTool("draw");
                  labelInputRef.current?.focus({ preventScroll: true });
                  setLabelDraft((current) => {
                    if (!current) return null;
                    const colors = labelColors(swatch, resolveColor(PRIMARY_COLOR));
                    return {
                      ...current,
                      ...colors,
                      mark: current.mark ? { ...current.mark, ...colors } : null,
                    };
                  });
                }}
                className={cn(
                  "flex size-7 items-center justify-center rounded-md outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                  color === swatch &&
                    "bg-accent forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2",
                )}
              >
                <span
                  className="size-4 rounded-full ring-1 ring-foreground/20 ring-inset forced-color-adjust-none"
                  style={{ background: swatch }}
                />
              </button>
            ))}
          </div>
          <div className="flex items-center gap-0.5">
            {(["undo", "redo"] as const).map((action) => {
              const label = action === "undo" ? gt`Undo` : gt`Redo`;
              return (
                <Button
                  key={action}
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => stepHistory(action)}
                  disabled={
                    saving ||
                    (action === "undo"
                      ? !labelDraft && history.past.length === 0
                      : !!labelDraft || history.future.length === 0)
                  }
                  aria-label={label}
                  title={label}
                >
                  <DrawingIcon name={action} />
                </Button>
              );
            })}
          </div>
          <Button
            ref={doneButtonRef}
            size="sm"
            onClick={() => void done()}
            disabled={saving || (target.copy && !marks.length && !labelDraft?.mark)}
          >
            {target.copy ? gt`Add to chat` : gt`Done`}
          </Button>
        </div>
        {failed ? (
          <p role="alert" className="px-2 pb-1 text-xs text-destructive">
            {gt`The drawing could not be saved. Try again or cancel.`}
          </p>
        ) : null}
      </div>
    </>
  );
}
