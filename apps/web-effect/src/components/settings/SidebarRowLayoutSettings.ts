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
  sidebarRowDropIndex,
  sidebarRowItemForms,
  storedSidebarRowLayout,
  type SidebarRowItemForm,
  type SidebarRowItemId,
  type SidebarRowLayout,
  type SidebarRowLine,
  type SidebarRowToken,
} from "@t3tools/client-runtime/thread-row-layout";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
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
  Pin,
  Shuffle,
  SquareDashed,
  Terminal,
  Type,
} from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { Button, Dialog, LucideIcon, Menu, RadioGroup, Settings, Tooltip } from "../../ui/index.ts";
import { Icons } from "../Icons.ts";
import { CardLines, checkoutOf } from "../sidebar/SidebarRows.ts";
import { PR_BADGE_ICONS } from "../sidebar/sidebarLinkedItems.ts";
import {
  isUnreadThread,
  resolveThreadStatus,
  shortAge,
  shouldRecede,
  type SidebarProject,
  type SidebarThread,
} from "../sidebar/sidebarLogic.ts";
import { pullRequestStatePresentation } from "../sidebar/sidebarPullRequestBadge.ts";
import { SIDEBAR_MAX_WIDTH } from "../sidebar/sidebarSchema.ts";
import { StoredSidebarWidth, storedWidthOf } from "../sidebar/sidebarStored.ts";
import { settingTitle } from "./CoreSettingsSearch.ts";
import { AppClock, appClockMs } from "../../lib/appClock.ts";

// Port of apps/web's SidebarRowLayoutRow: the "Customize" dialog that arranges what sidebar
// thread cards show. A pointer drag moves an item, with a lifted copy under the pointer and a mark
// at the drop spot; arrow keys on a focused item move it too.

const LINES = ["top", "middle", "bottom", "hidden"] as const;
const SidebarRowLineSchema = Schema.Literals(LINES);
/** How far the pointer travels before a press on an item becomes a drag, as apps/web's sensor. */
const DRAG_DISTANCE = 4;
const PREVIEW_MIN_WIDTH = 13 * 16;

const StoredLayout = Schema.Record(Schema.String, Schema.Array(Schema.String));

export const SidebarRowLayoutProps = Schema.Struct({
  /** The `sidebarRowLayout` client setting as stored. */
  stored: StoredLayout,
  environmentLabel: Schema.NullOr(Schema.String),
  /** The provider driver whose logo the preview shows. */
  driver: Schema.NullOr(Schema.String),
  dark: Schema.Boolean,
  /** The sidebar's projects come from more than one environment, so the preview starts with several. */
  spansEnvironments: Schema.optional(Schema.Boolean),
});

export type SidebarRowLayoutProps = typeof SidebarRowLayoutProps.Type;

/** An element's box in viewport pixels, as `HtmlCommand.measure` reports it. */
const Box = Schema.Struct({
  left: Schema.Number,
  top: Schema.Number,
  right: Schema.Number,
  bottom: Schema.Number,
  width: Schema.Number,
});
type Box = typeof Box.Type;

const DropTarget = Schema.Struct({ line: SidebarRowLineSchema, index: Schema.Number });
type DropTarget = typeof DropTarget.Type;

/**
 * A press on an item, and the drag it becomes once the pointer travels. Nothing moves while
 * dragging: the boxes are measured when the drag starts, a mark shows the drop spot, and the
 * layout changes once on release.
 */
const Drag = Schema.Struct({
  key: Schema.String,
  origin: Schema.Struct({ x: Schema.Number, y: Schema.Number }),
  pointer: Schema.Struct({ x: Schema.Number, y: Schema.Number }),
  active: Schema.Boolean,
  lines: Schema.Array(Schema.Struct({ line: SidebarRowLineSchema, rect: Box })),
  items: Schema.Array(Schema.Struct({ key: Schema.String, line: SidebarRowLineSchema, rect: Box })),
  target: Schema.NullOr(DropTarget),
});
type Drag = typeof Drag.Type;

export const SidebarRowLayoutMessage = UiSchema.TaggedEnum({
  PressedCustomize: {},
  PressedDone: {},
  PressedReset: {},
  PressedResetInDialog: {},
  PressedAddSpacer: {},
  PressedChipKey: { key: Schema.String, arrow: Schema.String },
  PressedChip: { key: Schema.String, x: Schema.Number, y: Schema.Number },
  MovedPointer: { x: Schema.Number, y: Schema.Number },
  ReleasedPointer: { x: Schema.Number, y: Schema.Number },
  CancelledDrag: {},
  MeasuredLine: { line: SidebarRowLineSchema, rect: Schema.NullOr(Box) },
  MeasuredItem: {
    key: Schema.String,
    line: SidebarRowLineSchema,
    rect: Schema.NullOr(Box),
  },
  PressedRandomize: {},
  PressedSample: { id: Schema.String },
  PickedEnvironments: { several: Schema.Boolean },
  PressedWidthHandle: { x: Schema.Number },
  MovedWidthHandle: { x: Schema.Number },
  ReleasedWidthHandle: {},
  MeasuredPreviewRoom: { width: Schema.NullOr(Schema.Number) },
  PressedWidthKey: { delta: Schema.Number },
  SteppedWidth: { delta: Schema.Number, room: Schema.NullOr(Schema.Number) },
  ResetWidth: {},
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
  drag: Schema.NullOr(Drag),
  /** The sample mix's seed; null shows apps/web's fixed examples. */
  seed: Schema.NullOr(Schema.Number),
  /** The environment toggle's pick; null follows whether the sidebar spans environments. */
  several: Schema.NullOr(Schema.Boolean),
  /** The preview's width once resized; null follows the sidebar's saved width. */
  previewWidth: Schema.NullOr(Schema.Number),
  widthDrag: Schema.NullOr(Schema.Struct({ x: Schema.Number, width: Schema.Number })),
  /** How wide the preview's box lets the column grow, measured as a resize starts. */
  previewRoom: Schema.NullOr(Schema.Number),
  announcement: Schema.String,
  /** The item a key moved, focused again where it lands. */
  focusKey: Schema.NullOr(Schema.String),
  /** The sample thread a click selected, drawn as the sidebar draws the open thread. */
  selected: Schema.NullOr(Schema.String),
});

type H = Html.H<SidebarRowLayoutMessage>;

const DoneButton = Html.ref("SidebarRowLayoutDone", "button");
const LaneRef = Html.ref("SidebarRowLayoutLane", "div");
const ChipRef = Html.ref("SidebarRowLayoutChip", "button");
const PreviewBox = Html.ref("SidebarRowLayoutPreviewBox", "div");

const boxOf = (rect: Option.Option<Html.Rect>): Box | null =>
  Option.match(rect, {
    onNone: () => null,
    onSome: ({ left, top, right, bottom, width }) => ({ left, top, right, bottom, width }),
  });

/** The line under the pointer, and how many of its other items sit before the pointer. */
function dropTargetAt(
  drag: Drag,
  tokenId: SidebarRowItemId | undefined,
  point: { readonly x: number; readonly y: number },
): DropTarget | null {
  const lane = drag.lines.find(({ rect }) => point.y >= rect.top - 4 && point.y <= rect.bottom + 4);
  if (!lane) return null;
  if (lane.line === "hidden" && tokenId === "title") return null;
  const chips = drag.items
    .filter((item) => item.line === lane.line)
    .map(({ key, rect }) => ({
      key,
      rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.bottom - rect.top },
    }));
  return { line: lane.line, index: sidebarRowDropIndex(chips, drag.key, point) };
}

// Mulberry32: one seed gives one mix, so a render keeps the threads it drew.
function seededRandom(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const clampPreviewWidth = (width: number, room: number | null) =>
  Math.max(PREVIEW_MIN_WIDTH, Math.round(Math.min(width, room ?? SIDEBAR_MAX_WIDTH * 2)));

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
  reads: { now: AppClock, i18n: I18n, storedWidth: StoredSidebarWidth },
  restore: (model) => ({ ...model, drag: null, widthDrag: null, formMenu: null }),
}).make({
  init: ($) =>
    $.set({
      open: false,
      openedAt: 0,
      formMenu: null,
      drag: null,
      seed: null,
      several: null,
      previewWidth: null,
      widthDrag: null,
      previewRoom: null,
      announcement: "",
      focusKey: null,
      selected: null,
    }),
  update: {
    PressedCustomize: ($) =>
      $.evolve({
        open: true,
        openedAt: appClockMs($.reads.now),
        announcement: "",
        focusKey: null,
        selected: null,
      }),
    // A click only selects a sample, as apps/web's preview: no row control acts on it.
    PressedSample: ($, { id }) => $.evolve({ selected: $.model.selected === id ? null : id }),
    PressedDone: ($) => $.evolve({ open: false, formMenu: null, drag: null, widthDrag: null }),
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
    PressedChip: ($, { key, x, y }) =>
      $.evolve({
        focusKey: null,
        drag: {
          key,
          origin: { x, y },
          pointer: { x, y },
          active: false,
          lines: [],
          items: [],
          target: null,
        },
      }),
    MovedPointer: ($, { x, y }) => {
      const drag = $.model.drag;
      if (drag === null) return $;
      if (!drag.active) {
        if (Math.hypot(x - drag.origin.x, y - drag.origin.y) < DRAG_DISTANCE) return $;
        const layout = resolveSidebarRowLayout($.props.stored);
        const measures = LINES.flatMap((line) => [
          HtmlCommand.measure(LaneRef.at(line), (rect) =>
            SidebarRowLayoutMessage.MeasuredLine({ line, rect: boxOf(rect) }),
          ),
          ...layout[line].map((token) =>
            HtmlCommand.measure(ChipRef.at(token.key), (rect) =>
              SidebarRowLayoutMessage.MeasuredItem({ key: token.key, line, rect: boxOf(rect) }),
            ),
          ),
        ]);
        return $.evolve({ drag: { ...drag, active: true, pointer: { x, y } } }).run(...measures);
      }
      const layout = resolveSidebarRowLayout($.props.stored);
      const target = dropTargetAt(drag, findSidebarRowToken(layout, drag.key)?.token.id, { x, y });
      return $.evolve({ drag: { ...drag, pointer: { x, y }, target } });
    },
    // A quick release can come before any move past the drag start, so the drop aims at the
    // release point itself.
    ReleasedPointer: ($, { x, y }) => {
      const drag = $.model.drag;
      const done = $.evolve({ drag: null });
      if (drag === null || !drag.active) return done;
      const layout = resolveSidebarRowLayout($.props.stored);
      const target = dropTargetAt(drag, findSidebarRowToken(layout, drag.key)?.token.id, { x, y });
      if (target === null) return done;
      return done.emit(save(moveSidebarRowToken(layout, drag.key, target.line, target.index)));
    },
    CancelledDrag: ($) => $.evolve({ drag: null }),
    MeasuredLine: ($, { line, rect }) => {
      const drag = $.model.drag;
      if (drag === null || rect === null) return $;
      return $.evolve({ drag: { ...drag, lines: [...drag.lines, { line, rect }] } });
    },
    MeasuredItem: ($, { key, line, rect }) => {
      const drag = $.model.drag;
      if (drag === null || rect === null) return $;
      return $.evolve({ drag: { ...drag, items: [...drag.items, { key, line, rect }] } });
    },
    PressedRandomize: ($) => $.evolve({ seed: Math.floor(Math.random() * 2 ** 32) }),
    PickedEnvironments: ($, { several }) => $.evolve({ several }),
    PressedWidthHandle: ($, { x }) =>
      $.evolve({
        widthDrag: {
          x,
          width: $.model.previewWidth ?? storedWidthOf($.reads.storedWidth),
        },
      }).run(
        HtmlCommand.measure(PreviewBox, (rect) =>
          SidebarRowLayoutMessage.MeasuredPreviewRoom({
            width: Option.match(rect, { onNone: () => null, onSome: (box) => box.width - 32 }),
          }),
        ),
      ),
    // The column is centered, so it grows by twice the pointer's travel.
    MovedWidthHandle: ($, { x }) => {
      const drag = $.model.widthDrag;
      if (drag === null) return $;
      return $.evolve({
        previewWidth: clampPreviewWidth(drag.width + (x - drag.x) * 2, $.model.previewRoom),
      });
    },
    ReleasedWidthHandle: ($) => $.evolve({ widthDrag: null }),
    MeasuredPreviewRoom: ($, { width }) => $.evolve({ previewRoom: width }),
    PressedWidthKey: ($, { delta }) =>
      $.run(
        HtmlCommand.measure(PreviewBox, (rect) =>
          SidebarRowLayoutMessage.SteppedWidth({
            delta,
            room: Option.match(rect, { onNone: () => null, onSome: (box) => box.width - 32 }),
          }),
        ),
      ),
    SteppedWidth: ($, { delta, room }) =>
      $.evolve({
        previewRoom: room,
        previewWidth: clampPreviewWidth(
          ($.model.previewWidth ?? storedWidthOf($.reads.storedWidth)) + delta,
          room,
        ),
      }),
    ResetWidth: ($) => $.evolve({ previewWidth: null, widthDrag: null }),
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
      children: model.open
        ? [EditorDialog(h, m, h.props, model, layout, isDefault, h.reads.storedWidth)]
        : [],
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
  storedWidth: number,
) {
  const dragged =
    model.drag?.active === true ? findSidebarRowToken(layout, model.drag.key)?.token : undefined;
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
              h.section
                .class("flex flex-col gap-2")
                .children(Preview(h, m, props, model, layout, storedWidth)),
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
            model.drag !== null && dragged !== undefined
              ? DragOverlay(h, m, model.drag, dragged)
              : null,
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

const INSERTION_MARK =
  // Negative margins cancel the lane's gap, so the mark does not push items aside.
  "-mx-[4px] h-5 w-0.5 shrink-0 rounded-full bg-primary";

function Lane(
  h: H,
  m: M,
  model: typeof Model.Type,
  layout: SidebarRowLayout,
  line: SidebarRowLine,
) {
  const hidden = line === "hidden";
  const tokens = layout[line];
  const drag = model.drag?.active === true ? model.drag : null;
  const draggedId = drag === null ? undefined : findSidebarRowToken(layout, drag.key)?.token.id;
  const refuses = hidden && draggedId === "title";
  const insertAt = drag?.target?.line === line ? drag.target.index : null;
  const label = lineLabel(m, line);
  // The insertion index skips the dragged item, as a move takes it out first.
  const mark = () =>
    h.span
      .key("insert")
      .attr("aria-hidden", "true")
      .attr("data-insertion-mark", "")
      .class(INSERTION_MARK);
  // Where the mark goes among the tokens: before the first one whose place among the others is
  // the insertion index, or after them all.
  const others = tokens.filter((token) => token.key !== drag?.key);
  const markBefore = insertAt === null ? undefined : others[insertAt]?.key;
  const nodes = tokens.flatMap((token, index) => [
    token.key === markBefore ? mark() : null,
    Chip(h, m, model, token, line, index),
  ]);
  const markAtEnd = insertAt !== null && markBefore === undefined;
  return h.div
    .key(line)
    .ref(LaneRef.at(line))
    .attr("data-layout-line", line)
    .attr("role", "group")
    .attr("aria-label", label)
    .class(
      "flex min-h-11 items-center gap-3 rounded-lg px-3 py-1.5",
      hidden ? "border border-dashed border-border" : "bg-muted/50",
      insertAt !== null ? "bg-accent/50 ring-1 ring-ring/50 ring-inset" : "",
      refuses ? "opacity-50" : "",
    )
    .children(
      h.span.class("w-14 shrink-0 text-xs text-muted-foreground").children(label),
      h.div
        .class("flex min-w-0 flex-1 flex-wrap items-center gap-1.5")
        .children(
          nodes,
          markAtEnd ? mark() : null,
          hidden && tokens.length === 0 && insertAt === null
            ? h.span
                .class("text-xs text-muted-foreground/70")
                .children(m(msg("Drop an item here to hide it.")))
            : null,
        ),
    );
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

/** A chip names its item; the preview above shows how the sidebar draws it. */
function ItemChip(
  h: H,
  m: M,
  token: SidebarRowToken,
  options: { readonly lifted?: boolean; readonly joined?: boolean } = {},
) {
  if (token.id === "spacer") {
    return h.span
      .class(
        "flex h-7 w-full items-center justify-center rounded-md border border-dashed border-muted-foreground/35 text-xs text-muted-foreground/60",
        options.lifted ? "bg-background shadow-md" : "",
      )
      .children(m(msg({ context: "flexible empty space in a layout" })`space`));
  }
  return h.span
    .class(
      "inline-flex h-7 max-w-56 items-center gap-1.5 rounded-md border border-border bg-background ps-1 pe-2 text-xs",
      options.lifted ? "shadow-md" : "",
      options.joined ? "h-6 border-0 bg-transparent pe-0.5" : "",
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
          h.span.class("min-w-0 truncate").children(itemLabel(m, token.id)),
          token.form
            ? h.span.class("shrink-0 text-muted-foreground/70").children(formLabel(m, token.form))
            : null,
        ),
      options.lifted && token.form
        ? Icons.chevronDown(h, 14).attr("class", "size-3.5 shrink-0 text-muted-foreground")
        : null,
    );
}

/**
 * The lifted copy of the dragged item. In the top layer, so the dialog's transform cannot offset
 * it and nothing clips it; it lets the pointer through.
 */
function DragOverlay(h: H, m: M, drag: Drag, token: SidebarRowToken) {
  const start = drag.items.find((item) => item.key === drag.key)?.rect;
  const left = (start?.left ?? drag.origin.x - 8) + drag.pointer.x - drag.origin.x;
  const top = (start?.top ?? drag.origin.y - 14) + drag.pointer.y - drag.origin.y;
  return h.div
    .key("drag-overlay")
    .popover("manual", true)
    .attr("aria-hidden", "true")
    .attr("data-layout-overlay", "")
    .class(
      "pointer-events-none fixed inset-auto m-0 overflow-visible border-0 bg-transparent p-0",
      token.id === "spacer" ? "w-24" : "",
    )
    .style({ left: `${left}px`, top: `${top}px` })
    .children(ItemChip(h, m, token, { lifted: true }));
}

function Chip(
  h: H,
  m: M,
  model: typeof Model.Type,
  token: SidebarRowToken,
  line: SidebarRowLine,
  index: number,
) {
  const name = itemLabel(m, token.id);
  const spacer = token.id === "spacer";
  const drag = model.drag;
  const pressed = drag?.key === token.key;
  const dragging = pressed && drag.active;
  // Keyed by place, so an item a key moved mounts again and FocusOnMount can refocus it.
  const handle = h.button
    .ref(ChipRef.at(token.key))
    .attr("type", "button")
    .attr("aria-label", m(msg`Move ${{ item: name }}`))
    .attr("data-layout-key", token.key)
    .attr("data-layout-item-line", line)
    .class(
      "cursor-grab touch-none rounded-md text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:cursor-grabbing",
      spacer ? "flex w-full" : "inline-flex",
      dragging && token.form === null ? "opacity-40" : "",
    )
    .on(
      "keydown",
      ({ key }) =>
        key === "Escape"
          ? dragging
            ? SidebarRowLayoutMessage.CancelledDrag()
            : undefined
          : key === "ArrowLeft" || key === "ArrowRight" || key === "ArrowUp" || key === "ArrowDown"
            ? SidebarRowLayoutMessage.PressedChipKey({ key: token.key, arrow: key })
            : undefined,
      { preventDefault: true },
    )
    .on(
      "pointerdown",
      ({ button, x, y }) =>
        button === 0 ? SidebarRowLayoutMessage.PressedChip({ key: token.key, x, y }) : undefined,
      { capturePointer: true },
    )
    .on("pointermove", ({ x, y }) =>
      pressed ? SidebarRowLayoutMessage.MovedPointer({ x, y }) : undefined,
    )
    .on("pointerup", ({ x, y }) =>
      pressed ? SidebarRowLayoutMessage.ReleasedPointer({ x, y }) : undefined,
    )
    .on("pointercancel", () => (pressed ? SidebarRowLayoutMessage.CancelledDrag() : undefined))
    .children(ItemChip(h, m, token, { joined: token.form !== null }));
  const focused = model.focusKey === token.key ? handle.onMount(FocusOnMount({})) : handle;
  // apps/web names every item but a spacer in a tooltip over its chip; none while dragging.
  const face = spacer
    ? focused
    : Tooltip.Trigger(h, {
        key: `tip:${token.key}`,
        label: name,
        side: "top",
        disabled: drag?.active === true,
        control: focused,
      });
  return h.span
    .key(`${token.key}:${line}:${index}`)
    .class(
      spacer ? "flex min-w-16 flex-1" : "inline-flex",
      token.form !== null
        ? "h-7 items-center rounded-md border border-border bg-background pe-0.5"
        : "",
      dragging && token.form !== null ? "opacity-40" : "",
    )
    .children(face, token.form !== null ? FormMenu(h, m, model, token, name) : null);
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

// The preview's sample threads: apps/web's sidebarRowPreviewThreads, as shell rows.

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

/** The states a sample thread can be in; each maps to the status the sidebar row derives. */
type SampleStatus =
  | "working"
  | "waiting"
  | "input"
  | "approval"
  | "failed"
  | "done"
  | "woke"
  | "idle";

interface SampleSpec {
  readonly title: number;
  readonly status: SampleStatus;
  readonly project: 0 | 1;
  readonly branch: string | null;
  readonly pullRequest: {
    readonly number: number;
    readonly state: "open" | "merged" | "closed";
    readonly draft: boolean;
  } | null;
  readonly issues: number;
  readonly minutesAgo: number;
  /** Which machine the sample runs on, when the preview shows several. */
  readonly remote: boolean;
  /** Running subagents; a thread waiting on them reads as Waiting, as in the sidebar. */
  readonly subagents: number;
  readonly pinned?: boolean;
}

const TITLES: ReadonlyArray<Marked> = [
  msg("Add dynamic workflows to mobile"),
  msg("Quick question about the sidebar"),
  msg({ context: "sample thread title" })`Fix the flaky deploy check`,
  msg({ context: "sample thread title" })`Rename the settings sections`,
  msg({ context: "sample thread title" })`Speed up the build cache`,
  msg({ context: "sample thread title" })`Review the onboarding copy`,
  msg({ context: "sample thread title" })`Upgrade the editor to the new API`,
  msg({
    context: "sample thread title, deliberately long",
  })`Find out why the sidebar jumps when the window is resized in split view`,
];

const BRANCHES = [
  "t3/mobile-workflows",
  "fix/deploy-check",
  "feature/settings-rename",
  "perf/build-cache",
  "fix/sidebar-jumps-when-the-window-is-resized-in-split-view",
] as const;

/** A fixed set covering every status, so the first look at the preview shows each one. */
const EXAMPLES: ReadonlyArray<SampleSpec> = [
  {
    title: 0,
    status: "working",
    project: 0,
    branch: BRANCHES[0],
    pullRequest: { number: 18642, state: "open", draft: false },
    issues: 2,
    minutesAgo: 4,
    remote: false,
    subagents: 0,
    pinned: true,
  },
  {
    title: 3,
    status: "input",
    project: 1,
    branch: BRANCHES[2],
    pullRequest: null,
    issues: 0,
    minutesAgo: 12,
    remote: true,
    subagents: 0,
  },
  {
    title: 2,
    status: "done",
    project: 0,
    branch: BRANCHES[1],
    pullRequest: { number: 18630, state: "merged", draft: false },
    issues: 1,
    minutesAgo: 35,
    remote: false,
    subagents: 0,
  },
  {
    title: 6,
    status: "approval",
    project: 1,
    branch: BRANCHES[3],
    pullRequest: { number: 18660, state: "open", draft: true },
    issues: 0,
    minutesAgo: 50,
    remote: true,
    subagents: 0,
  },
  {
    title: 5,
    status: "woke",
    project: 1,
    branch: null,
    pullRequest: null,
    issues: 0,
    minutesAgo: 180,
    remote: false,
    subagents: 0,
  },
  {
    title: 4,
    status: "waiting",
    project: 0,
    branch: BRANCHES[3],
    pullRequest: null,
    issues: 3,
    minutesAgo: 9,
    remote: true,
    subagents: 2,
  },
  {
    title: 7,
    status: "failed",
    project: 0,
    branch: BRANCHES[4],
    pullRequest: { number: 18501, state: "closed", draft: false },
    issues: 0,
    minutesAgo: 300,
    remote: false,
    subagents: 0,
  },
  {
    title: 1,
    status: "idle",
    project: 0,
    branch: null,
    pullRequest: null,
    issues: 0,
    minutesAgo: 2880,
    remote: false,
    subagents: 0,
  },
];

const STATUSES: ReadonlyArray<SampleStatus> = [
  "working",
  "waiting",
  "input",
  "approval",
  "failed",
  "done",
  "woke",
  "idle",
  "idle",
];

/** A new mix of sample threads, for checking a layout against threads it was not tuned for. */
function randomSpecs(random: () => number): ReadonlyArray<SampleSpec> {
  const pick = <T>(values: ReadonlyArray<T>) => values[Math.floor(random() * values.length)]!;
  // Each title once, in a random order.
  const titles = TITLES.map((_, index) => index).toSorted(() => random() - 0.5);
  return titles.map((title) => {
    const status = pick(STATUSES);
    const running =
      status === "working" || status === "waiting" || status === "input" || status === "approval";
    return {
      title,
      status,
      project: random() < 0.6 ? 0 : 1,
      branch: random() < 0.7 ? pick(BRANCHES) : null,
      pullRequest:
        random() < 0.5
          ? {
              number: 18000 + Math.floor(random() * 900),
              state: pick(["open", "open", "merged", "closed"] as const),
              draft: random() < 0.2,
            }
          : null,
      issues: random() < 0.4 ? 1 + Math.floor(random() * 3) : 0,
      // A run in progress started minutes ago; anything else may be days old.
      minutesAgo: running ? 1 + Math.floor(random() * 45) : Math.floor(2 + random() * 4000),
      remote: random() < 0.4,
      subagents: status === "waiting" ? 1 + Math.floor(random() * 3) : 0,
      pinned: random() < 0.15,
    };
  });
}

const iso = (now: number, minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();

function sampleThread(spec: SampleSpec, index: number, now: number, m: M): SidebarThread {
  const project = SAMPLE_PROJECTS[spec.project];
  const id = ThreadId.make(`preview-thread-${index}`);
  const at = iso(now, spec.minutesAgo);
  const running =
    spec.status === "working" ||
    spec.status === "waiting" ||
    spec.status === "input" ||
    spec.status === "approval";
  // Seen after the run ended, except where the status needs the run to be unseen.
  const unseen = spec.status === "done" || spec.status === "failed" || spec.status === "woke";
  const title = TITLES[spec.title];
  return {
    id,
    environmentId: SAMPLE_ENVIRONMENT,
    projectId: project.id,
    title: title === undefined ? "" : (m(title) ?? ""),
    status:
      spec.status === "waiting"
        ? "waiting"
        : running
          ? "running"
          : spec.status === "failed"
            ? "failed"
            : "completed",
    provider: ProviderInstanceId.make("preview"),
    model: "preview",
    interactionMode: "default",
    runtimeMode: "full-access",
    branch: spec.branch,
    updatedAt: at,
    latestMessagePreview: null,
    hasPendingApproval: spec.status === "input" || spec.status === "approval",
    pendingRequestKind:
      spec.status === "input"
        ? "user_input"
        : spec.status === "approval"
          ? "dynamic_tool_call"
          : null,
    lastError: spec.status === "failed" ? "The build cache could not be restored." : null,
    // Waiting counts from when the agent's own turn ended, while its subagents work on.
    latestRunCompletedAt: running && spec.status !== "waiting" ? null : at,
    lastVisitedAt: unseen
      ? iso(now, spec.minutesAgo + 5)
      : iso(now, Math.max(0, spec.minutesAgo - 1)),
    latestUserMessageAt: at,
    runningSubagents: spec.subagents,
    pinned: spec.pinned === true,
    ref: { environmentId: SAMPLE_ENVIRONMENT, threadId: id },
    groupProject: project.ref,
  };
}

const BADGE = "inline-flex shrink-0 items-center gap-1 rounded-sm text-xs font-normal tabular-nums";

/** apps/web's PreviewWidthHandle: drag the column's edge, step it with arrows, reset on double-click. */
function PreviewWidthHandle(h: H, m: M, model: typeof Model.Type, width: number) {
  const resizing = model.widthDrag !== null;
  return h.div
    .attr("role", "separator")
    .attr("aria-orientation", "vertical")
    .attr("aria-label", m(msg("Preview width")))
    .attr("aria-valuenow", String(width))
    .attr("tabindex", "0")
    .class(
      "absolute inset-y-0 -end-2 w-3 cursor-col-resize touch-none rounded-sm outline-none after:absolute after:inset-y-2 after:start-1/2 after:w-0.5 after:-translate-x-1/2 after:rounded-full after:bg-border hover:after:bg-primary/60 focus-visible:after:bg-primary",
    )
    .on(
      "pointerdown",
      ({ button, x }) =>
        button === 0 ? SidebarRowLayoutMessage.PressedWidthHandle({ x }) : undefined,
      { capturePointer: true },
    )
    .on("pointermove", ({ x }) =>
      resizing ? SidebarRowLayoutMessage.MovedWidthHandle({ x }) : undefined,
    )
    .on("pointerup", () => (resizing ? SidebarRowLayoutMessage.ReleasedWidthHandle() : undefined))
    .on("pointercancel", () =>
      resizing ? SidebarRowLayoutMessage.ReleasedWidthHandle() : undefined,
    )
    .on("dblclick", () => SidebarRowLayoutMessage.ResetWidth())
    .on(
      "keydown",
      ({ key }) =>
        key === "ArrowLeft" || key === "ArrowRight"
          ? SidebarRowLayoutMessage.PressedWidthKey({ delta: key === "ArrowRight" ? 16 : -16 })
          : undefined,
      { preventDefault: true },
    );
}

/** Sample threads drawn by the sidebar's own card lines, with inert stand-ins for its controls. */
function Preview(
  h: H,
  m: M,
  props: SidebarRowLayoutProps,
  model: typeof Model.Type,
  layout: SidebarRowLayout,
  storedWidth: number,
) {
  const specs = model.seed === null ? EXAMPLES : randomSpecs(seededRandom(model.seed));
  // With several machines, some sample threads run on a second one.
  const showsEnvironments = model.several ?? props.spansEnvironments ?? false;
  // Starts at the sidebar's own width, so the preview wraps and truncates where the sidebar does.
  const width = model.previewWidth ?? storedWidthOf(storedWidth);
  const studio = m(msg({ context: "sample computer name" })`Studio Mac`);
  return [
    h.div
      .class("flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground")
      .children(
        h.span.children(m(msg("Preview"))),
        h.span.class("flex flex-wrap items-center gap-1").children(
          ([false, true] as const).map((several) =>
            Button(h, {
              variant: showsEnvironments === several ? "secondary" : "ghost-muted",
              size: "xs",
              onPress: SidebarRowLayoutMessage.PickedEnvironments({ several }),
            })
              .key(String(several))
              .attr("aria-pressed", showsEnvironments === several ? "true" : "false")
              .children(several ? m(msg("Multiple environments")) : m(msg("One environment"))),
          ),
          Button(h, {
            variant: "ghost-muted",
            size: "xs",
            onPress: SidebarRowLayoutMessage.PressedRandomize(),
          }).children(
            LucideIcon(h, Shuffle, { size: 14 }),
            m(msg({ context: "make a new random set of sample threads" })`Randomize`),
          ),
        ),
      ),
    // The whole box scrolls, so the wheel works anywhere over the preview.
    h.div
      .ref(PreviewBox)
      .class(
        "flex max-h-96 justify-center overflow-y-auto overscroll-contain rounded-lg border border-border/60 bg-muted/60 px-4 py-3 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
      )
      .children(
        h.div
          .attr("data-sidebar-row-preview", "")
          .class("relative h-fit max-w-full shrink-0 rounded-md bg-sidebar text-sidebar-foreground")
          .style({ width: `${width}px` })
          .children(
            h.ul
              .attr("role", "presentation")
              .class("flex flex-col p-1")
              .children(
                specs.map((spec, index) => {
                  const thread = sampleThread(spec, index, model.openedAt, m);
                  const project = SAMPLE_PROJECTS[spec.project];
                  const woke = spec.status === "woke";
                  const active = model.selected === thread.id;
                  const status = resolveThreadStatus(thread);
                  const isUnread = !active && isUnreadThread(thread);
                  const recede = shouldRecede({
                    status,
                    isUnread,
                    isWoke: woke,
                    isActive: active,
                    isSelected: false,
                  });
                  const pr = spec.pullRequest;
                  const prLook =
                    pr === null
                      ? null
                      : pullRequestStatePresentation({ state: pr.state, isDraft: pr.draft });
                  return h.li
                    .key(`${thread.id}:${model.seed ?? "examples"}`)
                    .attr("data-preview-row", String(index))
                    .class("list-none py-0.5")
                    .on("click", () => SidebarRowLayoutMessage.PressedSample({ id: thread.id }))
                    .children(
                      h.div
                        .attr("data-active", active ? "true" : undefined)
                        .class(
                          "group relative w-full cursor-pointer select-none overflow-hidden rounded-md text-left text-sidebar-foreground",
                          active
                            ? "bg-sidebar-row-selected"
                            : "bg-transparent hover:bg-sidebar-row-hover",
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
                              checkout: checkoutOf(thread, undefined, null, m),
                              environmentLabel:
                                showsEnvironments && spec.remote ? studio : props.environmentLabel,
                              driver: props.driver ?? "codex",
                              dark: props.dark,
                              age: shortAge(thread.updatedAt, model.openedAt, m),
                              isActive: active,
                              woke,
                              connection: null,
                            },
                            {
                              title: (className) =>
                                h.span
                                  .class(
                                    "text-start text-sm",
                                    className,
                                    recede
                                      ? "font-normal text-foreground/75 group-hover:text-foreground"
                                      : status === "failed" && !isUnread && !woke
                                        ? "font-medium text-foreground/95"
                                        : "font-medium text-foreground",
                                  )
                                  .children(thread.title),
                              leading: [],
                              afterIcon: [
                                spec.pinned === true &&
                                  LucideIcon(h, Pin, { size: 12 }).attr(
                                    "class",
                                    "size-3 shrink-0 text-muted-foreground/65",
                                  ),
                              ],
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
                              // As apps/web's preview: sample threads run no terminals.
                              terminals: null,
                              actions: [],
                              jumpLabel: null,
                            },
                          ),
                        ),
                    );
                }),
              ),
            PreviewWidthHandle(h, m, model, width),
          ),
      ),
  ];
}
