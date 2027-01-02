import * as Mount from "effect/ui/Mount";
import { textDirection } from "@t3tools/shared/textDirection";
import * as Html from "effect/ui/html/Html";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import { Eraser, MoveUpRight, Pencil, Type, Undo2 } from "lucide";

import {
  createCanvas,
  encodeCanvasOnThisThread,
  readImageColorSpace,
} from "../lib/imageCompressionCanvas.ts";
import { Button } from "./Button.ts";
import {
  type AnnotationTool,
  type DrawnLine,
  type ImageSize,
  type LabelDraft,
  type Mark,
  type Point,
  type TextExtent,
  type TextLabel,
  addStrokePoint,
  annotatedFileName,
  annotatedMimeType,
  arrowPath,
  LABEL_FONT_FAMILY,
  LABEL_FONT_WEIGHT,
  labelFont,
  labelOutlineWidth,
  openStrokePath,
  PRIMARY_COLOR,
  STROKE_COLORS,
  STROKE_SCREEN_WIDTH,
  startStroke,
  strokeBounds,
} from "./imageAnnotation.ts";
import { inputClass } from "./Input.ts";
import { LucideIcon } from "./Lucide.ts";
import * as RadioGroup from "./RadioGroup.ts";
import * as ToggleGroup from "./ToggleGroup.ts";
import { isPressMove } from "../lib/pressPointer.ts";

// apps/web ImageAnnotationOverlay: drawing over an image in place. The surface covers the image
// exactly and the toolbar floats above it, so nothing around the image moves while editing.

const SVG_NS = "http://www.w3.org/2000/svg";

/** What the drawing surface reports. Pointer moves stay in the mount and never reach a Model. */
export type DrawEvent =
  | { readonly _tag: "Measured"; readonly size: ImageSize }
  | { readonly _tag: "Started" }
  | { readonly _tag: "Drew"; readonly line: DrawnLine }
  | { readonly _tag: "Ended" }
  | { readonly _tag: "Erased"; readonly point: Point; readonly arrowId: number | null }
  | {
      readonly _tag: "PressedText";
      readonly point: Point;
      readonly scale: number;
      readonly color: string;
    }
  | { readonly _tag: "Recolored"; readonly swatch: string; readonly color: string };

const resolveColor = (color: string, node: Element) =>
  color !== PRIMARY_COLOR
    ? color
    : getComputedStyle(node.ownerDocument.documentElement).getPropertyValue("--primary").trim() ||
      "#2563eb";

interface ActiveStroke {
  readonly kind: "draw" | "arrow";
  readonly pointerId: number;
  readonly pointerType: string;
  readonly color: string;
  readonly width: number;
  readonly geometry: ReturnType<typeof startStroke>;
  readonly closedPaths: Array<string>;
  readonly group: SVGGElement;
  path: SVGPathElement;
}

/**
 * The drawing surface over the image at `src`: reads the image's natural size, then paints the
 * stroke under the pointer straight into its own SVG, reporting each finished mark.
 */
export const DrawOnImage = Mount.makeStream(
  "ui/DrawOnImage",
  { args: { src: Schema.String, tool: Schema.String, color: Schema.String } },
  (node: HTMLDivElement, initial, changes) =>
    Stream.callback<DrawEvent>(
      Effect.fnUntraced(function* (queue) {
        let { tool, color } = initial;
        let size: ImageSize | null = null;
        let active: ActiveStroke | null = null;
        const doc = node.ownerDocument;
        const svg = doc.createElementNS(SVG_NS, "svg");
        svg.setAttribute("fill", "none");
        svg.setAttribute("stroke-linecap", "round");
        svg.setAttribute("stroke-linejoin", "round");
        svg.setAttribute("preserveAspectRatio", "none");
        svg.setAttribute("aria-hidden", "true");
        svg.setAttribute("class", "absolute inset-0 size-full touch-none");
        const cursor = () =>
          node.style.setProperty(
            "cursor",
            tool === "draw" || tool === "arrow"
              ? "crosshair"
              : tool === "text"
                ? "text"
                : "pointer",
          );
        cursor();
        const emit = (event: DrawEvent) => Queue.offerUnsafe(queue, event);
        const toPoint = (event: PointerEvent) => {
          const rect = svg.getBoundingClientRect();
          const scale = (size?.width ?? rect.width) / rect.width;
          return {
            x: Math.round((event.clientX - rect.left) * scale * 10) / 10,
            y: Math.round((event.clientY - rect.top) * scale * 10) / 10,
            scale,
          };
        };
        const onDown = (event: PointerEvent) => {
          if (event.button !== 0 || active !== null || size === null) return;
          event.preventDefault();
          const { x, y, scale } = toPoint(event);
          if (tool === "erase") {
            // Arrows erase by their line, drawn in the marks' SVG beneath this one.
            const hit = doc
              .elementsFromPoint(event.clientX, event.clientY)
              .find((element) => element instanceof SVGPathElement && element.dataset.arrow);
            const arrowId = hit instanceof SVGPathElement ? Number(hit.dataset.arrow) : null;
            emit({ _tag: "Erased", point: { x, y }, arrowId });
            return;
          }
          const strokeColor = resolveColor(color, node);
          if (tool === "text") {
            emit({ _tag: "PressedText", point: { x, y }, scale, color: strokeColor });
            return;
          }
          svg.setPointerCapture(event.pointerId);
          const width = STROKE_SCREEN_WIDTH * scale;
          const group = doc.createElementNS(SVG_NS, "g");
          group.setAttribute("stroke", strokeColor);
          group.setAttribute("stroke-width", String(width));
          const path = group.appendChild(doc.createElementNS(SVG_NS, "path"));
          svg.appendChild(group);
          active = {
            kind: tool === "arrow" ? "arrow" : "draw",
            pointerId: event.pointerId,
            pointerType: event.pointerType,
            color: strokeColor,
            width,
            geometry: startStroke({ x, y }),
            closedPaths: [],
            group,
            path,
          };
          emit({ _tag: "Started" });
        };
        const onMove = (event: PointerEvent) => {
          if (active === null || !isPressMove(active, event) || size === null) return;
          const point = toPoint(event);
          if (active.kind === "arrow") {
            const from = active.geometry.points[0] ?? point;
            active.path.setAttribute("d", arrowPath(from, point, active.width, size) ?? "");
            return;
          }
          const closed = addStrokePoint(active.geometry, point);
          if (closed !== null) {
            active.path.setAttribute("d", closed);
            active.closedPaths.push(closed);
            active.path = active.group.appendChild(doc.createElementNS(SVG_NS, "path"));
          }
          active.path.setAttribute("d", openStrokePath(active.geometry));
        };
        const onEnd = (event: PointerEvent) => {
          const stroke = active;
          if (stroke === null || stroke.pointerId !== event.pointerId || size === null) return;
          active = null;
          stroke.group.remove();
          const from = stroke.geometry.points[0];
          const path =
            stroke.kind === "arrow"
              ? event.type === "pointerup" && from !== undefined
                ? arrowPath(from, toPoint(event), stroke.width, size)
                : null
              : stroke.geometry.points.length >= 2
                ? [...stroke.closedPaths, openStrokePath(stroke.geometry)].join(" ")
                : null;
          if (path === null) return emit({ _tag: "Ended" });
          emit({
            _tag: "Drew",
            line:
              stroke.kind === "arrow"
                ? { kind: "arrow", color: stroke.color, width: stroke.width, path }
                : {
                    kind: "draw",
                    color: stroke.color,
                    width: stroke.width,
                    path,
                    bounds: strokeBounds(stroke.geometry, stroke.width),
                  },
          });
        };
        const onLost = (event: PointerEvent) => {
          if (event.target === svg) onEnd(event);
        };
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            node.replaceChildren(svg);
            svg.addEventListener("pointerdown", onDown);
            svg.addEventListener("pointermove", onMove);
            svg.addEventListener("pointerup", onEnd);
            svg.addEventListener("pointercancel", onEnd);
            svg.addEventListener("lostpointercapture", onLost);
          }),
          () =>
            Effect.sync(() => {
              svg.removeEventListener("pointerdown", onDown);
              svg.removeEventListener("pointermove", onMove);
              svg.removeEventListener("pointerup", onEnd);
              svg.removeEventListener("pointercancel", onEnd);
              svg.removeEventListener("lostpointercapture", onLost);
              svg.remove();
            }),
        );
        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            tool = next.tool;
            if (next.color !== color) {
              emit({
                _tag: "Recolored",
                swatch: next.color,
                color: resolveColor(next.color, node),
              });
            }
            color = next.color;
            cursor();
          }),
        ).pipe(Effect.forkScoped);
        const image = new Image();
        image.src = initial.src;
        const loaded = yield* Effect.promise(() =>
          image.decode().then(
            () => true,
            () => false,
          ),
        );
        if (!loaded || image.naturalWidth === 0) return;
        size = { width: image.naturalWidth, height: image.naturalHeight };
        svg.setAttribute("viewBox", `0 0 ${size.width} ${size.height}`);
        emit({ _tag: "Measured", size });
      }),
    ),
);

/** A label's ink box, measured on a canvas in the label's font. */
export const measureLabelText = (text: string, size: number): TextExtent => {
  const surface = createCanvas(1, 1, "srgb");
  if (surface === null) return { left: 0, right: 0, ascent: 0, descent: 0 };
  const { context } = surface;
  context.font = labelFont(size);
  context.direction = labelDirection(text);
  context.textAlign = "left";
  const metrics = context.measureText(text);
  return {
    left: metrics.actualBoundingBoxLeft,
    right: metrics.actualBoundingBoxRight,
    ascent: metrics.actualBoundingBoxAscent,
    descent: metrics.actualBoundingBoxDescent,
  };
};

/** Paints the marks over the original pixels; `null` when the browser cannot draw or encode it. */
export async function flattenAnnotatedImage(
  image: { readonly src: string; readonly name: string; readonly mimeType: string },
  marks: ReadonlyArray<Mark>,
  viewSize: ImageSize,
): Promise<File | null> {
  const original = await fetch(image.src).then((response) => response.blob());
  const bitmap = await createImageBitmap(original, { imageOrientation: "from-image" }).catch(
    () => null,
  );
  if (bitmap === null) return null;
  try {
    const colorSpace = await readImageColorSpace(original);
    const surface = createCanvas(bitmap.width, bitmap.height, colorSpace);
    if (surface === null) return null;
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
    const mimeType = annotatedMimeType(image.mimeType);
    const blob = await encodeCanvasOnThisThread(surface.canvas, colorSpace, 0.92, mimeType);
    if (blob === null) return null;
    return new File([blob], annotatedFileName(image.name, mimeType), {
      type: mimeType,
      lastModified: Date.now(),
    });
  } finally {
    bitmap.close();
  }
}

/** The drawing's state while the lightbox edits an image. */
export interface AnnotationState {
  readonly tool: AnnotationTool;
  readonly color: string;
  readonly marks: ReadonlyArray<Mark>;
  readonly canUndo: boolean;
  readonly label: LabelDraft | null;
  readonly size: ImageSize | null;
  readonly saving: boolean;
  readonly failed: boolean;
}

export interface AnnotationHandlers<M> {
  readonly drew: (event: DrawEvent) => M;
  readonly pickedTool: (tool: AnnotationTool) => M;
  readonly pickedColor: (color: string) => M;
  readonly changedLabel: (input: string) => M;
  readonly submittedLabel: () => M;
  readonly pressedUndo: () => M;
  readonly pressedDone: () => M;
}

/** The label input, focused when a Text press opens it. */
export const LabelInputRef = Html.ref("ImageAnnotationLabel", "input");
/** Done, which takes focus so Enter saves the drawing. */
export const DoneButtonRef = Html.ref("ImageAnnotationDone", "button");

// Labels stay left-aligned at `x`; only the bidi order follows the text.
const labelDirection = (text: string) => textDirection(text) ?? "ltr";

const textLabel = <M>(h: Html.H<M>, label: TextLabel) =>
  h
    .el("text")
    .key(`mark:${label.id}`)
    .attrs({
      x: String(label.x),
      y: String(label.y),
      fill: label.color,
      stroke: label.outline,
      "stroke-width": String(labelOutlineWidth(label.size)),
      "font-family": LABEL_FONT_FAMILY,
      "font-weight": String(LABEL_FONT_WEIGHT),
      "font-size": String(label.size),
      direction: labelDirection(label.text),
      "text-anchor": labelDirection(label.text) === "rtl" ? "end" : "start",
    })
    .attr("class", "whitespace-pre [paint-order:stroke]")
    .children(label.text);

const toolIcon = { draw: Pencil, arrow: MoveUpRight, text: Type, erase: Eraser } as const;

/** The marks over the image, the drawing surface, the label field and the floating toolbar. */
export const AnnotationOverlay = <M>(
  h: Html.H<M>,
  options: {
    readonly src: string;
    readonly name: string;
    readonly state: AnnotationState;
    readonly m: Messages;
    readonly on: AnnotationHandlers<M>;
  },
) => {
  const { state, m, on } = options;
  const size = state.size;
  const colorLabels: Record<string, string> = {
    [PRIMARY_COLOR]: m(msg("Theme color")),
    "#ef4444": m(msg({ context: "stroke color" })`Red`),
    "#f59e0b": m(msg({ context: "stroke color" })`Orange`),
    "#22c55e": m(msg({ context: "stroke color" })`Green`),
    "#ffffff": m(msg({ context: "stroke color" })`White`),
    "#000000": m(msg({ context: "stroke color" })`Black`),
  };
  const toolLabels: Record<AnnotationTool, { readonly aria: string; readonly text: string }> = {
    draw: {
      aria: m(msg("Draw freehand (D)")),
      text: m(msg({ context: "drawing tool, freehand pen" })`Draw`),
    },
    arrow: { aria: m(msg("Draw an arrow (A)")), text: m(msg("Arrow")) },
    text: { aria: m(msg("Add a text label (T)")), text: m(msg("Text")) },
    erase: {
      aria: m(msg("Erase a stroke (E)")),
      text: m(msg({ context: "drawing tool, removes a stroke" })`Erase`),
    },
  };
  const label = state.label;
  return [
    size !== null &&
      h
        .el("svg")
        .key("marks")
        .attrs({
          viewBox: `0 0 ${size.width} ${size.height}`,
          preserveAspectRatio: "none",
          fill: "none",
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
          role: "img",
          "aria-label": m(msg`Draw on ${{ name: options.name }}`),
        })
        .attr("class", "pointer-events-none absolute inset-0 size-full rounded-lg")
        .children(
          ...state.marks.map((mark) =>
            mark.kind === "text"
              ? textLabel(h, mark)
              : h
                  .el("path")
                  .key(`mark:${mark.id}`)
                  .attrs({
                    d: mark.path,
                    stroke: mark.color,
                    "stroke-width": String(mark.width),
                    // The eraser finds an arrow by its line through the surface above.
                    ...(mark.kind === "arrow"
                      ? { "data-arrow": String(mark.id), "pointer-events": "visibleStroke" }
                      : {}),
                  }),
          ),
          label?.mark != null && textLabel(h, label.mark),
        ),
    h.div
      .key("surface")
      .class("absolute inset-0 rounded-lg")
      .onMount(
        DrawOnImage({ src: options.src, tool: state.tool, color: state.color }).pipe(
          Mount.map(on.drew),
        ),
      ),
    label !== null &&
      size !== null &&
      h.div
        .key("label")
        .class("absolute z-10 w-48 rounded-md bg-popover")
        .style({
          left: `clamp(0px, ${(label.anchor.x / size.width) * 100}%, calc(100% - 12rem))`,
          top:
            label.anchor.y > size.height / 2
              ? `max(0px, calc(${(label.anchor.y / size.height) * 100}% - 2.25rem))`
              : `calc(${(label.anchor.y / size.height) * 100}% + 1.75rem)`,
        })
        .children(
          h.input
            .ref(LabelInputRef)
            .attr("type", "text")
            .attr("aria-label", m(msg("Text label")))
            .attr("placeholder", m(msg("Text label")))
            .attr("dir", textDirection(label.input))
            .class(inputClass({ size: "compact" }))
            .value(label.input)
            .on("input", ({ value }) => on.changedLabel(value))
            .on(
              "keydown",
              (press) =>
                press.key === "Enter" && !press.composing ? on.submittedLabel() : undefined,
              { preventDefault: true },
            ),
        ),
    h.div
      .key("toolbar")
      .class(
        "absolute bottom-full left-1/2 z-10 mb-2 flex w-max max-w-[calc(100vw-7rem)] -translate-x-1/2 flex-col items-center gap-1 rounded-lg border border-border bg-popover/95 p-1 text-popover-foreground shadow-lg backdrop-blur-xl",
      )
      .children(
        h.div.class("flex flex-wrap items-center justify-center gap-1").children(
          ToggleGroup.Root(h, {
            key: "annotation-tool",
            props: {
              value: [state.tool],
              items: (["draw", "arrow", "text", "erase"] as const).map((value) => ({ value })),
            },
            onEmit: ({ value }) => {
              const next = value[value.length - 1];
              return next === "draw" || next === "arrow" || next === "text" || next === "erase"
                ? on.pickedTool(next)
                : undefined;
            },
            view: (group) =>
              ToggleGroup.List(h, group)
                .attr("aria-label", m(msg("Drawing tool")))
                .children(
                  (["draw", "arrow", "text", "erase"] as const).map((value) =>
                    ToggleGroup.Item(h, group, { value, size: "sm" })
                      .attr("aria-label", toolLabels[value].aria)
                      .children(
                        LucideIcon(h, toolIcon[value], { size: 16 }),
                        h.span
                          .class(
                            value === "draw" || value === "erase"
                              ? "max-sm:sr-only"
                              : "max-lg:sr-only",
                          )
                          .children(toolLabels[value].text),
                      ),
                  ),
                ),
          }),
          // apps/web: arrow keys move through the swatches and pick the one they reach.
          RadioGroup.Root(h, {
            key: "annotation-color",
            props: {
              value: state.color,
              items: STROKE_COLORS.map((value) => ({ value })),
            },
            onEmit: ({ value }) => on.pickedColor(value),
            view: (group) =>
              group
                .root(h.div)
                .attr("aria-label", m(msg("Stroke color")))
                .class("flex items-center px-1")
                .children(
                  STROKE_COLORS.map((swatch) =>
                    group
                      .radio({
                        element: h.button
                          .attr("aria-label", colorLabels[swatch] ?? swatch)
                          .class(
                            "flex size-7 items-center justify-center rounded-md outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                            state.color === swatch
                              ? "bg-accent forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
                              : "",
                          ),
                        value: swatch,
                      })
                      // apps/web: pressing the picked color leaves the eraser too.
                      .on("click", on.pickedColor(swatch))
                      .children(
                        h.span
                          .class(
                            "size-4 rounded-full ring-1 ring-foreground/20 ring-inset forced-color-adjust-none",
                          )
                          .style({ background: swatch }),
                      ),
                  ),
                ),
          }),
          Button(h, {
            variant: "ghost",
            size: "sm",
            disabled: (label === null && !state.canUndo) || state.saving,
            onPress: on.pressedUndo(),
          })
            .attr("aria-label", m(msg("Undo")))
            .children(
              LucideIcon(h, Undo2, { size: 16 }),
              h.span.class("max-sm:sr-only").children(m(msg("Undo"))),
            ),
          Button(h, { size: "sm", disabled: state.saving, onPress: on.pressedDone() })
            .ref(DoneButtonRef)
            .children(m(msg("Done"))),
        ),
        state.failed &&
          h.p
            .attr("role", "alert")
            .class("px-2 pb-1 text-xs text-destructive")
            .children(m(msg("The drawing could not be saved. Try again or cancel."))),
      ),
  ];
};
