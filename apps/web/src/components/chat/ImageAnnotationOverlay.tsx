import {
  addStrokePoint,
  openStrokePath,
  startStroke,
  strokeBounds,
  type StrokeGeometry,
} from "~/lib/annotationStroke";
import type { PreviewAnnotationPoint, PreviewAnnotationRect } from "@t3tools/contracts/ipc";
import { resolveEventKeys } from "@t3tools/shared/keybindingMatching";
import { useGT } from "gt-react";
import { EraserIcon, MoveUpRightIcon, PencilIcon, TypeIcon, Undo2Icon } from "lucide-react";
import { use, useEffect, useEffectEvent, useRef, useState, type PointerEvent } from "react";

import { isContextMenuOpen } from "../../contextMenuFallback";
import { createCanvas, readImageColorSpace } from "../../lib/imageCanvas";
import { encodeCanvas } from "../../lib/imageCompression";
import { isElementOfAnyWindow, useOwnerWindow } from "../../lib/ownerWindow";
import { surfaceShortcutKey } from "~/lib/surfaceShortcutKey";
import { cn, isMacPlatform } from "~/lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { useCloseOnBack } from "../ui/open-popups";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { ZoomableImageNaturalSize } from "./ZoomableImage";
import { isPressMove } from "~/lib/pressPointer";
import { textDirection } from "~/textDirection";

const TOOL_SHORTCUTS = { d: "draw", e: "erase", a: "arrow", t: "text" } as const;
type AnnotationTool = (typeof TOOL_SHORTCUTS)[keyof typeof TOOL_SHORTCUTS];

/** The stored result of an edit: the new bytes and a URL that shows them. */
export interface EditedImage {
  readonly src: string;
  readonly file: File;
}

export interface ImageAnnotationTarget {
  readonly file: File;
  readonly name: string;
  readonly mimeType: string;
  /** Stores the flattened file; `null` when it could not be stored. */
  readonly save: (file: File) => Promise<EditedImage | null>;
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
  | { readonly kind: "arrow" }
);

interface TextLabel extends PreviewAnnotationPoint {
  readonly kind: "text";
  readonly id: number;
  readonly color: string;
  readonly outline: string;
  readonly size: number;
  readonly text: string;
  readonly bounds: PreviewAnnotationRect;
}

type Mark = DrawnStroke | TextLabel;

interface LabelDraft {
  readonly anchor: PreviewAnnotationPoint;
  readonly size: number;
  readonly color: string;
  readonly outline: string;
  readonly input: string;
  readonly mark: TextLabel | null;
}

interface ActiveStroke {
  readonly kind: "draw" | "arrow";
  readonly pointerId: number;
  readonly pointerType: string;
  readonly color: string;
  readonly width: number;
  readonly geometry: StrokeGeometry;
  readonly closedPaths: string[];
  readonly group: SVGGElement;
  path: SVGPathElement;
}

const SVG_NS = "http://www.w3.org/2000/svg";
// The browser panel's Draw tool paints 4 CSS pixels wide in its theme's primary color.
const STROKE_SCREEN_WIDTH = 4;
const LABEL_SCREEN_SIZE = 20;
const LABEL_FONT_FAMILY = "system-ui, sans-serif";
const LABEL_FONT_WEIGHT = 600;
const PRIMARY_COLOR = "var(--primary)";
const STROKE_COLORS = [PRIMARY_COLOR, "#ef4444", "#f59e0b", "#22c55e", "#ffffff", "#000000"];

function resolveColor(color: string): string {
  if (color !== PRIMARY_COLOR) return color;
  return (
    getComputedStyle(document.documentElement).getPropertyValue("--primary").trim() || "#2563eb"
  );
}

function labelColors(swatch: string) {
  return {
    color: resolveColor(swatch),
    outline:
      swatch === "#000000" || swatch === PRIMARY_COLOR
        ? "rgba(255,255,255,0.85)"
        : "rgba(0,0,0,0.6)",
  };
}

function annotatedFileName(name: string, mimeType: string): string {
  if (mimeType !== "image/png") return name;
  const dot = name.lastIndexOf(".");
  return `${dot > 0 ? name.slice(0, dot) : name}.png`;
}

function arrowPath(
  from: PreviewAnnotationPoint,
  to: PreviewAnnotationPoint,
  width: number,
  image: { width: number; height: number },
) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const fraction = Math.min(
    1,
    dx === 0 ? 1 : ((dx > 0 ? image.width : 0) - from.x) / dx,
    dy === 0 ? 1 : ((dy > 0 ? image.height : 0) - from.y) / dy,
  );
  const length = Math.hypot(dx, dy) * fraction;
  if (length < width) return null;
  const tip = { x: from.x + dx * fraction, y: from.y + dy * fraction };
  const angle = Math.atan2(dy, dx);
  const head = Math.min(width * 4.5, length * 0.65);
  const headPoint = (angle: number) => ({
    x: tip.x - head * Math.cos(angle),
    y: tip.y - head * Math.sin(angle),
  });
  const left = headPoint(angle - Math.PI / 7);
  const right = headPoint(angle + Math.PI / 7);
  return `M ${from.x} ${from.y} L ${tip.x} ${tip.y} M ${left.x} ${left.y} L ${tip.x} ${tip.y} L ${right.x} ${right.y}`;
}

function labelFont(size: number) {
  return `${LABEL_FONT_WEIGHT} ${size}px ${LABEL_FONT_FAMILY}`;
}

// Labels stay left-aligned at `x`; only the bidi order follows the text.
function labelDirection(text: string) {
  return textDirection(text) ?? "ltr";
}

function labelOutlineWidth(size: number) {
  return size / 7;
}

function positionLabel(
  draft: LabelDraft,
  input: string,
  image: { width: number; height: number },
  id: number,
): TextLabel | null {
  const text = input.trim();
  if (!text) return null;
  const surface = createCanvas(1, 1, "srgb");
  if (!surface) return null;
  const { context } = surface;
  context.font = labelFont(draft.size);
  context.direction = labelDirection(text);
  context.textAlign = "left";
  const unscaled = context.measureText(text);
  const width = unscaled.actualBoundingBoxLeft + unscaled.actualBoundingBoxRight;
  const height = unscaled.actualBoundingBoxAscent + unscaled.actualBoundingBoxDescent;
  const padding = labelOutlineWidth(draft.size) + 2;
  const scale = Math.min(1, image.width / (width + padding), image.height / (height + padding));
  const size = draft.size * scale;
  context.font = labelFont(size);
  const metrics = context.measureText(text);
  const pad = labelOutlineWidth(size) / 2;
  const left = metrics.actualBoundingBoxLeft + pad;
  const right = metrics.actualBoundingBoxRight + pad;
  const top = metrics.actualBoundingBoxAscent + pad;
  const bottom = metrics.actualBoundingBoxDescent + pad;
  const x = Math.max(left, Math.min(draft.anchor.x, image.width - right));
  const y = Math.max(top, Math.min(draft.anchor.y + top, image.height - bottom));
  return {
    kind: "text",
    id,
    x,
    y,
    text,
    size,
    color: draft.color,
    outline: draft.outline,
    bounds: { x: x - left, y: y - top, width: left + right, height: top + bottom },
  };
}

function ImageTextLabel({ label }: { readonly label: TextLabel }) {
  const direction = labelDirection(label.text);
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
      direction={direction}
      textAnchor={direction === "rtl" ? "end" : "start"}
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
        context.direction = labelDirection(mark.text);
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
  readonly onSaved: (edited: EditedImage) => void;
  /** Leaves edit mode without changing the image. */
  readonly onExit: () => void;
}) {
  const gt = useGT();
  const ownerDocument = useOwnerWindow().document;
  const naturalSize = use(ZoomableImageNaturalSize);
  const [tool, setTool] = useState<AnnotationTool>("draw");
  const [color, setColor] = useState(PRIMARY_COLOR);
  const [marks, setMarks] = useState<ReadonlyArray<Mark>>([]);
  const [history, setHistory] = useState<ReadonlyArray<ReadonlyArray<Mark>>>([]);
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

  const showMarks = (next: ReadonlyArray<Mark>) => {
    setMarks(next);
    onStatusChange({
      dirty: next.length > 0 || activeStrokeRef.current !== null,
      saving,
    });
  };

  const commit = (next: ReadonlyArray<Mark>) => {
    setHistory((current) => [...current, marks]);
    showMarks(next);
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

  const dismissLabel = () => {
    cancelLabel();
    doneButtonRef.current?.focus({ preventScroll: true });
  };
  useCloseOnBack(labelDraft !== null, dismissLabel);

  const selectTool = (next: AnnotationTool) => {
    finishLabel();
    setTool(next);
  };

  const undo = () => {
    if (labelDraft) {
      cancelLabel();
      return;
    }
    const previous = history.at(-1);
    if (!previous || saving) return;
    setHistory(history.slice(0, -1));
    showMarks(previous);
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
      dismissLabel();
      return;
    }
    const targetTag = isElementOfAnyWindow(event.target) ? event.target.tagName : null;
    if (targetTag === "INPUT") return;
    const isMac = isMacPlatform(navigator.platform);
    const mod = isMac ? event.metaKey : event.ctrlKey;
    const otherMod = isMac ? event.ctrlKey : event.metaKey;
    if (mod && !otherMod && !event.altKey && !event.shiftKey && resolveEventKeys(event).has("z")) {
      event.preventDefault();
      undo();
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    // Enter on a focused button presses that button instead.
    if (event.key === "Enter" && targetTag !== "BUTTON") {
      event.preventDefault();
      void done();
      return;
    }
    const key = surfaceShortcutKey(event);
    if (key !== null && Object.hasOwn(TOOL_SHORTCUTS, key))
      selectTool(TOOL_SHORTCUTS[key as keyof typeof TOOL_SHORTCUTS]);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for drawing keys anywhere in the preview and moves focus to Done so Enter saves
  useEffect(() => {
    doneButtonRef.current?.focus({ preventScroll: true });
    const onKeyDown = (event: globalThis.KeyboardEvent) => handleKey(event);
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") handleKey(event);
    };
    ownerDocument.addEventListener("keydown", onKeyDown);
    ownerDocument.addEventListener("keydown", onEscape, true);
    return () => {
      ownerDocument.removeEventListener("keydown", onKeyDown);
      ownerDocument.removeEventListener("keydown", onEscape, true);
    };
  }, [ownerDocument]);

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
      const arrowId =
        event.target instanceof SVGPathElement ? event.target.dataset.arrow : undefined;
      const index = marks.findLastIndex((mark) => {
        if (mark.kind === "arrow") return arrowId === String(mark.id);
        if (arrowId !== undefined) return false;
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
        ...labelColors(color),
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
    const strokeColor = resolveColor(color);
    const width = STROKE_SCREEN_WIDTH * scale;
    const group = document.createElementNS(SVG_NS, "g");
    group.setAttribute("stroke", strokeColor);
    group.setAttribute("stroke-width", String(width));
    const path = group.appendChild(document.createElementNS(SVG_NS, "path"));
    layer.appendChild(group);
    activeStrokeRef.current = {
      kind: tool,
      pointerId: event.pointerId,
      pointerType: event.pointerType,
      color: strokeColor,
      width,
      geometry: startStroke({ x, y }),
      closedPaths: [],
      group,
      path,
    };
    onStatusChange({ dirty: true, saving });
  };

  // Strokes paint straight into the SVG on pointer input, so drawing never re-renders React.
  const onPointerMove = (event: PointerEvent<SVGSVGElement>) => {
    const active = activeStrokeRef.current;
    if (!active || !isPressMove(active, event)) return;
    const { x, y } = toViewPoint(event);
    if (active.kind === "arrow") {
      const path = arrowPath(active.geometry.points[0]!, { x, y }, active.width, naturalSize);
      active.path.setAttribute("d", path ?? "");
      return;
    }
    const closedPath = addStrokePoint(active.geometry, { x, y });
    if (closedPath) {
      active.path.setAttribute("d", closedPath);
      active.closedPaths.push(closedPath);
      active.path = active.group.appendChild(document.createElementNS(SVG_NS, "path"));
    }
    active.path.setAttribute("d", openStrokePath(active.geometry));
  };

  const finishStroke = (event: PointerEvent<SVGSVGElement>) => {
    const active = activeStrokeRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    activeStrokeRef.current = null;
    active.group.remove();
    const path =
      active.kind === "arrow"
        ? event.type === "pointerup" &&
          arrowPath(active.geometry.points[0]!, toViewPoint(event), active.width, naturalSize)
        : active.geometry.points.length >= 2 &&
          [...active.closedPaths, openStrokePath(active.geometry)].join(" ");
    if (!path) {
      onStatusChange({ dirty: marks.length > 0, saving });
      return;
    }
    nextMarkIdRef.current += 1;
    commit([
      ...marks,
      {
        ...(active.kind === "arrow"
          ? { kind: "arrow" }
          : { kind: "draw", bounds: strokeBounds(active.geometry, active.width) }),
        id: nextMarkIdRef.current,
        color: active.color,
        width: active.width,
        path,
      },
    ]);
  };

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
          tool === "draw" || tool === "arrow"
            ? "cursor-crosshair"
            : tool === "text"
              ? "cursor-text"
              : "cursor-pointer",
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
              data-arrow={mark.kind === "arrow" ? mark.id : undefined}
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
            dir={textDirection(labelDraft.input)}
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
              if (next) selectTool(next as AnnotationTool);
            }}
          >
            <ToggleGroupItem value="draw" aria-label={gt`Draw freehand (D)`}>
              <PencilIcon />
              <span className="max-sm:sr-only">
                {gt({ context: "drawing tool, freehand pen" })`Draw`}
              </span>
            </ToggleGroupItem>
            <ToggleGroupItem value="arrow" aria-label={gt`Draw an arrow (A)`}>
              <MoveUpRightIcon />
              <span className="max-lg:sr-only">{gt`Arrow`}</span>
            </ToggleGroupItem>
            <ToggleGroupItem value="text" aria-label={gt`Add a text label (T)`}>
              <TypeIcon />
              <span className="max-lg:sr-only">{gt`Text`}</span>
            </ToggleGroupItem>
            <ToggleGroupItem value="erase" aria-label={gt`Erase a stroke (E)`}>
              <EraserIcon />
              <span className="max-sm:sr-only">
                {gt({ context: "drawing tool, removes a stroke" })`Erase`}
              </span>
            </ToggleGroupItem>
          </ToggleGroup>
          <div role="radiogroup" aria-label={gt`Stroke color`} className="flex items-center px-1">
            {STROKE_COLORS.map((swatch, index) => (
              <button
                key={swatch}
                type="button"
                role="radio"
                aria-checked={color === swatch}
                aria-label={colorLabels[swatch]}
                tabIndex={color === swatch ? 0 : -1}
                onKeyDown={(event) => {
                  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
                  const previous = event.key === "ArrowLeft" || event.key === "ArrowUp";
                  if (!previous && event.key !== "ArrowRight" && event.key !== "ArrowDown") return;
                  event.preventDefault();
                  const count = STROKE_COLORS.length;
                  const next = (index + (previous ? -1 : 1) + count) % count;
                  const button =
                    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>(
                      '[role="radio"]',
                    )[next];
                  button?.focus();
                  button?.click();
                }}
                onClick={() => {
                  setColor(swatch);
                  if (tool === "erase") setTool("draw");
                  setLabelDraft((current) => {
                    if (!current) return null;
                    const colors = labelColors(swatch);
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
          <Button
            variant="ghost"
            size="sm"
            onClick={undo}
            disabled={(!labelDraft && history.length === 0) || saving}
            aria-label={gt`Undo`}
          >
            <Undo2Icon />
            <span className="max-sm:sr-only">{gt`Undo`}</span>
          </Button>
          <Button ref={doneButtonRef} size="sm" onClick={() => void done()} disabled={saving}>
            {gt`Done`}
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
