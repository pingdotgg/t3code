import * as UiSchema from "effect/ui/UiSchema";
import { textDirection } from "@t3tools/shared/textDirection";
import * as Html from "effect/ui/html/Html";
import { ProjectIconColor, ProjectIconOverride } from "@t3tools/contracts/project";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import {
  Button,
  Dialog,
  Input,
  PlainButton,
  PROJECT_ICON_COLOR_CLASSES,
  PROJECT_ICON_SWATCH_CLASSES,
  ProjectIcon,
  SegmentedControl,
} from "../../ui/index.ts";
import { filterLucideIconNames, LucideIcon } from "./DataLucideIcons.ts";
import {
  draftMonogram,
  IconDraft,
  iconDraftFor,
  iconFromDraft,
  isValidProjectMonogram,
  firstEmoji,
  invalidCustomEmoji,
  PROJECT_EMOJIS,
  PROJECT_ICON_COLOR_LABELS,
  PROJECT_ICON_COLORS,
  projectBadge,
} from "./DataProjects.ts";

// apps/web's ProjectIconPickerDialog: an icon, emoji or monogram for the project.

/** apps/web shows its popular icons until a search, then every match. */
const POPULAR_ICON_COUNT = 24;

const PICKER_BUTTON =
  "flex aspect-square items-center justify-center rounded-md border border-transparent outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-pressed:border-border aria-pressed:bg-accent forced-colors:aria-pressed:outline-2 forced-colors:aria-pressed:outline-solid forced-colors:aria-pressed:-outline-offset-2 forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-dashed forced-colors:focus-visible:-outline-offset-2 forced-colors:aria-pressed:focus-visible:outline-4 forced-colors:aria-pressed:focus-visible:outline-double forced-colors:aria-pressed:focus-visible:-outline-offset-4";

const iconLabel = (name: string) =>
  name
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");

export const DataProjectIconPickerMessage = UiSchema.TaggedEnum({
  SelectedKind: { kind: Schema.Literals(["lucide", "emoji", "monogram"]) },
  UpdatedIconQuery: { value: Schema.String },
  PickedLucideIcon: { name: Schema.String },
  PickedEmoji: { emoji: Schema.String },
  /** Edit group embeds the picker in a form, which Enter in the search would submit. */
  PressedEnterInSearch: {},
  UpdatedCustomEmoji: { value: Schema.String },
  UpdatedLetters: { value: Schema.String },
  PickedColor: { color: ProjectIconColor },
  PressedSave: {},
  PressedCancel: {},
});
export type DataProjectIconPickerMessage = typeof DataProjectIconPickerMessage.Type;

export const DataProjectIconPickerEvents = UiSchema.TaggedEnum({
  Picked: { icon: ProjectIconOverride },
  Cancelled: {},
  /** An inline picker's draft changed: its icon, or null while the draft is not a valid one. */
  Changed: { icon: Schema.NullOr(ProjectIconOverride) },
});

const DataProjectIconPickerDef = Html.component({
  name: "DataProjectIconPicker",
  props: Schema.Struct({
    projectName: Schema.String,
    current: Schema.NullOr(ProjectIconOverride),
    /** A thread group's icon: the title names no project. */
    forGroup: Schema.optional(Schema.Boolean),
    /**
     * apps/web's ProjectIconPicker: the panes alone, inside another dialog, reporting each draft
     * change instead of saving.
     */
    inline: Schema.optional(Schema.Boolean),
  }),
  model: Schema.Struct({ draft: IconDraft }),
  message: DataProjectIconPickerMessage,
  reads: { i18n: I18n },
  events: DataProjectIconPickerEvents,
});

/** The draft changes; an inline picker reports the icon it now makes. */
const drafted = (change: (draft: IconDraft) => IconDraft) =>
  DataProjectIconPickerDef.update(($) => {
    const draft = change($.model.draft);
    const step = $.evolve({ draft });
    return $.props.inline === true
      ? step.emit(DataProjectIconPickerEvents.Changed({ icon: iconFromDraft(draft) }))
      : step;
  });

export const DataProjectIconPicker = DataProjectIconPickerDef.make({
  // The dialog mounts per open, so the draft starts from `current` each time.
  init: ($) => ({ draft: iconDraftFor($.props.projectName, $.props.current) }),
  update: {
    SelectedKind: ($, { kind }) => $.combine(drafted((draft) => ({ ...draft, kind }))),
    UpdatedIconQuery: ($, { value }) =>
      $.evolve({ draft: (draft) => ({ ...draft, query: value }) }),
    PickedLucideIcon: ($, { name }) => $.combine(drafted((draft) => ({ ...draft, name }))),
    PressedEnterInSearch: ($) => $.model,
    PickedEmoji: ($, { emoji }) =>
      $.combine(drafted((draft) => ({ ...draft, emoji, pickedEmoji: emoji, customEmoji: "" }))),
    UpdatedCustomEmoji: ($, { value }) => {
      const emoji = firstEmoji(value);
      return $.combine(
        drafted((draft) => ({
          ...draft,
          customEmoji: value,
          emoji: value.trim() ? (emoji ?? draft.emoji) : draft.pickedEmoji,
        })),
      );
    },
    UpdatedLetters: ($, { value }) => $.combine(drafted((draft) => ({ ...draft, letters: value }))),
    PickedColor: ($, { color }) => $.combine(drafted((draft) => ({ ...draft, color }))),
    PressedSave: ($) => {
      const icon = iconFromDraft($.model.draft);
      return icon === null ? $.model : $.emit(DataProjectIconPickerEvents.Picked({ icon }));
    },
    PressedCancel: ($) => $.emit(DataProjectIconPickerEvents.Cancelled()),
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const draft = model.draft;
    const monogram = draftMonogram(draft);
    const validMonogram = isValidProjectMonogram(monogram);
    const icons = filterLucideIconNames(draft.query);
    // apps/web's onEnter: Enter in the letters or custom emoji field saves, in the dialog only;
    // an inline picker's host decides what Enter does.
    const enterSaves = ({
      key,
      composing,
      repeat,
    }: {
      readonly key: string;
      readonly composing: boolean;
      readonly repeat: boolean;
    }) =>
      h.props.inline !== true && key === "Enter" && !composing && !repeat
        ? DataProjectIconPickerMessage.PressedSave()
        : undefined;
    const popular = draft.query.trim() === "";
    const matches = popular ? icons.slice(0, POPULAR_ICON_COUNT) : icons;
    // Without a search, the picked and saved icons stay in view even when they aren't popular.
    const saved = h.props.current?.kind === "lucide" ? h.props.current.name : null;
    const pinned = popular
      ? [...new Set([draft.name, saved])].filter(
          (name): name is string => name !== null && !matches.includes(name),
        )
      : [];
    const shown = [...pinned, ...matches];
    const canSave = iconFromDraft(draft) !== null;
    const colorPicker = h.div.children(
      h.div.class("mb-2 text-xs font-medium text-muted-foreground").children(m(msg("Color"))),
      h.div
        .attr("role", "group")
        .attr("aria-label", m(msg("Icon color")))
        .class("flex flex-wrap gap-1.5")
        .children(
          PROJECT_ICON_COLORS.map((color) =>
            PlainButton(h, { onPress: DataProjectIconPickerMessage.PickedColor({ color }) })
              .key(color)
              .attr("aria-label", m(PROJECT_ICON_COLOR_LABELS[color]))
              .attr("aria-pressed", draft.color === color ? "true" : "false")
              .class(
                "flex size-6 items-center justify-center rounded-full border outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                draft.color === color ? "border-foreground/64" : "border-transparent",
              )
              .children(h.span.class("size-4 rounded-full", PROJECT_ICON_SWATCH_CLASSES[color])),
          ),
        ),
    );
    const automatic = projectBadge({ title: h.props.projectName, projectIcon: null });
    const panes = [
      SegmentedControl(h, {
        key: "icon-kind",
        label: m(msg("Icon type")),
        value: draft.kind,
        options: [
          { value: "lucide", label: m(msg("Icons")) },
          { value: "emoji", label: m(msg("Emoji")) },
          { value: "monogram", label: m(msg("Monogram")) },
        ],
        onChange: (kind) => DataProjectIconPickerMessage.SelectedKind({ kind }),
      }),
      draft.kind !== "emoji" ? colorPicker : null,
      draft.kind === "lucide"
        ? [
            Input(h, {
              value: draft.query,
              onUpdate: (value) => DataProjectIconPickerMessage.UpdatedIconQuery({ value }),
            })
              .attr("type", "text")
              .attr("role", "searchbox")
              .attr("aria-label", m(msg("Search Lucide icons")))
              .attr("placeholder", m(msg("Search all Lucide icons")))
              .on(
                "keydown",
                ({ key, composing }) =>
                  key === "Enter" && !composing
                    ? DataProjectIconPickerMessage.PressedEnterInSearch()
                    : undefined,
                { preventDefault: true },
              ),
            h.div.class("h-64 overflow-y-auto").children(
              shown.length === 0
                ? h.p
                    .class("py-8 text-center text-sm text-muted-foreground")
                    .children(m(msg("No icons found.")))
                : h.div.class("grid grid-cols-8 gap-1 p-0.5 sm:grid-cols-10").children(
                    shown.map((name) =>
                      PlainButton(h, {
                        onPress: DataProjectIconPickerMessage.PickedLucideIcon({
                          name,
                        }),
                      })
                        .key(name)
                        .attr("aria-label", iconLabel(name))
                        .attr("aria-pressed", draft.name === name ? "true" : "false")
                        .class(PICKER_BUTTON, PROJECT_ICON_COLOR_CLASSES[draft.color])
                        .children(LucideIcon(h, name, 20)),
                    ),
                  ),
            ),
          ]
        : draft.kind === "monogram"
          ? h.div.class("flex items-center gap-4 py-2").children(
              ProjectIcon(h, {
                title: h.props.projectName,
                size: 48,
                icon: {
                  kind: "monogram",
                  text: validMonogram ? monogram : automatic.text,
                  color: draft.color,
                },
              }),
              h.div.class("flex-1 space-y-2").children(
                h.label
                  .attr("for", "project-monogram")
                  .class("text-sm font-medium")
                  .children(m(msg("Letters"))),
                Input(h, {
                  value: draft.letters,
                  invalid: !validMonogram,
                  onUpdate: (value) => DataProjectIconPickerMessage.UpdatedLetters({ value }),
                })
                  .attr("id", "project-monogram")
                  .attr("aria-describedby", "project-monogram-hint")
                  .attr("autocomplete", "off")
                  .on("keydown", enterSaves, { preventDefault: true }),
                h.p
                  .attr("id", "project-monogram-hint")
                  .class("text-xs text-muted-foreground")
                  .children(m(msg("One or two letters or numbers."))),
              ),
            )
          : [
              h.div.class("max-h-64 overflow-y-auto").children(
                h.div.class("grid grid-cols-8 gap-1 p-0.5 sm:grid-cols-10").children(
                  PROJECT_EMOJIS.map((option) =>
                    PlainButton(h, {
                      onPress: DataProjectIconPickerMessage.PickedEmoji({
                        emoji: option.emoji,
                      }),
                    })
                      .key(option.emoji)
                      .attr("aria-label", m(option.label))
                      .attr("aria-pressed", draft.emoji === option.emoji ? "true" : "false")
                      .class(PICKER_BUTTON, "text-xl")
                      .children(option.emoji),
                  ),
                ),
              ),
              h.div.children(
                h.div
                  .class("mb-2 text-xs font-medium text-muted-foreground")
                  .children(m(msg("Or paste any emoji"))),
                Input(h, {
                  value: draft.customEmoji,
                  invalid: invalidCustomEmoji(draft),
                  onUpdate: (value) => DataProjectIconPickerMessage.UpdatedCustomEmoji({ value }),
                })
                  .attr("aria-label", m(msg("Custom emoji")))
                  .attr("placeholder", m(msg("Paste an emoji")))
                  .on("keydown", enterSaves, { preventDefault: true }),
              ),
            ],
    ];
    if (h.props.inline === true) return h.div.class("space-y-4").children(...panes);
    const name = h.props.projectName;
    const previewIcon = iconFromDraft(draft) ?? {
      kind: "monogram" as const,
      text: automatic.text,
      color: draft.color,
    };
    // apps/web's ProjectIconPickerDialog preview: the icon as it will draw, beside the name.
    const preview =
      h.props.forGroup !== true &&
      h.div.class("flex items-center gap-3 rounded-xl border bg-muted/40 p-3").children(
        h.span
          .class(
            "flex size-11 shrink-0 items-center justify-center rounded-lg border bg-background",
          )
          .children(
            ProjectIcon(h, {
              title: name,
              icon: previewIcon,
              size: previewIcon.kind === "monogram" ? 32 : 24,
            }),
          ),
        h.div
          .class("min-w-0")
          .children(
            h.div
              .class("truncate text-sm font-medium")
              .attr("dir", textDirection(name))
              .children(name),
            h.div
              .class("truncate text-xs text-muted-foreground")
              .children(
                previewIcon.kind === "lucide"
                  ? iconLabel(previewIcon.name)
                  : previewIcon.kind === "emoji"
                    ? m(msg("Emoji"))
                    : m(msg("Monogram")),
              ),
          ),
      );
    return Dialog.Root(h, {
      key: "project-icon-picker",
      props: { open: true },
      onEmit: Dialog.events(h, { onClose: () => DataProjectIconPickerMessage.PressedCancel() }),
      view: (dialog) =>
        Dialog.Content(h, dialog, {
          resolve: m,
          children: [
            Dialog.Header(h).children(
              Dialog.Title(h, dialog).children(
                h.props.forGroup === true ? m(msg("Choose icon")) : m(msg("Choose project icon")),
              ),
              Dialog.Description(h, dialog).children(m(msg("Choose an icon, emoji, or monogram."))),
            ),
            Dialog.Panel(h)
              .class("flex min-h-0 flex-col")
              .children(preview, ...panes),
            Dialog.Footer(h).children(
              Button(h, {
                variant: "outline",
                onPress: DataProjectIconPickerMessage.PressedCancel(),
              }).children(m(msg("Cancel"))),
              Button(h, {
                disabled: !canSave,
                onPress: DataProjectIconPickerMessage.PressedSave(),
              }).children(m(msg("Save icon"))),
            ),
          ],
        }),
    });
  },
});
