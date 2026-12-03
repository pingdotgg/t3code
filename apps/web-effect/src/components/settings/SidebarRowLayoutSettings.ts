import {
  DEFAULT_SIDEBAR_ROW_LAYOUT,
  SIDEBAR_ROW_ITEMS,
  findSidebarRowToken,
  insertSidebarRowSpacer,
  isDefaultSidebarRowLayout,
  moveSidebarRowToken,
  resolveSidebarRowLayout,
  setSidebarRowLineKept,
  setSidebarRowTokenForm,
  sidebarRowItemForms,
  storedSidebarRowLayout,
  type SidebarRowItemForm,
  type SidebarRowItemId,
  type SidebarRowLayout,
  type SidebarRowLine,
  type SidebarRowToken,
} from "@t3tools/client-runtime/thread-row-layout";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Component, Mount, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import type { Marked } from "@t3tools/client-runtime/errors";
import {
  Bot,
  CircleDot,
  Clock,
  Cpu,
  Folder,
  GitBranch,
  GripVertical,
  Laptop,
  SquareDashed,
  Terminal,
  Type,
} from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { Button, Dialog, LucideIcon, Menu, RadioGroup, Settings } from "../../ui/index.ts";
import { Icons } from "../Icons.ts";
import { CardLines } from "../sidebar/SidebarRows.ts";
import { PR_BADGE_ICONS } from "../sidebar/sidebarLinkedItems.ts";
import { shortAge, type SidebarProject, type SidebarThread } from "../sidebar/sidebarLogic.ts";
import { pullRequestStatePresentation } from "../sidebar/sidebarPullRequestBadge.ts";
import { settingTitle } from "./CoreSettingsSearch.ts";

// Port of apps/web's SidebarRowLayoutRow: the "Customize" dialog that arranges what sidebar
// thread cards show. Native drag and drop moves items; arrow keys on a focused item move it too.

const LINES = ["top", "middle", "bottom", "hidden"] as const;
const SidebarRowLineSchema = Schema.Literals(LINES);
const ITEM_DRAG_TYPE = "application/x-t3-sidebar-row-item";

const StoredLayout = Schema.Record(Schema.String, Schema.Array(Schema.String));

export const SidebarRowLayoutProps = Schema.Struct({
  /** The `sidebarRowLayout` client setting as stored. */
  stored: StoredLayout,
  environmentLabel: Schema.NullOr(Schema.String),
  /** The provider driver whose logo the preview shows. */
  driver: Schema.NullOr(Schema.String),
  dark: Schema.Boolean,
});

export type SidebarRowLayoutProps = typeof SidebarRowLayoutProps.Type;

export const SidebarRowLayoutMessage = UiSchema.TaggedEnum({
  PressedCustomize: {},
  PressedDone: {},
  PressedReset: {},
  PressedResetInDialog: {},
  PressedAddSpacer: {},
  PressedChipKey: { key: Schema.String, arrow: Schema.String },
  StartedDrag: { key: Schema.String },
  EndedDrag: {},
  EnteredLine: { line: SidebarRowLineSchema },
  LeftLine: { line: SidebarRowLineSchema },
  DroppedOnLine: { line: SidebarRowLineSchema, dragged: Schema.String },
  DroppedOnChip: { target: Schema.String, dragged: Schema.String, after: Schema.Boolean },
  OpenedFormMenu: { key: Schema.NullOr(Schema.String) },
  PickedForm: { key: Schema.String, form: Schema.String },
  PickedRowHeight: { same: Schema.Boolean },
});
export type SidebarRowLayoutMessage = typeof SidebarRowLayoutMessage.Type;

export const SidebarRowLayoutEvents = UiSchema.TaggedEnum({
  SavedLayout: { layout: StoredLayout },
});

const Model = Schema.Struct({
  open: Schema.Boolean,
  /** When the dialog opened; the sample threads' ages count from it. */
  openedAt: Schema.Number,
  formMenu: Schema.NullOr(Schema.String),
  dragging: Schema.NullOr(Schema.String),
  overLine: Schema.NullOr(SidebarRowLineSchema),
  announcement: Schema.String,
  /** The item a key moved, focused again where it lands. */
  focusKey: Schema.NullOr(Schema.String),
});

type H = Html.H<SidebarRowLayoutMessage>;

const DoneButton = Html.ref("SidebarRowLayoutDone", "button");

// A moved item mounts again in its new place, so it takes focus back as it mounts.
export const FocusOnMount = Mount.make("SidebarRowLayoutFocus", { args: {} }, (node: HTMLElement) =>
  Effect.sync(() => node.focus({ preventScroll: true })).pipe(Effect.as(Component.noop)),
);

const itemLabel = (m: M, id: SidebarRowItemId) =>
  m(SIDEBAR_ROW_ITEMS.find((item) => item.id === id)?.label ?? SIDEBAR_ROW_ITEMS[0].label);

const formLabel = (m: M, form: SidebarRowItemForm) =>
  form === "compact"
    ? m(msg("Icon only"))
    : form === "wide"
      ? m(msg("Icon and name"))
      : form === "truncate"
        ? m(msg({ context: "thread title stays on one line" })`One line`)
        : m(msg({ context: "thread title may wrap" })`Wrap to two lines`);

const lineLabel = (m: M, line: SidebarRowLine) =>
  line === "top"
    ? m(msg({ context: "sidebar row line" })`Top`)
    : line === "middle"
      ? m(msg({ context: "sidebar row line" })`Middle`)
      : line === "bottom"
        ? m(msg({ context: "sidebar row line" })`Bottom`)
        : m(msg({ context: "sidebar row items that are not shown" })`Hidden`);

const save = (layout: SidebarRowLayout) =>
  SidebarRowLayoutEvents.SavedLayout({ layout: storedSidebarRowLayout(layout) });

/** Where an arrow key moves the item, as apps/web's editor: across its line, or to the next one. */
function keyTarget(
  layout: SidebarRowLayout,
  found: { line: SidebarRowLine; index: number; token: SidebarRowToken },
  arrow: string,
): { line: SidebarRowLine; index: number } | null {
  if (arrow === "ArrowLeft") {
    return found.index > 0 ? { line: found.line, index: found.index - 1 } : null;
  }
  if (arrow === "ArrowRight") {
    return found.index < layout[found.line].length - 1
      ? { line: found.line, index: found.index + 1 }
      : null;
  }
  const line = LINES[LINES.indexOf(found.line) + (arrow === "ArrowUp" ? -1 : 1)];
  if (!line || (line === "hidden" && found.token.id === "title")) return null;
  return { line, index: Math.min(found.index, layout[line].length) };
}

export const SidebarRowLayoutSettings = Html.component({
  name: "SidebarRowLayoutSettings",
  props: SidebarRowLayoutProps,
  model: Model,
  message: SidebarRowLayoutMessage,
  events: SidebarRowLayoutEvents,
  reads: { i18n: I18n },
  restore: (model) => ({ ...model, dragging: null, overLine: null, formMenu: null }),
}).make({
  init: ($) =>
    $.set({
      open: false,
      openedAt: 0,
      formMenu: null,
      dragging: null,
      overLine: null,
      announcement: "",
      focusKey: null,
    }),
  update: {
    PressedCustomize: ($) =>
      $.evolve({ open: true, openedAt: Date.now(), announcement: "", focusKey: null }),
    PressedDone: ($) => $.evolve({ open: false, formMenu: null, dragging: null, overLine: null }),
    PressedReset: ($) => $.emit(save(DEFAULT_SIDEBAR_ROW_LAYOUT)),
    // Reset disables itself, which would drop focus out of the dialog.
    PressedResetInDialog: ($) =>
      $.evolve({ focusKey: null })
        .emit(save(DEFAULT_SIDEBAR_ROW_LAYOUT))
        .run(HtmlCommand.focus(DoneButton, () => Component.noop)),
    PressedAddSpacer: ($) =>
      $.emit(
        save(
          insertSidebarRowSpacer(
            resolveSidebarRowLayout($.props.stored),
            "bottom",
            Number.POSITIVE_INFINITY,
          ).layout,
        ),
      ),
    PressedChipKey: ($, { key, arrow }) => {
      const layout = resolveSidebarRowLayout($.props.stored);
      const found = findSidebarRowToken(layout, key);
      if (!found) return $;
      const target = keyTarget(layout, found, arrow);
      if (target === null) return $;
      const m = messagesFor($.reads.i18n.locale);
      const next = moveSidebarRowToken(layout, key, target.line, target.index);
      const item = itemLabel(m, found.token.id);
      // Saving renumbers spacers by position, so focus goes to the token saved at that place.
      const saved = resolveSidebarRowLayout(storedSidebarRowLayout(next));
      const moved = findSidebarRowToken(next, key);
      if (moved === null) {
        // A spacer moved to Hidden is removed, so focus goes to what now sits in its place.
        const line = saved[found.line];
        return $.evolve({
          focusKey: (line[found.index] ?? line[found.index - 1])?.key ?? null,
          announcement: m(msg`Removed ${{ item }}.`),
        }).emit(save(next));
      }
      return $.evolve({
        focusKey: saved[moved.line][moved.index]?.key ?? key,
        announcement: m(
          msg`${{ item }} moved to ${{ line: lineLabel(m, target.line) }}, position ${{ position: moved.index + 1 }} of ${{ count: next[target.line].length }}.`,
        ),
      }).emit(save(next));
    },
    StartedDrag: ($, { key }) => $.evolve({ dragging: key, focusKey: null }),
    EndedDrag: ($) => $.evolve({ dragging: null, overLine: null }),
    EnteredLine: ($, { line }) => $.evolve({ overLine: line }),
    LeftLine: ($, { line }) => ($.model.overLine === line ? $.evolve({ overLine: null }) : $),
    DroppedOnLine: ($, { line, dragged }) => {
      const layout = resolveSidebarRowLayout($.props.stored);
      const next = moveSidebarRowToken(layout, dragged, line, Number.POSITIVE_INFINITY);
      return $.evolve({ dragging: null, overLine: null }).emit(save(next));
    },
    DroppedOnChip: ($, { target, dragged, after }) => {
      const done = $.evolve({ dragging: null, overLine: null });
      if (target === dragged) return done;
      const layout = resolveSidebarRowLayout($.props.stored);
      const found = findSidebarRowToken(layout, target);
      if (!found) return done;
      // The index skips the dragged item, since a move takes it out first.
      const others = layout[found.line].filter((token) => token.key !== dragged);
      const index = others.findIndex((token) => token.key === target) + (after ? 1 : 0);
      return done.emit(save(moveSidebarRowToken(layout, dragged, found.line, index)));
    },
    OpenedFormMenu: ($, { key }) => $.evolve({ formMenu: key }),
    PickedForm: ($, { key, form }) => {
      const layout = resolveSidebarRowLayout($.props.stored);
      const found = findSidebarRowToken(layout, key);
      const picked = found
        ? sidebarRowItemForms(found.token.id).find((candidate) => candidate === form)
        : undefined;
      if (picked === undefined) return $.evolve({ formMenu: null });
      return $.evolve({ formMenu: null }).emit(save(setSidebarRowTokenForm(layout, key, picked)));
    },
    PickedRowHeight: ($, { same }) => {
      const layout = resolveSidebarRowLayout($.props.stored);
      return $.emit(
        save(setSidebarRowLineKept(setSidebarRowLineKept(layout, "middle", same), "bottom", same)),
      );
    },
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const layout = resolveSidebarRowLayout(h.props.stored);
    const isDefault = isDefaultSidebarRowLayout(layout);
    return Settings.Row(h, {
      id: "sidebar-row-layout",
      title: settingTitle("sidebar-row-layout", m),
      description: m(msg("Choose what sidebar thread cards show, and where.")),
      reset: isDefault
        ? null
        : Settings.ResetButton(h, {
            label: m(msg("Reset sidebar thread rows to default")),
            onPress: SidebarRowLayoutMessage.PressedReset(),
            resolve: m,
          }),
      control: Button(h, {
        variant: "outline",
        size: "sm",
        onPress: SidebarRowLayoutMessage.PressedCustomize(),
      })
        .class("w-full sm:w-40")
        .children(m(msg("Customize"))),
      children: model.open ? [EditorDialog(h, m, h.props, model, layout, isDefault)] : [],
    });
  },
});

function EditorDialog(
  h: H,
  m: M,
  props: SidebarRowLayoutProps,
  model: typeof Model.Type,
  layout: SidebarRowLayout,
  isDefault: boolean,
) {
  return Dialog.Root(h, {
    key: "sidebar-row-layout",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => SidebarRowLayoutMessage.PressedDone() }),
    view: (parts) =>
      Dialog.Content(h, parts, {
        size: "3xl",
        resolve: m,
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, parts).children(m(msg("Sidebar thread rows"))),
            Dialog.Description(h, parts).children(
              m(msg("Choose what each thread row shows, and where.")),
            ),
          ),
          Dialog.Panel(h).children(
            h.div.class("flex flex-col gap-5").children(
              h.div.attr("aria-live", "polite").class("sr-only").children(model.announcement),
              h.section.class("flex flex-col gap-2").children(Preview(h, m, props, model, layout)),
              h.section.class("flex flex-col gap-2").children(
                h.div.class("flex items-center justify-between gap-2").children(
                  h.span
                    .class("text-xs text-muted-foreground")
                    .children(m(msg("Layout · drag items to move them"))),
                  Button(h, {
                    variant: "ghost-muted",
                    size: "xs",
                    onPress: SidebarRowLayoutMessage.PressedAddSpacer(),
                  }).children(
                    Icons.plus(h, 14),
                    m(msg({ context: "flexible empty space in a layout" })`Spacer`),
                  ),
                ),
                h.div
                  .class("flex flex-col gap-1.5")
                  .children(LINES.map((line) => Lane(h, m, model, layout, line))),
              ),
              h.p
                .class("-mt-3 text-xs text-muted-foreground")
                .children(
                  m(
                    msg(
                      "A thread's status, such as Working or Done, shows in place of its time. With the time hidden, the status stays at the end of the top line.",
                    ),
                  ),
                ),
              RowHeightChoice(h, m, layout),
            ),
          ),
          Dialog.Footer(h, { variant: "bare" }).children(
            Button(h, {
              variant: "ghost",
              disabled: isDefault,
              onPress: SidebarRowLayoutMessage.PressedResetInDialog(),
            }).children(m(msg("Reset"))),
            Button(h, { onPress: SidebarRowLayoutMessage.PressedDone() })
              .ref(DoneButton)
              .children(m(msg("Done"))),
          ),
        ],
      }),
  });
}

function Lane(
  h: H,
  m: M,
  model: typeof Model.Type,
  layout: SidebarRowLayout,
  line: SidebarRowLine,
) {
  const hidden = line === "hidden";
  const tokens = layout[line];
  const draggedId =
    model.dragging === null ? undefined : findSidebarRowToken(layout, model.dragging)?.token.id;
  const refuses = hidden && draggedId === "title";
  const label = lineLabel(m, line);
  const lane = h.div
    .key(line)
    .attr("data-layout-line", line)
    .attr("role", "group")
    .attr("aria-label", label)
    .class(
      "flex min-h-11 items-center gap-3 rounded-lg px-3 py-1.5",
      hidden ? "border border-dashed border-border" : "bg-muted/50",
      model.overLine === line && !refuses ? "bg-accent/50 ring-1 ring-ring/50 ring-inset" : "",
      refuses ? "opacity-50" : "",
    )
    .children(
      h.span.class("w-14 shrink-0 text-xs text-muted-foreground").children(label),
      h.div.class("flex min-w-0 flex-1 flex-wrap items-center gap-1.5").children(
        tokens.map((token, index) => Chip(h, m, model, token, line, index)),
        hidden && tokens.length === 0
          ? h.span
              .class("text-xs text-muted-foreground/70")
              .children(m(msg("Drop an item here to hide it.")))
          : null,
      ),
    );
  // The title cannot be hidden, so Hidden stops taking drops while it is dragged.
  return refuses
    ? lane
    : lane
        .dropTarget({ accepts: [ITEM_DRAG_TYPE], dropEffect: "move" })
        .on("drop", ({ data }) => {
          const dragged = data[ITEM_DRAG_TYPE];
          return dragged ? SidebarRowLayoutMessage.DroppedOnLine({ line, dragged }) : undefined;
        })
        .on("dragenter", SidebarRowLayoutMessage.EnteredLine({ line }))
        .on("dragleave", SidebarRowLayoutMessage.LeftLine({ line }));
}

const ITEM_ICONS: Record<Exclude<SidebarRowItemId, "spacer">, Parameters<typeof LucideIcon>[1]> = {
  title: Type,
  projectIcon: SquareDashed,
  projectName: Folder,
  environment: Laptop,
  branch: GitBranch,
  terminals: Terminal,
  subagents: Bot,
  pullRequest: PR_BADGE_ICONS["pull-request"],
  issues: CircleDot,
  agents: Cpu,
  time: Clock,
};

function Chip(
  h: H,
  m: M,
  model: typeof Model.Type,
  token: SidebarRowToken,
  line: SidebarRowLine,
  index: number,
) {
  const name = itemLabel(m, token.id);
  const forms = sidebarRowItemForms(token.id);
  const spacer = token.id === "spacer";
  const dragging = model.dragging === token.key;
  // Keyed by place, so an item a key moved mounts again and FocusOnMount can refocus it.
  const handle = h.span
    .attr("role", "button")
    .attr("tabindex", "0")
    .attr("aria-label", m(msg`Move ${{ item: name }}`))
    .attr("data-layout-key", token.key)
    .class(
      "cursor-grab rounded-md outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:cursor-grabbing",
      spacer ? "flex w-full" : "",
    )
    .on(
      "keydown",
      ({ key }) =>
        key === "ArrowLeft" || key === "ArrowRight" || key === "ArrowUp" || key === "ArrowDown"
          ? SidebarRowLayoutMessage.PressedChipKey({ key: token.key, arrow: key })
          : undefined,
      { preventDefault: true },
    )
    .children(
      spacer
        ? h.span
            .class(
              "flex h-7 w-full items-center justify-center rounded-md border border-dashed border-muted-foreground/35 text-xs text-muted-foreground/60",
            )
            .children(m(msg({ context: "flexible empty space in a layout" })`space`))
        : h.span
            .class(
              "inline-flex h-7 max-w-56 items-center gap-1.5 rounded-md ps-1 pe-2 text-xs",
              forms.length > 0 ? "h-6 pe-0.5" : "border border-border bg-background",
            )
            .children(
              LucideIcon(h, GripVertical, { size: 12 }).attr(
                "class",
                "size-3 shrink-0 text-muted-foreground/50",
              ),
              h.span
                .class("flex min-w-0 items-center gap-1.5")
                .children(
                  LucideIcon(h, ITEM_ICONS[token.id], { size: 14 }).attr(
                    "class",
                    "size-3.5 shrink-0 text-muted-foreground",
                  ),
                  h.span.class("min-w-0 truncate").children(name),
                  token.form
                    ? h.span
                        .class("shrink-0 text-muted-foreground/70")
                        .children(formLabel(m, token.form))
                    : null,
                ),
            ),
    );
  const focused = model.focusKey === token.key ? handle.onMount(FocusOnMount({})) : handle;
  return h.span
    .key(`${token.key}:${line}:${index}`)
    .attr("data-layout-item-line", line)
    .class(
      spacer ? "flex min-w-16 flex-1" : "inline-flex",
      forms.length > 0 && token.form !== null
        ? "h-7 items-center rounded-md border border-border bg-background pe-0.5"
        : "",
      dragging ? "opacity-40" : "",
    )
    .draggable({ [ITEM_DRAG_TYPE]: token.key }, { effectAllowed: "move" })
    .on("dragstart", () => SidebarRowLayoutMessage.StartedDrag({ key: token.key }))
    .on("dragend", () => SidebarRowLayoutMessage.EndedDrag())
    .dropTarget({ accepts: [ITEM_DRAG_TYPE], dropEffect: "move" })
    .on("drop", ({ data, x, width }) => {
      const dragged = data[ITEM_DRAG_TYPE];
      return dragged
        ? SidebarRowLayoutMessage.DroppedOnChip({
            target: token.key,
            dragged,
            after: x >= width / 2,
          })
        : undefined;
    })
    .on("dragenter", SidebarRowLayoutMessage.EnteredLine({ line }))
    .on("dragleave", SidebarRowLayoutMessage.LeftLine({ line }))
    .children(focused, token.form !== null ? FormMenu(h, m, model, token, name) : null);
}

/** Icon only keeps a name, such as a computer's, off the sidebar; hover still shows it. */
function FormMenu(h: H, m: M, model: typeof Model.Type, token: SidebarRowToken, name: string) {
  const forms = sidebarRowItemForms(token.id);
  const group = `forms:${token.key}`;
  return Menu.Root(h, {
    key: `form-menu:${token.key}`,
    props: {
      open: model.formMenu === token.key,
      items: forms.map((form) => ({
        value: form,
        label: formLabel(m, form),
        checked: form === token.form,
      })),
      align: "start",
    },
    onEmit: Menu.events(h, {
      onOpen: () => SidebarRowLayoutMessage.OpenedFormMenu({ key: token.key }),
      onClose: () => SidebarRowLayoutMessage.OpenedFormMenu({ key: null }),
      onPick: (value) => SidebarRowLayoutMessage.PickedForm({ key: token.key, form: value }),
    }),
    view: (menu) =>
      h.span.class("contents").children(
        Button(h, {
          variant: "ghost-muted",
          size: "icon-xs",
          element: menu.trigger({ element: h.button }),
        })
          .attr("aria-label", m(msg`Show ${{ item: name }} as`))
          .children(Icons.chevronDown(h, 14)),
        Menu.Popup(h, menu).children(
          menu.group({ element: h.div, group }).children(
            Menu.GroupLabel(h, menu, { group }).children(m(msg`Show ${{ item: name }} as`)),
            menu.radioGroup(h.div).children(
              forms.map((form) =>
                Menu.RadioItem(h, menu, { value: form, closeOnClick: true })
                  .key(form)
                  .children(
                    h.span
                      .class("flex w-full items-center gap-3")
                      .children(
                        h.span.class("flex-1").children(formLabel(m, form)),
                        h.span
                          .class("flex size-3.5 shrink-0")
                          .children(Menu.RadioItemIndicator(h, menu, { value: form })),
                      ),
                  ),
              ),
            ),
          ),
        ),
      ),
  });
}

// Lines each sketched thread has: one full, one with only a title, one without a last line.
const SKETCH_ROWS = [
  { key: "full", lines: [true, true, true] },
  { key: "title-only", lines: [false, true, false] },
  { key: "no-last-line", lines: [true, true, false] },
] as const;
const SKETCH_LINE_WIDTHS = ["w-3/5", "w-full", "w-4/5"] as const;

/** Fit each thread drops a thread's empty lines; Same height keeps them as blank space. */
function HeightSketch(h: H, same: boolean) {
  return h.span
    .attr("aria-hidden", "true")
    .class(
      "flex w-24 shrink-0 flex-col gap-1 rounded-md bg-muted p-1.5 ring-1 ring-border ring-inset",
    )
    .children(
      SKETCH_ROWS.map(({ key, lines }) =>
        h.span
          .key(key)
          .class("flex flex-col gap-1 rounded-sm bg-background px-2 py-1.5 ring-1 ring-border/70")
          .children(
            lines.map((has, line) =>
              has || same
                ? h.span
                    .key(String(line))
                    .class(
                      "h-1 rounded-full",
                      SKETCH_LINE_WIDTHS[line] ?? "",
                      has ? (line === 1 ? "bg-foreground/70" : "bg-muted-foreground/50") : "",
                    )
                : null,
            ),
          ),
      ),
    );
}

function RowHeightChoice(h: H, m: M, layout: SidebarRowLayout) {
  const fixed = layout.keepLines.length > 0;
  const label = m(msg("Row height"));
  return h.section.class("flex flex-col gap-2").children(
    h.span.attr("aria-hidden", "true").class("text-xs text-muted-foreground").children(label),
    RadioGroup.Root(h, {
      key: "sidebar-row-height",
      props: { value: fixed ? "same" : "fit", items: [{ value: "fit" }, { value: "same" }] },
      onEmit: ({ value }) => SidebarRowLayoutMessage.PickedRowHeight({ same: value === "same" }),
      view: (radios) =>
        radios
          .root(h.div.class("grid grid-cols-1 gap-2 sm:grid-cols-2"))
          .attr("aria-label", label)
          .children(
            (["fit", "same"] as const).map((choice) => {
              const text = choice === "same" ? m(msg("Same height")) : m(msg("Fit each thread"));
              return h.label
                .key(choice)
                .class(
                  "flex cursor-pointer items-center gap-3 rounded-lg border p-2.5 text-sm",
                  (choice === "same") === fixed ? "border-ring/60 bg-accent/40" : "border-border",
                )
                .children(
                  HeightSketch(h, choice === "same"),
                  RadioGroup.Item(h, radios, { value: choice, label: text }),
                  text,
                );
            }),
          ),
    }),
  );
}

// Sample threads for the preview, a few of apps/web's fixed examples.

const SAMPLE_ENVIRONMENT = EnvironmentId.make("sidebar-row-preview");

const sampleProject = (id: string, title: string, text: string, color: string): SidebarProject => ({
  id: ProjectId.make(id),
  environmentId: SAMPLE_ENVIRONMENT,
  title,
  workspaceRoot: `/preview/${id}`,
  defaultProvider: null,
  defaultModel: null,
  // A monogram keeps the favicon from being looked up for a folder that doesn't exist.
  icon: { kind: "monogram", value: text, color },
  ref: { environmentId: SAMPLE_ENVIRONMENT, projectId: ProjectId.make(id) },
});

const SAMPLE_PROJECTS = [
  sampleProject("preview-project-app", "t3code", "T3", "blue"),
  sampleProject("preview-project-site", "website", "WS", "emerald"),
] as const;

interface SampleSpec {
  readonly title: Marked;
  readonly status: "working" | "input" | "done" | "waiting";
  readonly project: 0 | 1;
  readonly branch: string | null;
  readonly pullRequest: {
    readonly number: number;
    readonly state: "open" | "merged" | "closed";
    readonly draft: boolean;
  } | null;
  readonly issues: number;
  readonly minutesAgo: number;
  readonly remote: boolean;
  readonly subagents: number;
}

const SAMPLES: ReadonlyArray<SampleSpec> = [
  {
    title: msg("Add dynamic workflows to mobile"),
    status: "working",
    project: 0,
    branch: "t3/mobile-workflows",
    pullRequest: { number: 18642, state: "open", draft: false },
    issues: 2,
    minutesAgo: 4,
    remote: false,
    subagents: 0,
  },
  {
    title: msg({ context: "sample thread title" })`Rename the settings sections`,
    status: "input",
    project: 1,
    branch: "feature/settings-rename",
    pullRequest: null,
    issues: 0,
    minutesAgo: 12,
    remote: true,
    subagents: 0,
  },
  {
    title: msg({ context: "sample thread title" })`Fix the flaky deploy check`,
    status: "done",
    project: 0,
    branch: "fix/deploy-check",
    pullRequest: { number: 18630, state: "merged", draft: false },
    issues: 1,
    minutesAgo: 35,
    remote: false,
    subagents: 0,
  },
  {
    title: msg({ context: "sample thread title" })`Speed up the build cache`,
    status: "waiting",
    project: 0,
    branch: "perf/build-cache",
    pullRequest: null,
    issues: 3,
    minutesAgo: 9,
    remote: true,
    subagents: 2,
  },
];

const iso = (now: number, minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();

function sampleThread(spec: SampleSpec, index: number, now: number, m: M): SidebarThread {
  const project = SAMPLE_PROJECTS[spec.project];
  const id = ThreadId.make(`preview-thread-${index}`);
  const at = iso(now, spec.minutesAgo);
  return {
    id,
    environmentId: SAMPLE_ENVIRONMENT,
    projectId: project.id,
    title: m(spec.title) ?? "",
    status:
      spec.status === "waiting" ? "waiting" : spec.status === "done" ? "completed" : "running",
    provider: ProviderInstanceId.make("preview"),
    model: "preview",
    interactionMode: "default",
    runtimeMode: "full-access",
    branch: spec.branch,
    updatedAt: at,
    latestMessagePreview: null,
    hasPendingApproval: spec.status === "input",
    pendingRequestKind: spec.status === "input" ? "user_input" : null,
    lastError: null,
    latestRunCompletedAt: spec.status === "done" ? at : null,
    // Seen before the run ended, so Done reads as unseen.
    lastVisitedAt: iso(now, spec.minutesAgo + 5),
    latestUserMessageAt: at,
    runningSubagents: spec.subagents,
    ref: { environmentId: SAMPLE_ENVIRONMENT, threadId: id },
    groupProject: project.ref,
  };
}

const BADGE = "inline-flex shrink-0 items-center gap-1 rounded-sm text-xs font-normal tabular-nums";

/** Sample threads drawn by the sidebar's own card lines, with inert stand-ins for its controls. */
function Preview(
  h: H,
  m: M,
  props: SidebarRowLayoutProps,
  model: typeof Model.Type,
  layout: SidebarRowLayout,
) {
  const studio = m(msg({ context: "sample computer name" })`Studio Mac`);
  return [
    h.span.class("text-xs text-muted-foreground").children(m(msg("Preview"))),
    h.div
      .class(
        "flex max-h-96 justify-center overflow-y-auto overscroll-contain rounded-lg border border-border/60 bg-muted/60 px-4 py-3",
      )
      .children(
        h.div
          .attr("data-sidebar-row-preview", "")
          .class("h-fit w-72 max-w-full shrink-0 rounded-md bg-sidebar text-sidebar-foreground")
          .children(
            h.ul
              .attr("role", "presentation")
              .class("flex flex-col p-1")
              .children(
                SAMPLES.map((spec, index) => {
                  const thread = sampleThread(spec, index, model.openedAt, m);
                  const project = SAMPLE_PROJECTS[spec.project];
                  const pr = spec.pullRequest;
                  const prLook =
                    pr === null
                      ? null
                      : pullRequestStatePresentation({ state: pr.state, isDraft: pr.draft });
                  return h.li
                    .key(thread.id)
                    .class("list-none py-0.5")
                    .children(
                      h.div
                        .class(
                          "group relative w-full select-none overflow-hidden rounded-md bg-transparent text-left text-sidebar-foreground hover:bg-sidebar-row-hover",
                        )
                        .children(
                          CardLines(
                            h,
                            thread,
                            {
                              m,
                              layout,
                              avatar: project,
                              projectName: project.title,
                              environmentLabel: spec.remote
                                ? studio
                                : (props.environmentLabel ?? studio),
                              driver: props.driver ?? "codex",
                              dark: props.dark,
                              age: shortAge(thread.updatedAt, model.openedAt, m),
                              isActive: false,
                              woke: false,
                              connection: null,
                            },
                            {
                              title: (className) =>
                                h.span
                                  .class(
                                    "text-start text-sm font-medium text-foreground",
                                    className,
                                  )
                                  .children(thread.title),
                              leading: [],
                              afterIcon: [],
                              afterTitle: [],
                              pullRequest:
                                pr !== null &&
                                prLook !== null &&
                                h.span
                                  .class(BADGE, "gap-0.5", prLook.tone)
                                  .children(
                                    LucideIcon(h, PR_BADGE_ICONS[prLook.icon], { size: 12 }).attr(
                                      "class",
                                      "size-3 shrink-0",
                                    ),
                                    h.span.class("max-w-16 truncate").children(String(pr.number)),
                                  ),
                              issues:
                                spec.issues > 0 &&
                                h.span
                                  .class(BADGE, "text-muted-foreground")
                                  .children(
                                    LucideIcon(h, CircleDot, { size: 12 }).attr(
                                      "class",
                                      "size-3 shrink-0",
                                    ),
                                    h.span
                                      .class("max-w-16 truncate")
                                      .children(spec.issues === 1 ? "41" : `+${spec.issues}`),
                                  ),
                              actions: [],
                              jumpLabel: null,
                            },
                          ),
                        ),
                    );
                }),
              ),
          ),
      ),
  ];
}
