import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import { bidiTitle } from "../../lib/bidi.ts";
import { textDirection } from "@t3tools/shared/textDirection";
import { PAGE_SHORTCUT_CONTEXT } from "../threadShortcutContext.ts";
import type * as View from "effect/ui/View";
import type * as Html from "effect/ui/html/Html";
import * as HtmlSubscription from "effect/ui/html/HtmlSubscription";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import * as Effect from "effect/Effect";
import { msg, select } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import * as Schema from "effect/Schema";

import {
  Bookmark,
  Check,
  ChevronDown,
  ListFilter,
  Search,
  Maximize2,
  Minimize2,
  PanelRight,
  Plus,
} from "lucide";

import {
  Button,
  Dialog,
  Input,
  LucideIcon,
  Menu,
  NativeSelect,
  TabStrip,
  Toggle,
  Tooltip,
  type LucideIconNode,
  ContextMenu,
} from "../../ui/index.ts";
import { ResizeHandle } from "../panel/resize.ts";
import { AvatarMark, MUTED } from "./presentation.ts";
import {
  SAVED_VIEW_NAME_MAX_LENGTH,
  SavedViewIdentity,
  savedViewNameError,
} from "@t3tools/client-runtime/saved-views";
import { DEFAULT_RESOLVED_KEYBINDINGS, resolveHandledCommand } from "../../lib/keybindings.ts";
import { isShortcutBlockedByOpenLayer } from "../composer/promptEditor/typeToFocus.ts";
import { isElectron } from "../../lib/desktop.ts";
import { nativeMenu } from "../desktop/menus/nativeMenu.ts";

/** A named set of list filters, kept in this browser like the web app's saved views. */
/** apps/web's stored saved view: its identity and the list preferences it applies. */
export const savedViewSchema = <P extends Schema.Top>(preferences: P) =>
  Schema.Struct({ ...SavedViewIdentity.fields, preferences });

/** The saved-view name being written: a new view's, or a rename's (`id`). */
export const ViewEditor = Schema.Struct({ id: Schema.NullOr(Schema.String), name: Schema.String });
export type ViewEditor = typeof ViewEditor.Type;

/**
 * apps/web's SavedViewsMenu selection: the view picked last, else the first that matches the list
 * now; `modified` once the list has moved away from the picked view.
 */
export function savedViewSelection<V extends { readonly id: string }>(
  views: ReadonlyArray<V>,
  pickedId: string,
  matches: (view: V) => boolean,
) {
  const selected = views.find((view) => view.id === pickedId) ?? views.find(matches);
  return { selected, modified: selected !== undefined && !matches(selected) };
}

/** A new view's id: unused by any view yet. */
export const newViewId = (views: ReadonlyArray<{ readonly id: string }>, name: string) => {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  let index = views.length + 1;
  while (views.some((view) => view.id === `view-${index}-${slug}`)) index += 1;
  return `view-${index}-${slug}`;
};

export const OpenExternal = Command.make(
  "OpenExternal",
  { args: { url: Schema.String } },
  ({ url }) =>
    Effect.sync(() => {
      if (typeof window !== "undefined") window.open(url, "_blank", "noopener,noreferrer");
      return Component.noop;
    }),
);

/** The list's menus; the `compact-*` ones live in the condensed topbar. */
export const ListMenu = Schema.Literals([
  "filters",
  "views",
  "sort",
  "host",
  "compact-state",
  "compact-involvement",
  "compact-host",
]);

/** The menu state a list keeps: which menu is open, and which filter submenu inside it. */
export const ListMenuState = Schema.Struct({
  open: Schema.NullOr(ListMenu),
  submenu: Schema.NullOr(Schema.String),
});
export type ListMenuState = typeof ListMenuState.Type;

export interface FilterOption {
  readonly value: string;
  readonly label: string;
  readonly icon?: LucideIconNode | undefined;
  /** An author's avatar in place of the icon; a null url shows the login's first letter. */
  readonly avatar?: { readonly url: string | null } | undefined;
  /** A label's color dot in place of the icon; null is the muted dot. */
  readonly dot?: string | null | undefined;
  /** Muted trailing text, such as a label's count. */
  readonly detail?: string | undefined;
  /** Why the option can't be picked now; the option shows it and stays disabled. */
  readonly unavailable?: string | undefined;
}

export interface FilterGroup {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly options: ReadonlyArray<FilterOption>;
  readonly separatorBefore?: boolean | undefined;
  /** Shown on the submenu trigger instead of the picked option. */
  readonly icon?: LucideIconNode | undefined;
  readonly summary?: string | undefined;
  /** Options toggle on their own (checkbox items); `value` is ignored. */
  readonly checked?: ReadonlyArray<string> | undefined;
  /**
   * apps/web's MenuSearchInput atop the submenu: the menu's own field, so its typeahead never
   * takes the keys. The page narrows `options` to what was typed.
   */
  readonly search?:
    | {
        readonly query: string;
        readonly placeholder: string;
        readonly busy: boolean;
        /** Shown under the field once a settled search found nothing; null shows none. */
        readonly empty: string | null;
      }
    | undefined;
}

const OptionIcon = <M>(h: Html.H<M>, icon: LucideIconNode | undefined) =>
  icon === undefined
    ? null
    : h.span
        .class("inline-flex shrink-0 text-muted-foreground")
        .children(LucideIcon(h, icon, { size: 16 }));

/** An option's leading mark (avatar, color dot or icon), its label and its trailing detail. */
const OptionBody = <M>(h: Html.H<M>, option: FilterOption) => [
  option.avatar !== undefined
    ? AvatarMark(h, { url: option.avatar.url, label: option.label, size: 16 })
    : option.dot !== undefined
      ? h.span
          .attr("aria-hidden", "true")
          .class("size-2.5 shrink-0 rounded-full bg-muted-foreground")
          .style(option.dot === null ? {} : { backgroundColor: option.dot })
      : OptionIcon(h, option.icon),
  h.span
    .class("min-w-0 flex-1 truncate text-left")
    .attr("dir", textDirection(option.label))
    .children(option.label),
  option.detail === undefined
    ? null
    : h.span.class("shrink-0 text-xs text-muted-foreground tabular-nums").children(option.detail),
];

/**
 * apps/web's Filters menu: an outline "Filters" button with the active count, and one radio
 * submenu per filter showing its current value.
 */
export function FiltersMenu<M>(
  h: Html.H<M>,
  input: {
    readonly key: string;
    readonly state: ListMenuState;
    readonly count: number;
    readonly groups: ReadonlyArray<FilterGroup>;
    readonly onOpen: M;
    readonly onClose: M;
    readonly onOpenSubmenu: (id: string) => M;
    readonly onCloseSubmenu: M;
    readonly onPick: (group: string, value: string) => M;
    /** Typing in a group's `search` field. */
    readonly onQuery?: ((group: string, query: string) => M) | undefined;
    readonly m: Messages;
  },
) {
  const m = input.m;
  return Menu.Root(h, {
    key: input.key,
    props: {
      open: input.state.open === "filters",
      items: input.groups.map((group) => ({ value: group.id, label: group.label })),
      side: "bottom",
      align: "end",
    },
    onEmit: Menu.events(h, { onOpen: () => input.onOpen, onClose: () => input.onClose }),
    view: (menu) =>
      h.div.class("contents").children(
        Button(h, { variant: "outline", element: menu.trigger({ element: h.button }) }).children(
          LucideIcon(h, ListFilter, { size: 16 }),
          h.span.children(m(msg("Filters"))),
          input.count > 0
            ? h.span
                .class("rounded-full bg-muted px-1.5 text-xs text-muted-foreground tabular-nums")
                .children(String(input.count))
            : null,
        ),
        Menu.Popup(h, menu).children(
          input.groups.flatMap((group, index) => {
            const current =
              group.options.find((option) => option.value === group.value) ?? group.options[0];
            return [
              group.separatorBefore && index > 0
                ? Menu.Separator(h, menu).key(`sep:${group.id}`)
                : null,
              Menu.Root(h, {
                key: `${input.key}:${group.id}`,
                props: {
                  open: input.state.submenu === group.id,
                  items: group.options.map((option) => ({
                    value: option.value,
                    label: option.label,
                    checked:
                      group.checked !== undefined
                        ? group.checked.includes(option.value)
                        : option.value === group.value,
                  })),
                  parentItem: group.id,
                  ...(group.search === undefined
                    ? {}
                    : { query: group.search.query, filter: null }),
                },
                onEmit: (event) =>
                  event._tag === "RequestedQuery"
                    ? event.reason === "none"
                      ? undefined
                      : input.onQuery?.(group.id, event.query)
                    : Menu.events(h, {
                        onOpen: () => input.onOpenSubmenu(group.id),
                        onClose: () => input.onCloseSubmenu,
                        onPick: (value) => input.onPick(group.id, value),
                      })(event),
                view: (submenu) =>
                  h.div.class("contents").children(
                    Menu.SubmenuTrigger(h, menu, submenu, {
                      value: group.id,
                      onOpen: input.onOpenSubmenu(group.id),
                    })
                      .attr("aria-label", group.label)
                      .children(
                        OptionIcon(h, group.icon ?? current?.icon),
                        h.span.class("flex-1").children(group.label),
                        h.span
                          .class("min-w-0 max-w-32 truncate text-xs text-muted-foreground")
                          .children(group.summary ?? current?.label ?? ""),
                        Menu.SubmenuChevron(h),
                      ),
                    Menu.Popup(h, submenu)
                      .attr("aria-label", group.label)
                      .children(
                        group.search === undefined
                          ? null
                          : h.div
                              .class(
                                "flex items-center gap-2 border-b border-border px-2 pb-1 text-muted-foreground",
                              )
                              .children(
                                LucideIcon(h, Search, { size: 14 }),
                                submenu
                                  .input(
                                    h.input
                                      .attr("aria-label", group.search.placeholder)
                                      .attr("placeholder", group.search.placeholder)
                                      .attr("aria-busy", group.search.busy ? "true" : undefined)
                                      .class(
                                        "h-8 min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground",
                                      )
                                      .onMount(Menu.KeepEscapeInMenu({})),
                                  )
                                  .value(group.search.query),
                              ),
                        group.checked !== undefined
                          ? group.options.map((option) =>
                              Menu.CheckboxItem(h, submenu, {
                                value: option.value,
                                closeOnClick: false,
                              })
                                .key(option.value)
                                .attr("aria-label", option.label)
                                .children(
                                  h.span
                                    .class("col-start-2 flex min-w-0 items-center gap-2")
                                    .children(...OptionBody(h, option)),
                                ),
                            )
                          : submenu.radioGroup(h.div).children(
                              group.options.map((option) =>
                                Menu.RadioItem(h, submenu, {
                                  value: option.value,
                                  closeOnClick: true,
                                })
                                  .key(option.value)
                                  .attr("aria-label", option.label)
                                  .children(
                                    h.span
                                      .class("flex min-w-0 items-center gap-2")
                                      .children(...OptionBody(h, option)),
                                  ),
                              ),
                            ),
                        group.search?.empty == null
                          ? null
                          : h.div
                              .attr("role", "status")
                              .class("px-2 py-1.5 text-sm text-muted-foreground")
                              .children(group.search.empty),
                      ),
                  ),
              }),
            ];
          }),
        ),
      ),
  });
}

/** apps/web's PullRequestCompactFilterMenu (outlined): one radio list behind an outline button. */
export function ChoiceMenu<M>(
  h: Html.H<M>,
  input: {
    readonly key: string;
    readonly open: boolean;
    readonly label: string;
    readonly triggerIcon?: LucideIconNode | undefined;
    readonly triggerLabel?: string | undefined;
    /** Show only the picked option's icon, as apps/web does once a host is chosen. */
    readonly iconOnly?: boolean | undefined;
    /** apps/web's unoutlined compact menu: a quiet button with the picked option and a chevron. */
    readonly plain?: boolean | undefined;
    /** apps/web's `small` outlined menu, as a panel heading's. */
    readonly small?: boolean | undefined;
    readonly value: string;
    readonly options: ReadonlyArray<FilterOption>;
    readonly onOpen: M;
    readonly onClose: M;
    readonly onPick: (value: string) => M;
    readonly m: Messages;
  },
) {
  const current = input.options.find((option) => option.value === input.value) ?? input.options[0];
  const value = current?.label ?? "";
  return Menu.Root(h, {
    key: input.key,
    props: {
      open: input.open,
      items: input.options.map((option) => ({
        value: option.value,
        label: option.label,
        checked: option.value === input.value,
        disabled: option.unavailable !== undefined,
      })),
      side: "bottom",
      align: "start",
    },
    onEmit: Menu.events(h, {
      onOpen: () => input.onOpen,
      onClose: () => input.onClose,
      onPick: input.onPick,
    }),
    view: (menu) =>
      h.div.class("contents").children(
        Tooltip.Trigger(h, {
          key: `${input.key}:tip`,
          label: input.m(msg`${{ label: input.label }}: ${{ value }}`),
          disabled: input.iconOnly !== true,
          control: Button(h, {
            variant: input.plain === true ? "ghost-muted" : "outline",
            size:
              input.plain === true
                ? "sm"
                : input.iconOnly === true
                  ? "icon"
                  : input.small === true
                    ? "xs"
                    : "default",
            element: menu.trigger({ element: h.button }),
          })
            .class("min-w-0")
            .attr(
              "aria-label",
              input.plain === true
                ? input.label
                : input.m(msg`${{ label: input.label }}: ${{ value }}`),
            )
            .children(
              input.plain === true
                ? [
                    h.span.class("truncate").children(value),
                    LucideIcon(h, ChevronDown, { size: 12 }).attr(
                      "class",
                      "size-3 shrink-0 text-muted-foreground/70",
                    ),
                  ]
                : input.iconOnly === true
                  ? LucideIcon(h, current?.icon ?? input.triggerIcon ?? ListFilter, { size: 16 })
                  : input.triggerIcon !== undefined
                    ? LucideIcon(h, input.triggerIcon, { size: 16 })
                    : OptionIcon(h, current?.icon),
              input.iconOnly === true || input.plain === true
                ? null
                : h.span.class("truncate").children(input.triggerLabel ?? value),
            ),
        }),
        Menu.Popup(h, menu)
          .attr("aria-label", input.label)
          .children(
            menu.radioGroup(h.div).children(
              input.options.map((option) =>
                Menu.RadioItem(h, menu, { value: option.value, closeOnClick: true })
                  .key(option.value)
                  .attr("aria-label", option.label)
                  .children(
                    h.span
                      .class("flex min-w-0 items-center gap-2")
                      .children(
                        OptionIcon(h, option.icon),
                        h.span
                          .class("min-w-0 flex-1 truncate")
                          .attr("dir", textDirection(option.label))
                          .children(option.label),
                        option.unavailable === undefined
                          ? null
                          : h.span
                              .class("shrink-0 text-xs text-muted-foreground")
                              .children(option.unavailable),
                      ),
                  ),
              ),
            ),
          ),
      ),
  });
}

const SAVE_VIEW = "__save__";
const UPDATE_VIEW = "__update__";
const RENAME_VIEW = "__rename__";
const DELETE_VIEW = "__delete__";

/** apps/web's saved-views menu: pick a view, save the current filters, or delete the picked one. */
export function SavedViewsMenu<M>(
  h: Html.H<M>,
  input: {
    readonly key: string;
    readonly state: ListMenuState;
    readonly views: ReadonlyArray<{ readonly id: string; readonly name: string }>;
    readonly selectedId: string | null;
    readonly modified: boolean;
    readonly list: "pullRequest" | "issue";
    readonly onOpen: M;
    readonly onClose: M;
    readonly onPick: (id: string) => M;
    readonly onStartNaming: M;
    readonly onUpdate: M;
    readonly onRename: M;
    readonly onDelete: M;
    readonly m: Messages;
  },
) {
  const m = input.m;
  const active = input.views.find((view) => view.id === input.selectedId);
  const label = m(msg({ context: "saved filter views menu" })`Views`);
  const savedViewsLabel = m(
    msg`${select({ list: input.list }, { pullRequest: "Saved pull request views", other: "Saved issue views" })}`,
  );
  return Menu.Root(h, {
    key: input.key,
    props: {
      open: input.state.open === "views",
      items: [
        ...input.views.map((view) => ({ value: view.id, label: view.name })),
        { value: SAVE_VIEW, label: m(msg("Save current view…")) },
        ...(active && input.modified
          ? [{ value: UPDATE_VIEW, label: m(msg("Update saved view")) }]
          : []),
        ...(active
          ? [
              { value: RENAME_VIEW, label: m(msg("Rename view…")) },
              { value: DELETE_VIEW, label: m(msg("Delete view")) },
            ]
          : []),
      ],
      side: "bottom",
      align: "end",
    },
    onEmit: Menu.events(h, {
      onOpen: () => input.onOpen,
      onClose: () => input.onClose,
      onPick: (value) =>
        value === SAVE_VIEW
          ? input.onStartNaming
          : value === UPDATE_VIEW
            ? input.onUpdate
            : value === RENAME_VIEW
              ? input.onRename
              : value === DELETE_VIEW
                ? input.onDelete
                : input.onPick(value),
    }),
    view: (menu) =>
      h.div.class("contents").children(
        Button(h, { variant: "outline", element: menu.trigger({ element: h.button }) })
          .attr("aria-label", savedViewsLabel)
          .attr("title", active ? bidiTitle(active.name) : savedViewsLabel)
          .children(
            LucideIcon(h, Bookmark, { size: 16 }),
            h.span
              .class("max-w-40 truncate")
              .attr("dir", active ? textDirection(active.name) : undefined)
              .children(active?.name ?? label),
            input.modified
              ? h.span.attr("aria-label", m(msg("Modified view"))).children("*")
              : null,
            LucideIcon(h, ChevronDown, { size: 12 }),
          ),
        Menu.Popup(h, menu)
          .attr("aria-label", savedViewsLabel)
          .class("w-56")
          .children(
            input.views.map((view) =>
              Menu.Item(h, menu, { value: view.id })
                .key(view.id)
                .attr("aria-label", view.name)
                .attr("title", bidiTitle(view.name))
                .children(
                  LucideIcon(h, view.id === active?.id && !input.modified ? Check : Bookmark, {
                    size: 16,
                  }),
                  h.span
                    .class("min-w-0 flex-1 truncate")
                    .attr("dir", textDirection(view.name))
                    .children(view.name),
                ),
            ),
            input.views.length > 0 ? Menu.Separator(h, menu) : null,
            Menu.Item(h, menu, { value: SAVE_VIEW })
              .attr("aria-label", m(msg("Save current view…")))
              .children(LucideIcon(h, Plus, { size: 16 }), m(msg("Save current view…"))),
            active && input.modified
              ? Menu.Item(h, menu, { value: UPDATE_VIEW })
                  .attr("aria-label", m(msg("Update saved view")))
                  .children(m(msg("Update saved view")))
              : null,
            active
              ? Menu.Item(h, menu, { value: RENAME_VIEW })
                  .attr("aria-label", m(msg("Rename view…")))
                  .children(m(msg("Rename view…")))
              : null,
            active
              ? Menu.Item(h, menu, { value: DELETE_VIEW, variant: "destructive" })
                  .attr("aria-label", m(msg("Delete view")))
                  .children(m(msg("Delete view")))
              : null,
          ),
      ),
  });
}

/** apps/web's view-name dialog: names the current filters as a view, or renames one. */
export function SaveViewDialog<M>(
  h: Html.H<M>,
  input: {
    readonly list: "pullRequest" | "issue";
    readonly editor: ViewEditor;
    readonly views: ReadonlyArray<{ readonly id: string; readonly name: string }>;
    /** `msg()` text for the empty name field. */
    readonly placeholder: string;
    readonly onUpdateName: (value: string) => M;
    readonly onSave: M;
    readonly onCancel: M;
    readonly m: Messages;
  },
) {
  const m = input.m;
  const error = savedViewNameError(input.editor.name, input.views, input.editor.id ?? undefined, m);
  const showError = error !== null && input.editor.name.length > 0;
  return Dialog.Root(h, {
    key: "save-view",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => input.onCancel }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        resolve: m,
        children: [
          h.form
            .class("flex min-h-0 flex-col")
            .on("submit", () => (error === null ? input.onSave : undefined), {
              preventDefault: true,
            })
            .children(
              Dialog.Header(h).children(
                Dialog.Title(h, dialog).children(
                  input.editor.id !== null
                    ? m(
                        msg`${select({ list: input.list }, { pullRequest: "Rename PR view", other: "Rename issue view" })}`,
                      )
                    : m(
                        msg`${select({ list: input.list }, { pullRequest: "Save PR view", other: "Save issue view" })}`,
                      ),
                ),
                Dialog.Description(h, dialog).children(
                  m(msg("Save your search, filters, and sort order on this device.")),
                ),
              ),
              Dialog.Panel(h).children(
                h.label.class("flex flex-col gap-2 text-sm font-medium").children(
                  m(msg("View name")),
                  Input(h, { value: input.editor.name, onUpdate: input.onUpdateName })
                    .attr("maxlength", String(SAVED_VIEW_NAME_MAX_LENGTH))
                    .attr("dir", "auto")
                    .attr("placeholder", m(input.placeholder))
                    .attr("autofocus", "")
                    .attr("aria-invalid", showError ? "true" : undefined),
                  showError
                    ? h.p.class("text-sm font-normal text-destructive-foreground").children(error)
                    : null,
                ),
              ),
              Dialog.Footer(h).children(
                Button(h, { variant: "outline", onPress: input.onCancel }).children(
                  m(msg("Cancel")),
                ),
                Button(h, { type: "submit", disabled: error !== null }).children(m(msg("Save"))),
              ),
            ),
        ],
      }),
  });
}

export interface RowMenuItem {
  readonly value: string;
  readonly label: string;
  readonly separatorBefore?: boolean;
}

/** In the desktop app, `RowContextMenu`'s items as the OS menu; the in-page one stays hidden. */
export const nativeRowMenu = <M>(
  items: ReadonlyArray<RowMenuItem>,
  anchor: { readonly x: number; readonly y: number },
  onPick: (value: string) => M,
  onClose: () => M,
) =>
  nativeMenu(
    items.map((item) => ({
      id: item.value,
      label: item.label,
      ...(item.separatorBefore === true ? { separatorBefore: true } : {}),
    })),
    anchor,
    (value) => (value === null ? onClose() : onPick(value)),
  );

/** A context menu at the pointer for one list row; the desktop app shows `nativeRowMenu`. */
export function RowContextMenu<M>(
  h: Html.H<M>,
  input: {
    readonly key: string;
    readonly label: string;
    readonly x: number;
    readonly y: number;
    readonly items: ReadonlyArray<RowMenuItem>;
    readonly onPick: (value: string) => M | undefined;
    readonly onClose: () => M;
  },
) {
  if (isElectron) return null;
  return Menu.Root(h, {
    key: input.key,
    props: {
      open: true,
      items: input.items.map((item) => ({ value: item.value, label: item.label })),
      anchor: { x: input.x, y: input.y, width: 0, height: 0 },
      sideOffset: 0,
      side: "bottom",
      align: "start",
    },
    onEmit: Menu.events(h, { onClose: input.onClose, onPick: (value) => input.onPick(value) }),
    view: (menu) =>
      ContextMenu.Popup(h, menu)
        .attr("aria-label", input.label)
        .class("w-52")
        .children(
          input.items.flatMap((item, index) => [
            item.separatorBefore && index > 0
              ? Menu.Separator(h, menu).key(`sep:${item.value}`)
              : null,
            Menu.Item(h, menu, { value: item.value })
              .attr("aria-label", item.label)
              .children(item.label),
          ]),
        ),
  });
}

/** A labelled native select for a filter panel row. */
export function FilterSelect<M, V extends string>(
  h: Html.H<M>,
  input: {
    readonly label: string;
    readonly value: V;
    readonly options: ReadonlyArray<{ readonly value: V; readonly label: string }>;
    readonly onChange: (value: V) => M;
    readonly size?: "sm";
  },
) {
  return h.div
    .class(`flex items-center justify-between gap-2 text-[11px] ${MUTED}`)
    .children(
      h.span.attr("aria-hidden", "true").children(input.label),
      NativeSelect(h, { ...input, size: "sm", width: "w-44" }),
    );
}

/**
 * apps/web's right-panel tab bar for a list page: the open item's tab, then Maximize and the
 * panel toggle (which moves here from the list header while the panel is open).
 */
export function PanelTabStrip<M>(
  h: Html.H<M>,
  input: {
    /** apps/web's panel tabs, one per opened item; a single item passes one. */
    readonly tabs: ReadonlyArray<{
      readonly id: string;
      readonly title: string;
      readonly icon: View.Input<M>;
    }>;
    readonly activeId: string;
    readonly maximized: boolean;
    readonly onSelect?: ((id: string) => M | undefined) | undefined;
    readonly onClose: (id: string) => M;
    readonly onReorder?: ((fromId: string, toIndex: number) => M | undefined) | undefined;
    readonly onToggleMaximized: M;
    readonly onTogglePanel: M;
    readonly m: Messages;
  },
) {
  const m = input.m;
  const maximizeLabel = input.maximized ? m(msg("Restore panel size")) : m(msg("Maximize panel"));
  return h.div
    .class("flex h-[52px] min-h-[52px] shrink-0 items-center gap-1 pr-[13px] pl-2")
    .children(
      h.div.class("min-w-0 flex-1").children(
        TabStrip(h, {
          label: m(msg("Panel tabs")),
          tabs: input.tabs.map((tab) => ({ ...tab, closable: true })),
          activeId: input.activeId,
          onSelect: (id) => input.onSelect?.(id),
          onClose: (id) => input.onClose(id),
          ...(input.onReorder === undefined ? {} : { onReorder: input.onReorder }),
          variant: "panel",
          resolve: m,
        }),
      ),
      Toggle(h, {
        pressed: input.maximized,
        variant: "ghost",
        size: "sm",
        onPressedChange: () => input.onToggleMaximized,
      })
        .class("shrink-0")
        .attr("aria-label", maximizeLabel)
        .attr("title", maximizeLabel)
        .children(LucideIcon(h, input.maximized ? Minimize2 : Maximize2, { size: 16 })),
      PanelToggle(h, {
        pressed: true,
        disabled: false,
        unavailableLabel: "",
        onToggle: input.onTogglePanel,
        m,
      }),
    );
}

/** apps/web's "Toggle right panel" control. */
export function PanelToggle<M>(
  h: Html.H<M>,
  input: {
    readonly pressed: boolean;
    readonly disabled: boolean;
    /** The hint while there is nothing to show, such as "Select a pull request first". */
    readonly unavailableLabel: string;
    readonly onToggle: M;
    readonly m: Messages;
  },
) {
  const label = input.m(msg("Toggle right panel"));
  return Toggle(h, {
    pressed: input.pressed,
    disabled: input.disabled,
    variant: "ghost",
    size: "sm",
    onPressedChange: () => input.onToggle,
  })
    .class("shrink-0")
    .attr("aria-label", label)
    .attr("title", input.disabled ? input.unavailableLabel : label)
    .children(LucideIcon(h, PanelRight, { size: 16 }));
}

const PANEL_MIN_WIDTH = 360;
const PANEL_MAX_WIDTH = 2400;

/**
 * apps/web's inline right panel for a list page: half the window until the user drags its left
 * edge, at most 70% of it, and the whole row while maximized.
 */
export function ListPanel<M, C extends View.Children<M>>(
  h: Html.H<M>,
  input: {
    readonly label: string;
    readonly width: number | null;
    readonly maximized: boolean;
    readonly onResize: (width: number) => M;
    readonly m: Messages;
    readonly children: C;
  },
) {
  return h.aside
    .attr("aria-label", input.label)
    .class(
      "relative flex min-h-0 flex-col overflow-hidden bg-background",
      input.maximized
        ? "min-w-0 flex-1"
        : "min-w-[360px] max-w-[70vw] shrink-0 border-l border-border",
    )
    .style({
      width: input.maximized ? "auto" : input.width === null ? "50vw" : `${input.width}px`,
    })
    .children(
      input.maximized
        ? null
        : ResizeHandle(h, {
            edge: "left",
            label: input.m(msg("Resize workspace panel")),
            value: input.width ?? PANEL_MIN_WIDTH,
            min: PANEL_MIN_WIDTH,
            max: PANEL_MAX_WIDTH,
            onResize: input.onResize,
          }),
      input.children,
    );
}

/**
 * apps/web's list-page right-panel keys: `rightPanel.toggle` hides or shows the picked row's
 * panel, and `rightPanel.close` closes it only while it shows, so the key keeps its browser default
 * otherwise. App leaves both to these pages.
 */
export const listPanelShortcuts = <Toggled, Closed, Copied = never>(input: {
  readonly keybindings: ResolvedKeybindingsConfig | undefined;
  /** A row is picked, so there is a panel to toggle. */
  readonly picked: boolean;
  readonly panelShows: boolean;
  readonly toggled: Toggled;
  readonly closed: Closed;
  /** apps/web's list pages: Cmd+Shift+C copies the shown panel's link. */
  readonly copied?: Copied;
}) => {
  if (!input.picked) return false;
  const handled: ReadonlySet<string> = new Set(
    input.panelShows
      ? [
          "rightPanel.toggle",
          "rightPanel.close",
          ...(input.copied === undefined ? [] : ["thread.copyReference"]),
        ]
      : ["rightPanel.toggle"],
  );
  return HtmlSubscription.onDocument(
    "keydown",
    (press) => {
      if (press.defaultPrevented || press.composing || press.repeat) return undefined;
      const command = resolveHandledCommand(press, handled, {
        keybindings: input.keybindings ?? DEFAULT_RESOLVED_KEYBINDINGS,
        // apps/web's pages' getShortcutContext: no terminal, preview or model picker.
        context: { ...PAGE_SHORTCUT_CONTEXT, rightPanelOpen: input.panelShows },
      });
      if (command === null || isShortcutBlockedByOpenLayer(command)) return undefined;
      if (command === "thread.copyReference") return input.copied as Toggled | Closed | Copied;
      return command === "rightPanel.close"
        ? (input.closed as Toggled | Closed | Copied)
        : input.toggled;
    },
    { preventDefault: true },
  );
};
