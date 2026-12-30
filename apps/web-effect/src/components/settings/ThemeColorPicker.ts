import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import { themeColorToHex } from "@t3tools/shared/themeColors";
import { shortHexColor, typedHexColor } from "@t3tools/client-runtime/hex-color";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { ColorPicker, Popover } from "../../ui/index.ts";

// apps/web's ThemeColorPicker: a round swatch that opens a popover with the colour plane, the hue
// slider and HEX / RGB fields. A theme colour's alpha survives the edit; Escape puts back the
// colour the popover opened with.

const normalizePickerColor = (value: string) => (themeColorToHex(value) ?? "#000000").slice(0, 7);

const alphaSuffix = (value: string) => {
  const normalized = themeColorToHex(value) ?? "";
  const alpha = normalized.length === 9 ? normalized.slice(7) : "";
  return alpha === "ff" ? "" : alpha;
};

const rgbText = (hex: string) => {
  const numeric = Number.parseInt(normalizePickerColor(hex).slice(1), 16);
  return [numeric >> 16, (numeric >> 8) & 255, numeric & 255].join(", ");
};

/** apps/web's themeRgbToHex: "r, g, b" or "rgb(r g b)" to hex, else null. */
export const rgbToHex = (value: string): string | null => {
  const channels = value
    .trim()
    .replace(/^rgb\(\s*/i, "")
    .replace(/\s*\)$/, "")
    .split(/[,\s]+/)
    .filter(Boolean)
    .map(Number);
  if (
    channels.length !== 3 ||
    channels.some((channel) => !Number.isInteger(channel) || channel < 0 || channel > 255)
  ) {
    return null;
  }
  return `#${channels.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
};

export const ThemeColorPickerMessage = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: { escape: Schema.Boolean },
  MovedColor: { color: Schema.String },
  PickedColor: { color: Schema.String },
  UpdatedHex: { text: Schema.String },
  /** Enter or a blur settles the hex field: shorthand `#rgb` applies then, as apps/web. */
  SettledHex: { enter: Schema.Boolean },
  UpdatedRgb: { text: Schema.String },
  BlurredText: {},
});

export const ThemeColorPickerEvents = UiSchema.TaggedEnum({
  ChangedColor: { value: Schema.String },
});

const Model = Schema.Struct({
  open: Schema.Boolean,
  /** The colour as the popover opened, which Escape restores. */
  start: Schema.String,
  /** The fields' text while typed in; null shows the colour. */
  hexDraft: Schema.NullOr(Schema.String),
  rgbDraft: Schema.NullOr(Schema.String),
});

const TEXT_LABEL = "px-1 text-3xs font-semibold uppercase tracking-widest text-muted-foreground";
const TEXT_FRAME =
  "flex min-w-0 items-center gap-2 rounded-lg border border-input bg-background px-2 focus-within:border-ring";
const TEXT_INPUT =
  "h-8 min-w-0 flex-1 bg-transparent font-mono text-xs text-foreground outline-none";

export const ThemeColorPicker = Html.component({
  name: "ThemeColorPicker",
  props: Schema.Struct({
    /** The role's name, such as "Background". */
    label: Schema.String,
    /** The theme's colour for the role, in any form the theme file allows. */
    value: Schema.String,
    /** Unique on the page, such as `theme-color-canvas`. */
    id: Schema.String,
  }),
  model: Model,
  message: ThemeColorPickerMessage,
  events: ThemeColorPickerEvents,
  reads: { i18n: I18n },
  restore: false,
}).make({
  init: () => ({ open: false, start: "", hexDraft: null, rgbDraft: null }),
  update: {
    RequestedOpen: ($) =>
      $.evolve({ open: true, start: $.props.value, hexDraft: null, rgbDraft: null }),
    RequestedClose: ($, { escape }) => {
      const closed = $.evolve({ open: false, hexDraft: null, rgbDraft: null });
      return escape && $.model.start !== "" && $.model.start !== $.props.value
        ? closed.emit(ThemeColorPickerEvents.ChangedColor({ value: $.model.start }))
        : closed;
    },
    MovedColor: ($, { color }) =>
      $.evolve({ hexDraft: null, rgbDraft: null }).emit(
        ThemeColorPickerEvents.ChangedColor({ value: color + alphaSuffix($.props.value) }),
      ),
    PickedColor: ($, { color }) =>
      $.evolve({ hexDraft: null, rgbDraft: null }).emit(
        ThemeColorPickerEvents.ChangedColor({ value: color + alphaSuffix($.props.value) }),
      ),
    UpdatedHex: ($, { text }) => {
      const next = $.evolve({ hexDraft: text, rgbDraft: null });
      const color = typedHexColor(text);
      return color === null
        ? next
        : next.emit(
            ThemeColorPickerEvents.ChangedColor({ value: color + alphaSuffix($.props.value) }),
          );
    },
    // Shorthand is usually a longer hex mid-typing, so it waits for Enter or a blur.
    SettledHex: ($, { enter }) => {
      const draft = $.model.hexDraft;
      const color = draft === null ? null : shortHexColor(draft);
      // Enter leaves text that is no colour to keep editing.
      if (enter && color === null && (draft === null || typedHexColor(draft) === null)) return $;
      const settled = $.evolve({ hexDraft: null, rgbDraft: null });
      return color === null
        ? settled
        : settled.emit(
            ThemeColorPickerEvents.ChangedColor({ value: color + alphaSuffix($.props.value) }),
          );
    },
    UpdatedRgb: ($, { text }) => {
      const color = rgbToHex(text);
      const next = $.evolve({ rgbDraft: text, hexDraft: null });
      return color === null
        ? next
        : next.emit(
            ThemeColorPickerEvents.ChangedColor({ value: color + alphaSuffix($.props.value) }),
          );
    },
    BlurredText: ($) => $.evolve({ hexDraft: null, rgbDraft: null }),
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const { label, id } = h.props;
    const current = normalizePickerColor(h.props.value);
    return Popover.Root(h, {
      key: "theme-color",
      props: { open: model.open, side: "bottom", align: "end", sideOffset: 10 },
      onEmit: (event) =>
        event._tag === "RequestedOpen"
          ? model.open
            ? undefined
            : ThemeColorPickerMessage.RequestedOpen()
          : event._tag === "RequestedClose"
            ? ThemeColorPickerMessage.RequestedClose({ escape: event.reason === "escape-key" })
            : undefined,
      view: (popover) =>
        h.span.class("contents").children(
          popover
            .trigger({ element: h.button })
            .attr("type", "button")
            .attr("aria-label", m(msg`Choose ${{ label }} color`))
            .attr("title", m(msg`Choose ${{ label }} color`))
            .class(
              "relative flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full border border-foreground/30 transition-transform hover:scale-105 focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-ring",
            )
            .children(
              h.span
                .class("absolute inset-0 rounded-full shadow-sm")
                .style({ backgroundColor: h.props.value }),
            ),
          Popover.Content(h, popover, {
            padding: "none",
            popupClass: "w-72",
            // Part of the theme editor, which Inspect and the usage spotlight leave alone.
            popupAttributes: { "data-theme-editor-panel": "" },
            children: [
              h.div
                .class("flex items-center justify-between border-b border-border/70 px-4 py-3")
                .children(
                  h.div
                    .class("min-w-0")
                    .children(
                      h.p.class("truncate text-xs font-semibold text-foreground").children(label),
                      h.p
                        .class("text-2xs text-muted-foreground")
                        .children(m(msg("Choose a color"))),
                    ),
                  h.span
                    .class("size-7 shrink-0 rounded-full shadow-sm")
                    .style({ backgroundColor: current }),
                ),
              h.div.class("grid gap-3 px-3 pt-3 pb-3").children(
                ColorPicker(h, {
                  key: "picker",
                  props: { label, value: current, id: `${id}-picker` },
                  onEmit: (event) =>
                    event._tag === "MovedColor"
                      ? ThemeColorPickerMessage.MovedColor({ color: event.color })
                      : ThemeColorPickerMessage.PickedColor({ color: event.color }),
                }),
                h.div.class("grid grid-cols-[1fr_1.2fr] gap-2").children(
                  h.label.class("grid min-w-0 gap-1").children(
                    h.span.class(TEXT_LABEL).children("HEX"),
                    h.span.class(TEXT_FRAME).children(
                      h.span
                        .class("size-3.5 shrink-0 rounded-full")
                        .style({ backgroundColor: current }),
                      h.input
                        .attr("aria-label", m(msg`${{ label }} picker hex value`))
                        .attr("spellcheck", "false")
                        .class(TEXT_INPUT)
                        .value(model.hexDraft ?? current)
                        .on("input", ({ value }) =>
                          ThemeColorPickerMessage.UpdatedHex({ text: value }),
                        )
                        .on("keydown", ({ key, composing }) =>
                          key === "Enter" && !composing
                            ? ThemeColorPickerMessage.SettledHex({ enter: true })
                            : undefined,
                        )
                        .on("blur", () => ThemeColorPickerMessage.SettledHex({ enter: false })),
                    ),
                  ),
                  h.label.class("grid min-w-0 gap-1").children(
                    h.span.class(TEXT_LABEL).children("RGB"),
                    h.span.class(TEXT_FRAME).children(
                      h.input
                        .attr("aria-label", m(msg`${{ label }} picker RGB value`))
                        .attr("spellcheck", "false")
                        .class(TEXT_INPUT)
                        .value(model.rgbDraft ?? rgbText(current))
                        .on("input", ({ value }) =>
                          ThemeColorPickerMessage.UpdatedRgb({ text: value }),
                        )
                        .on("blur", () => ThemeColorPickerMessage.BlurredText()),
                    ),
                  ),
                ),
              ),
            ],
          }),
        ),
    });
  },
});
