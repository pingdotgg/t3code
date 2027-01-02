import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import { Plus, X } from "lucide";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import { shortHexColor, typedHexColor } from "@t3tools/client-runtime/hex-color";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { Button, ColorPicker, Input, LucideIcon, Popover } from "../../ui/index.ts";

// apps/web's ProviderAccentColorPicker (inline layout): a plus, or the colour once set, opening a
// popover with the colour plane, hue, a hex field, and "Add color" or "Clear color". A drag only
// previews, and saves once on release; key steps and a valid hex save at once.

const FALLBACK_ACCENT_COLOR = "#2563eb";

export const AccentColorPickerMessage = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
  MovedColor: { color: Schema.String },
  PickedColor: { color: Schema.String },
  UpdatedHex: { text: Schema.String },
  /** Enter or a blur settles the hex field: shorthand `#rgb` applies then, as apps/web. */
  SettledHex: { enter: Schema.Boolean },
  /** Escape closes the popover, and the blur that follows must not apply the draft. */
  EscapedHex: {},
  PressedAdd: {},
  PressedClear: {},
});

export const AccentColorPickerEvents = UiSchema.TaggedEnum({
  /** The colour to save; "" clears it. */
  CommittedColor: { value: Schema.String },
});

const Draft = Schema.Struct({
  color: Schema.String,
  /** The `value` it was picked against; once `value` moves, the draft is stale. */
  base: Schema.String,
  /** A drag not saved yet, which closing the popover saves. */
  previewing: Schema.Boolean,
});

const Model = Schema.Struct({
  open: Schema.Boolean,
  draft: Schema.NullOr(Draft),
  hexDraft: Schema.NullOr(Schema.String),
});
type Model = typeof Model.Type;

/** The colour on screen: a draft picked against the current `value`, else `value`. */
export const shownAccent = (model: Pick<Model, "draft">, value: string): string =>
  model.draft !== null && model.draft.base === value ? model.draft.color : value;

// Not deduplicated against `value`: it is stale while an earlier save is in flight, so returning
// to it must still be saved.
const commit = (value: string, color: string) => {
  const normalized = normalizeProviderAccentColor(color) ?? "";
  return {
    draft: { color: normalized, base: value, previewing: false },
    event: AccentColorPickerEvents.CommittedColor({ value: normalized }),
  };
};

export const AccentColorPicker = Html.component({
  name: "AccentColorPicker",
  props: Schema.Struct({
    /** The provider's name, for the trigger's label. */
    displayName: Schema.String,
    /** The saved accent colour, "" for none. */
    value: Schema.String,
    /** Unique on the page. */
    id: Schema.String,
  }),
  model: Model,
  message: AccentColorPickerMessage,
  events: AccentColorPickerEvents,
  reads: { i18n: I18n },
  restore: false,
}).make({
  init: () => ({ open: false, draft: null, hexDraft: null }),
  update: {
    RequestedOpen: ($) => $.evolve({ open: true, hexDraft: null }),
    RequestedClose: ($) => {
      const draft = $.model.draft;
      if (draft === null || !draft.previewing || draft.base !== $.props.value) {
        return $.evolve({ open: false, hexDraft: null });
      }
      const saved = commit($.props.value, draft.color);
      return $.evolve({ open: false, hexDraft: null, draft: saved.draft }).emit(saved.event);
    },
    MovedColor: ($, { color }) =>
      $.evolve({
        hexDraft: null,
        draft: {
          color: normalizeProviderAccentColor(color) ?? "",
          base: $.props.value,
          previewing: true,
        },
      }),
    PickedColor: ($, { color }) => {
      const saved = commit($.props.value, color);
      return $.evolve({ hexDraft: null, draft: saved.draft }).emit(saved.event);
    },
    UpdatedHex: ($, { text }) => {
      const color = typedHexColor(text);
      if (color === null) return $.evolve({ hexDraft: text });
      const saved = commit($.props.value, color);
      return $.evolve({ hexDraft: text, draft: saved.draft }).emit(saved.event);
    },
    // Shorthand is usually a longer hex mid-typing, so it waits for Enter, a blur or Add color.
    SettledHex: ($, { enter }) => {
      const draft = $.model.hexDraft;
      const color = draft === null ? null : shortHexColor(draft);
      // Enter leaves text that is no colour to keep editing.
      if (enter && color === null && (draft === null || typedHexColor(draft) === null)) return $;
      if (color === null) return $.evolve({ hexDraft: null });
      const saved = commit($.props.value, color);
      return $.evolve({ hexDraft: null, draft: saved.draft }).emit(saved.event);
    },
    EscapedHex: ($) => $.evolve({ hexDraft: null }),
    PressedAdd: ($) => {
      const short = $.model.hexDraft === null ? null : shortHexColor($.model.hexDraft);
      const saved = commit(
        $.props.value,
        short ??
          normalizeProviderAccentColor(shownAccent($.model, $.props.value)) ??
          FALLBACK_ACCENT_COLOR,
      );
      return $.evolve({ open: false, hexDraft: null, draft: saved.draft }).emit(saved.event);
    },
    PressedClear: ($) => {
      const saved = commit($.props.value, "");
      return $.evolve({ open: false, hexDraft: null, draft: saved.draft }).emit(saved.event);
    },
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const provider = h.props.displayName;
    const normalized = normalizeProviderAccentColor(shownAccent(model, h.props.value)) ?? null;
    const pickerValue = normalized ?? FALLBACK_ACCENT_COLOR;
    return Popover.Root(h, {
      key: "accent-color",
      props: { open: model.open, side: "bottom", align: "start", sideOffset: 6 },
      onEmit: (event) =>
        event._tag === "RequestedOpen"
          ? model.open
            ? undefined
            : AccentColorPickerMessage.RequestedOpen()
          : event._tag === "RequestedClose"
            ? AccentColorPickerMessage.RequestedClose()
            : undefined,
      view: (popover) =>
        h.span.class("contents").children(
          Button(h, {
            size: "icon-sm",
            variant: "ghost-muted",
            element: popover.trigger({ element: h.button }),
          })
            .attr("type", "button")
            .attr(
              "aria-label",
              normalized
                ? m(msg`Change accent color for ${{ provider }}`)
                : m(msg`Add accent color for ${{ provider }}`),
            )
            .style({ backgroundColor: normalized ?? undefined })
            .children(
              ...(normalized
                ? [
                    h.span.class("sr-only").children(m(msg("Change accent color"))),
                    h.span
                      .attr("aria-hidden", "true")
                      .class(
                        "absolute inset-1 hidden rounded-sm forced-color-adjust-none forced-colors:block",
                      )
                      .style({ backgroundColor: normalized }),
                  ]
                : [LucideIcon(h, Plus, { size: 16 })]),
            ),
          Popover.Content(h, popover, {
            padding: "none",
            children: [
              h.div.class("w-56 bg-popover").children(
                ColorPicker(h, {
                  key: "picker",
                  props: {
                    label: m(msg("Accent color")),
                    value: pickerValue,
                    id: `${h.props.id}-picker`,
                    variant: "edge",
                  },
                  onEmit: (event) =>
                    event._tag === "MovedColor"
                      ? AccentColorPickerMessage.MovedColor({ color: event.color })
                      : AccentColorPickerMessage.PickedColor({ color: event.color }),
                }),
                h.div.class("grid gap-3 p-3").children(
                  Input(h, {
                    value: model.hexDraft ?? pickerValue,
                    size: "compact",
                    monospace: true,
                    onUpdate: (text) => AccentColorPickerMessage.UpdatedHex({ text }),
                  })
                    .attr("aria-label", m(msg("Custom hex accent color")))
                    .attr("spellcheck", "false")
                    .on("keydown", ({ key, composing }) =>
                      composing
                        ? undefined
                        : key === "Escape"
                          ? AccentColorPickerMessage.EscapedHex()
                          : key === "Enter"
                            ? AccentColorPickerMessage.SettledHex({ enter: true })
                            : undefined,
                    )
                    .on("blur", () => AccentColorPickerMessage.SettledHex({ enter: false })),
                  normalized
                    ? null
                    : Button(h, {
                        size: "compact",
                        onPress: AccentColorPickerMessage.PressedAdd(),
                      })
                        // Blurring the field applies shorthand, which would remove this button
                        // mid-click.
                        .on("mousedown", () => undefined, { preventDefault: "always" })
                        .children(m(msg("Add color"))),
                ),
              ),
              normalized
                ? h.div.class("border-t border-border/60 p-1").children(
                    Button(h, {
                      size: "compact",
                      variant: "ghost-muted",
                      onPress: AccentColorPickerMessage.PressedClear(),
                    })
                      .class("w-full justify-start")
                      .children(LucideIcon(h, X, { size: 14 }), m(msg("Clear color"))),
                  )
                : null,
            ],
          }),
        ),
    });
  },
});
