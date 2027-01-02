import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { I18n } from "../i18n/I18n.ts";
import { messagesFor } from "../i18n/messages.ts";
import { hexToHsv, hsvToHex, type HsvColor } from "../lib/color.ts";

// apps/web's ui/color-picker.tsx: a saturation/brightness plane over two visually hidden range
// inputs (so arrow keys, Home and End adjust whichever axis has focus), and a hue slider. A press
// on either keeps focus on it, so arrows fine-tune where the pointer left off.

const clamp = (value: number) => Math.min(1, Math.max(0, value));

const Hsv = Schema.Struct({ h: Schema.Number, s: Schema.Number, v: Schema.Number });
const Point = Schema.Struct({ x: Schema.Number, y: Schema.Number });
const Box = Schema.Struct({
  left: Schema.Number,
  top: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
});
type Box = typeof Box.Type;
const Surface = Schema.Literals(["plane", "hue"]);
type Surface = typeof Surface.Type;
const Axis = Schema.Literals(["s", "v"]);
type Axis = typeof Axis.Type;

export const ColorPickerProps = Schema.Struct({
  /** Names the colour: "Background", "Accent color". The controls' names build on it. */
  label: Schema.String,
  /** `#rrggbb`. */
  value: Schema.String,
  /** Unique on the page; the plane's instructions hang off it. */
  id: Schema.String,
  /** "edge" runs the plane to a popover's edges, as apps/web's accent picker. */
  variant: Schema.optional(Schema.Literals(["inset", "edge"])),
});
export type ColorPickerProps = typeof ColorPickerProps.Type;

export const ColorPickerMessage = UiSchema.TaggedEnum({
  PressedSurface: { surface: Surface, point: Point },
  MeasuredSurface: { surface: Surface, rect: Schema.NullOr(Box) },
  MeasuredThumb: { surface: Surface, rect: Schema.NullOr(Box) },
  MovedPointer: { point: Point },
  ReleasedPointer: {},
  PressedPlaneKey: { axis: Axis, key: Schema.String, shift: Schema.Boolean },
  PressedHueKey: { key: Schema.String, shift: Schema.Boolean },
  ChangedAxisInput: { axis: Axis, percent: Schema.Number },
  FocusedSurface: {},
});

export const ColorPickerEvents = UiSchema.TaggedEnum({
  /** A drag's colour under the pointer, before it lets go: preview it. */
  MovedColor: { color: Schema.String },
  /** A colour to keep: a key step, or where a drag let go. */
  PickedColor: { color: Schema.String },
});
export type ColorPickerEvents = typeof ColorPickerEvents.Type;

const Model = Schema.Struct({
  /** The colour as picked, so a grey keeps its hue and saturation; ignored once `value` moves off it. */
  hsv: Schema.NullOr(Hsv),
  drag: Schema.NullOr(
    Schema.Struct({
      surface: Surface,
      /** Measured as the press lands; until then the latest point waits here. */
      rect: Schema.NullOr(Box),
      /** The thumb as the press landed; a press on it grabs it where it was pressed. */
      thumb: Schema.NullOr(Box),
      thumbMeasured: Schema.Boolean,
      origin: Point,
      point: Point,
    }),
  ),
});
type Model = typeof Model.Type;

const PlaneRef = Html.ref("ColorPickerPlane", "div");
const PlaneThumbRef = Html.ref("ColorPickerPlaneThumb", "span");
const HueThumbRef = Html.ref("ColorPickerHueThumb", "span");
const SaturationRef = Html.ref("ColorPickerSaturation", "input");
const HueRef = Html.ref("ColorPickerHue", "div");

/** The picked HSV while it still names `value`, else `value`'s own. */
export const shownHsv = (model: Pick<Model, "hsv">, value: string): HsvColor =>
  model.hsv !== null && hsvToHex(model.hsv.h, model.hsv.s, model.hsv.v) === value.toLowerCase()
    ? model.hsv
    : hexToHsv(value);

type Drag = NonNullable<Model["drag"]>;

const NO_GRIP = { x: 0, y: 0, width: 0, height: 0 };

/** Grabbing the thumb keeps the grab point and uses its travel, not the full gradient. */
const gripOf = (drag: Drag) => {
  const { thumb, origin } = drag;
  return thumb !== null &&
    origin.x >= thumb.left &&
    origin.x <= thumb.left + thumb.width &&
    origin.y >= thumb.top &&
    origin.y <= thumb.top + thumb.height
    ? {
        x: origin.x - thumb.left,
        y: origin.y - thumb.top,
        width: thumb.width,
        height: thumb.height,
      }
    : NO_GRIP;
};

const at = (drag: Drag, hsv: HsvColor, rect: Box, point: typeof Point.Type): HsvColor => {
  const grip = gripOf(drag);
  const width = rect.width - grip.width;
  const height = rect.height - grip.height;
  const x = clamp((point.x - rect.left - grip.x) / width);
  if (drag.surface === "hue") return width > 0 ? { ...hsv, h: x * 360 } : hsv;
  if (width <= 0 || height <= 0) return hsv;
  return { ...hsv, s: x, v: 1 - clamp((point.y - rect.top - grip.y) / height) };
};

/** The drag once both the surface and its thumb are measured. A press on the thumb keeps the colour. */
const startDrag = (
  $: { readonly model: Model; readonly props: ColorPickerProps },
  drag: Drag,
): { readonly hsv: HsvColor; readonly drag: Drag } | { readonly drag: Drag } => {
  if (drag.rect === null || !drag.thumbMeasured) return { drag };
  const still = drag.point.x === drag.origin.x && drag.point.y === drag.origin.y;
  if (still && gripOf(drag) !== NO_GRIP) return { drag };
  return { drag, hsv: at(drag, shownHsv($.model, $.props.value), drag.rect, drag.point) };
};

const planeStep = (current: number, key: string, shift: boolean): number | null => {
  const step = shift ? 0.1 : 0.02;
  switch (key) {
    case "ArrowRight":
    case "ArrowUp":
      return clamp(current + step);
    case "ArrowLeft":
    case "ArrowDown":
      return clamp(current - step);
    case "Home":
      return 0;
    case "End":
      return 1;
    default:
      return null;
  }
};

const hueStep = (current: number, key: string, shift: boolean): number | null => {
  if (key === "Home") return 0;
  if (key === "End") return 360;
  if (!["ArrowDown", "ArrowLeft", "ArrowRight", "ArrowUp"].includes(key)) return null;
  const direction = key === "ArrowRight" || key === "ArrowUp" ? 1 : -1;
  return (current + direction * (shift ? 10 : 1) + 360) % 360;
};

const PLANE_KEYS = new Set(["ArrowRight", "ArrowUp", "ArrowLeft", "ArrowDown", "Home", "End"]);

const hex = (hsv: HsvColor) => hsvToHex(hsv.h, hsv.s, hsv.v);

const THUMB_TRANSITION = "left 80ms linear, top 80ms linear, background-color 80ms linear";

export const ColorPicker = Html.component({
  name: "ColorPicker",
  props: ColorPickerProps,
  model: Model,
  message: ColorPickerMessage,
  events: ColorPickerEvents,
  reads: { i18n: { provider: I18n, optional: true } },
  restore: false,
}).make({
  init: () => ({ hsv: null, drag: null }),
  update: {
    // Keeps the press from moving focus or selecting text, then gives the plane's saturation input
    // (or the hue slider) focus, so arrow keys continue from the press.
    PressedSurface: ($, { surface, point }) =>
      $.evolve({
        drag: { surface, rect: null, thumb: null, thumbMeasured: false, origin: point, point },
      }).run(
        HtmlCommand.measure(surface === "plane" ? PlaneRef : HueRef, (rect) =>
          ColorPickerMessage.MeasuredSurface({
            surface,
            rect: Option.match(rect, {
              onNone: () => null,
              onSome: ({ left, top, width, height }) => ({ left, top, width, height }),
            }),
          }),
        ),
        HtmlCommand.measure(surface === "plane" ? PlaneThumbRef : HueThumbRef, (rect) =>
          ColorPickerMessage.MeasuredThumb({
            surface,
            rect: Option.match(rect, {
              onNone: () => null,
              onSome: ({ left, top, width, height }) => ({ left, top, width, height }),
            }),
          }),
        ),
        surface === "plane"
          ? HtmlCommand.focus(SaturationRef, () => ColorPickerMessage.FocusedSurface(), {
              preventScroll: true,
            })
          : HtmlCommand.focus(HueRef, () => ColorPickerMessage.FocusedSurface(), {
              preventScroll: true,
            }),
      ),
    MeasuredSurface: ($, { surface, rect }) => {
      const drag = $.model.drag;
      if (drag === null || drag.surface !== surface || rect === null) return $;
      const started = startDrag($, { ...drag, rect });
      return "hsv" in started
        ? $.evolve(started).emit(ColorPickerEvents.MovedColor({ color: hex(started.hsv) }))
        : $.evolve(started);
    },
    MeasuredThumb: ($, { surface, rect }) => {
      const drag = $.model.drag;
      if (drag === null || drag.surface !== surface) return $;
      const started = startDrag($, { ...drag, thumb: rect, thumbMeasured: true });
      return "hsv" in started
        ? $.evolve(started).emit(ColorPickerEvents.MovedColor({ color: hex(started.hsv) }))
        : $.evolve(started);
    },
    MovedPointer: ($, { point }) => {
      const drag = $.model.drag;
      if (drag === null) return $;
      if (drag.rect === null || !drag.thumbMeasured) return $.evolve({ drag: { ...drag, point } });
      const next = at(drag, shownHsv($.model, $.props.value), drag.rect, point);
      return $.evolve({ hsv: next, drag: { ...drag, point } }).emit(
        ColorPickerEvents.MovedColor({ color: hex(next) }),
      );
    },
    ReleasedPointer: ($) => {
      if ($.model.drag === null) return $;
      const hsv = $.model.hsv ?? hexToHsv($.props.value);
      return $.evolve({ drag: null }).emit(ColorPickerEvents.PickedColor({ color: hex(hsv) }));
    },
    PressedPlaneKey: ($, { axis, key, shift }) => {
      const hsv = shownHsv($.model, $.props.value);
      const value = planeStep(hsv[axis], key, shift);
      if (value === null) return $;
      const next = { ...hsv, [axis]: value };
      return $.evolve({ hsv: next }).emit(ColorPickerEvents.PickedColor({ color: hex(next) }));
    },
    PressedHueKey: ($, { key, shift }) => {
      const hsv = shownHsv($.model, $.props.value);
      const h = hueStep(hsv.h, key, shift);
      if (h === null) return $;
      const next = { ...hsv, h };
      return $.evolve({ hsv: next }).emit(ColorPickerEvents.PickedColor({ color: hex(next) }));
    },
    // A screen reader's own range adjustments, which arrive as input rather than keys.
    ChangedAxisInput: ($, { axis, percent }) => {
      if (!Number.isFinite(percent)) return $;
      const next = { ...shownHsv($.model, $.props.value), [axis]: clamp(percent / 100) };
      return $.evolve({ hsv: next }).emit(ColorPickerEvents.PickedColor({ color: hex(next) }));
    },
    FocusedSurface: ($) => $,
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n?.locale);
    const { label, id } = h.props;
    const hsv = shownHsv(model, h.props.value);
    const instructionsId = `${id}-instructions`;
    const dragging = (surface: Surface) => model.drag?.surface === surface;
    const pointerHandlers = <E extends ReturnType<typeof h.div.class>>(
      element: E,
      surface: Surface,
    ) =>
      element
        .on(
          "pointerdown",
          ({ button, x, y }) =>
            button === 0 && model.drag === null
              ? ColorPickerMessage.PressedSurface({ surface, point: { x, y } })
              : undefined,
          { capturePointer: true, preventDefault: true },
        )
        .on("pointermove", ({ x, y }) =>
          dragging(surface) ? ColorPickerMessage.MovedPointer({ point: { x, y } }) : undefined,
        )
        .on("pointerup", () =>
          dragging(surface) ? ColorPickerMessage.ReleasedPointer() : undefined,
        )
        .on("pointercancel", () =>
          dragging(surface) ? ColorPickerMessage.ReleasedPointer() : undefined,
        );

    const axes = [
      [
        "s",
        m(msg`${{ label }} saturation`),
        m(msg`Saturation ${{ value: Math.round(hsv.s * 100) }}%`),
      ],
      [
        "v",
        m(msg`${{ label }} brightness`),
        m(msg`Brightness ${{ value: Math.round(hsv.v * 100) }}%`),
      ],
    ] as const;

    const plane = pointerHandlers(
      h.div
        .ref(PlaneRef)
        .attr("role", "group")
        .attr("aria-label", m(msg`${{ label }} saturation and brightness`))
        .attr("data-slot", "color-plane")
        .class(
          "relative cursor-crosshair touch-none overflow-hidden forced-color-adjust-none bg-[linear-gradient(to_top,#000,transparent),linear-gradient(to_right,#fff,transparent)] has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-inset has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-offset-2 has-[:focus-visible]:ring-offset-popover",
          h.props.variant === "edge" ? "h-36 rounded-none" : "h-32 rounded-lg",
        )
        .style({ backgroundColor: `hsl(${hsv.h} 100% 50%)` }),
      "plane",
    ).children(
      h.span
        .attr("id", instructionsId)
        .class("sr-only")
        .children(
          m(
            msg(
              "Use arrow keys to adjust the focused value. Hold Shift for larger steps. Use Home and End for the minimum and maximum. Press Tab to move between saturation and brightness.",
            ),
          ),
        ),
      axes.map(([axis, axisLabel, axisValueText]) =>
        h.label
          .key(axis)
          .class("contents")
          .children(
            (axis === "s" ? h.input.ref(SaturationRef) : h.input)
              .attr("type", "range")
              .attr("min", "0")
              .attr("max", "100")
              .attr("step", "any")
              .attr("aria-label", axisLabel)
              .attr("aria-describedby", instructionsId)
              .attr("aria-valuetext", `${Math.round(hsv[axis] * 100)}%`)
              .class("peer sr-only")
              .value(String(hsv[axis] * 100))
              .on(
                "keydown",
                ({ key, shift }) =>
                  PLANE_KEYS.has(key)
                    ? ColorPickerMessage.PressedPlaneKey({ axis, key, shift })
                    : undefined,
                { preventDefault: true },
              )
              .on("input", ({ value }) =>
                ColorPickerMessage.ChangedAxisInput({ axis, percent: Number(value) }),
              ),
            h.span
              .attr("aria-hidden", "true")
              .class(
                "pointer-events-none invisible absolute bottom-2 left-2 z-10 rounded bg-popover forced-color-adjust-auto px-1.5 py-0.5 text-xs text-popover-foreground peer-focus-visible:visible",
              )
              .children(axisValueText),
          ),
      ),
      h.span
        .ref(PlaneThumbRef)
        .attr("data-slot", "color-plane-thumb")
        .class(
          "absolute size-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-[0_0_0_1px_rgb(0_0_0/0.4)]",
        )
        .style({
          left: `calc(${hsv.s} * (100% - 0.75rem) + 0.375rem)`,
          top: `calc(${1 - hsv.v} * (100% - 0.75rem) + 0.375rem)`,
          transition: dragging("plane") ? undefined : THUMB_TRANSITION,
        }),
    );

    const hue = pointerHandlers(
      h.div
        .ref(HueRef)
        .attr("role", "slider")
        .attr("tabindex", "0")
        .attr("aria-label", m(msg`${{ label }} hue`))
        .attr("aria-valuemin", "0")
        .attr("aria-valuemax", "360")
        .attr("aria-valuenow", String(Math.round(hsv.h)))
        .attr("data-slot", "color-hue")
        .class(
          "relative flex h-6 cursor-pointer touch-none items-center rounded-full outline-none forced-color-adjust-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-popover",
        )
        .on(
          "keydown",
          ({ key, shift }) =>
            hueStep(hsv.h, key, shift) === null
              ? undefined
              : ColorPickerMessage.PressedHueKey({ key, shift }),
          { preventDefault: true },
        ),
      "hue",
    ).children(
      h.span
        .attr("aria-hidden", "true")
        .class(
          "h-2.5 w-full rounded-full bg-[linear-gradient(to_right,#f00,#ff0,#0f0,#0ff,#00f,#f0f,#f00)] shadow-[inset_0_0_0_1px_rgb(0_0_0_/_12%)]",
        ),
      h.span
        .ref(HueThumbRef)
        .attr("data-slot", "color-hue-thumb")
        .class(
          "absolute top-1/2 size-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-[0_0_0_1px_rgb(0_0_0/0.4)]",
        )
        .style({
          left: `calc(${hsv.h / 360} * (100% - 1rem) + 0.5rem)`,
          backgroundColor: `hsl(${hsv.h} 100% 50%)`,
          transition: dragging("hue") ? undefined : THUMB_TRANSITION,
        }),
    );

    // apps/web's accent panel runs the plane to the popover's edges and pads the slider.
    return h.div
      .class("contents")
      .children(plane, h.props.variant === "edge" ? h.div.class("px-3 pt-3").children(hue) : hue);
  },
});
