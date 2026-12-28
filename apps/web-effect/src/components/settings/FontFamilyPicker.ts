import { foldSearchText } from "@t3tools/shared/path";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { Check, ChevronDown } from "lucide";

import { isMonospaceFamily } from "../../domain/settings/CoreAppearance.ts";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { LiveInstalledFonts } from "../../queries/LiveInstalledFonts.ts";
import { Combobox, inputClass, LucideIcon, VirtualList } from "../../ui/index.ts";
import { PICKER_HIGHLIGHTED_FORCED_COLORS } from "../../ui/internal.ts";

// apps/web FontFamilyPicker: the installed families to pick from, once the browser lists them,
// with the default font first under its displayed name.

const DEFAULT_FONT_VALUE = "__default__";
const ROW_HEIGHT = 30;

const FontFamilyPickerMessage = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
  UpdatedQuery: { value: Schema.String },
  Highlighted: { index: Schema.Number },
  Picked: { value: Schema.String },
});

export const FontFamilyPickerEvents = UiSchema.TaggedEnum({
  /** The family to save; empty for the default. */
  Picked: { family: Schema.String },
  /** A family the code or terminal can't use, which apps/web refuses with a toast. */
  RefusedNotMonospace: { family: Schema.String },
});

/** The families `query` finds: the default when its name or "default" matches, then the rest. */
export function fontPickerItems(
  families: ReadonlyArray<string>,
  query: string,
  defaultFamily: string,
  defaultLabel: string,
): ReadonlyArray<string> {
  const needle = foldSearchText(query.trim());
  const matches = (family: string) =>
    needle.length === 0 || foldSearchText(family).includes(needle);
  return [
    ...(matches(defaultFamily) || matches(defaultLabel) ? [DEFAULT_FONT_VALUE] : []),
    ...families.filter(matches),
  ];
}

export const FontFamilyPicker = Html.component({
  name: "FontFamilyPicker",
  props: Schema.Struct({
    label: Schema.String,
    defaultFamily: Schema.String,
    selectedFamily: Schema.String,
    requireMonospace: Schema.Boolean,
    /** The text field it replaces had focus, so it opens as the list arrives. */
    initialOpen: Schema.Boolean,
  }),
  model: Schema.Struct({
    open: Schema.Boolean,
    query: Schema.String,
    highlighted: Schema.Number,
  }),
  message: FontFamilyPickerMessage,
  events: FontFamilyPickerEvents,
  reads: { i18n: I18n },
  queries: { fonts: { query: LiveInstalledFonts, args: () => ({}) } },
})
  .make({
    init: ({ props }) => ({ open: props.initialOpen, query: "", highlighted: -1 }),
    update: {
      RequestedOpen: ($) => $.evolve({ open: true, query: "", highlighted: -1 }),
      RequestedClose: ($) => $.evolve({ open: false }),
      UpdatedQuery: ($, { value }) => $.evolve({ query: value, highlighted: -1 }),
      Highlighted: ($, { index }) => $.evolve({ highlighted: index }),
      Picked: ($, { value }) => {
        const closed = $.evolve({ open: false });
        if (value === DEFAULT_FONT_VALUE) {
          return closed.emit(FontFamilyPickerEvents.Picked({ family: "" }));
        }
        return $.props.requireMonospace && !isMonospaceFamily(value)
          ? closed.emit(FontFamilyPickerEvents.RefusedNotMonospace({ family: value }))
          : closed.emit(FontFamilyPickerEvents.Picked({ family: value }));
      },
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const fonts = Option.getOrNull(AsyncResult.value(h.queries.fonts));
      const families = fonts?.status === "granted" ? fonts.families : [];
      const defaultLabel = m(msg({ context: "marks the default font" })`default`);
      const items = fontPickerItems(families, model.query, h.props.defaultFamily, defaultLabel);
      const selected =
        h.props.selectedFamily.length === 0 ? DEFAULT_FONT_VALUE : h.props.selectedFamily;
      const nameOf = (item: string) => (item === DEFAULT_FONT_VALUE ? h.props.defaultFamily : item);
      return Combobox.Root(h, {
        key: "font-family",
        props: {
          open: model.open,
          inputValue: model.query,
          items: items.map((item) => ({ value: item, label: nameOf(item) })),
          filteredItems: items.map((item) => ({ value: item, label: nameOf(item) })),
          filter: "none",
          value: selected,
          autoHighlight: true,
          inputInPopup: true,
          virtualized: true,
        },
        onEmit: (event) => {
          switch (event._tag) {
            case "RequestedOpen":
              return FontFamilyPickerMessage.RequestedOpen();
            case "RequestedClose":
              return FontFamilyPickerMessage.RequestedClose();
            case "Picked":
              return typeof event.value === "string"
                ? FontFamilyPickerMessage.Picked({ value: event.value })
                : undefined;
            case "RequestedInputValue":
              return FontFamilyPickerMessage.UpdatedQuery({ value: event.inputValue });
            case "Highlighted":
              return event.reason === "keyboard"
                ? FontFamilyPickerMessage.Highlighted({ index: event.index })
                : undefined;
            default:
              return undefined;
          }
        },
        view: (combobox) =>
          h.div.class("contents").children(
            combobox
              .trigger(
                h.button.class(
                  inputClass({ size: "sm" }),
                  "inline-flex w-full flex-1 cursor-pointer items-center justify-between gap-2 text-left sm:w-44 data-popup-open:border-ring",
                ),
              )
              .attr("aria-label", h.props.label)
              .children(
                h.span
                  .class("min-w-0 flex-1 truncate")
                  .children(h.props.selectedFamily || h.props.defaultFamily),
                LucideIcon(h, ChevronDown, { size: 12 }).attr("class", "shrink-0 opacity-70"),
              ),
            Combobox.Content(h, combobox, {
              empty: m(msg("No fonts found.")),
              resolve: m,
              before: h.div.class("border-b p-1").children(
                combobox.input(
                  h.input
                    .attr("type", "search")
                    .attr("placeholder", m(msg("Search fonts…")))
                    .class(
                      "h-8 w-72 max-w-full rounded-md bg-transparent px-2 text-sm outline-none placeholder:text-muted-foreground/72",
                    ),
                ),
              ),
              // As apps/web's virtualized list: only the families near the visible ones render,
              // so a thousand installed fonts load only a screenful of faces.
              children: [
                VirtualList.Root(h, {
                  key: "font-rows",
                  props: {
                    keys: [...items],
                    itemSize: ROW_HEIGHT,
                    initialCount: 10,
                    overscan: 6,
                    ...(model.highlighted >= 0
                      ? { keepRange: [model.highlighted, model.highlighted + 1] }
                      : {}),
                    scrollTo:
                      model.highlighted >= 0
                        ? {
                            target: VirtualList.ScrollTarget.Index({ index: model.highlighted }),
                            align: "nearest",
                            id: `highlight:${model.highlighted}`,
                          }
                        : {
                            target: VirtualList.ScrollTarget.Offset({ offset: 0 }),
                            id: `query:${model.query}`,
                          },
                  },
                  view: (virtualList) =>
                    VirtualList.Viewport(h, virtualList)
                      .class("max-h-72 w-72 max-w-full")
                      .children(
                        VirtualList.List(h, virtualList).children(
                          virtualList.items.map((index) => {
                            const item = items[index] ?? DEFAULT_FONT_VALUE;
                            const family = nameOf(item);
                            return virtualList.item({
                              element: combobox
                                .item({
                                  element: h.div
                                    .key(item)
                                    .class(
                                      "flex min-h-7.5 cursor-pointer select-none items-center justify-between gap-2 rounded-sm px-2 text-sm text-foreground outline-none data-highlighted:bg-accent data-highlighted:text-accent-foreground",
                                      PICKER_HIGHLIGHTED_FORCED_COLORS,
                                    ),
                                  value: item,
                                })
                                .children(
                                  h.span
                                    .class("min-w-0 truncate")
                                    .style({ fontFamily: family })
                                    .children(family),
                                  h.span
                                    .class("flex shrink-0 items-center gap-1.5")
                                    .children(
                                      item === DEFAULT_FONT_VALUE &&
                                        h.span
                                          .class("text-3xs text-muted-foreground/60")
                                          .children(defaultLabel),
                                      item === selected &&
                                        LucideIcon(h, Check, { size: 14 }).attr(
                                          "class",
                                          "size-3.5 text-muted-foreground",
                                        ),
                                    ),
                                ),
                              index,
                            });
                          }),
                        ),
                      ),
                }),
              ],
            }),
          ),
      });
    },
  })
  .pipe(Component.provide(LiveInstalledFonts.layer));
