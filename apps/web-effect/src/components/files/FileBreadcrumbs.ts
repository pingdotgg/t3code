import { Command, Component, Query, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import { ArrowLeft, ChevronRight, Folder } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { cachedThenFresh } from "../panel/diffQueries.ts";
import * as FileQueries from "./fileQueries.ts";
import { WorkspaceEntry } from "../../services/FilesApi.ts";
import { LucideIcon, Menu, Spinner } from "../../ui/index.ts";
import { closedTooltip, OpenTooltip, type Tips, WithTooltip } from "../panel/chrome.ts";
import { FileTypeIcon } from "../panel/panelIcons.ts";

export const FileBreadcrumbsProps = Schema.Struct({
  cwd: Schema.String,
  projectName: Schema.String,
  relativePath: Schema.String,
});
export type FileBreadcrumbsProps = typeof FileBreadcrumbsProps.Type;

const Listing = Schema.Struct({
  entries: Schema.Array(WorkspaceEntry),
  truncated: Schema.Boolean,
});

export const FileBreadcrumbsModel = Schema.Struct({
  /** The crumb whose folder menu is open, by folder path, and the folder it shows now. */
  menu: Schema.NullOr(Schema.Struct({ root: Schema.String, directory: Schema.String })),
  listings: Schema.Record(Schema.String, Listing),
  failed: Schema.Record(Schema.String, Schema.Boolean),
  tooltip: OpenTooltip,
});
export type FileBreadcrumbsModel = typeof FileBreadcrumbsModel.Type;

export const FileBreadcrumbsMessage = UiSchema.TaggedEnum({
  RequestedOpenFolderMenu: { root: Schema.String },
  RequestedCloseFolderMenu: {},
  PickedFolderMenuItem: { value: Schema.String },
  SucceededListFolder: { directory: Schema.String, listing: Listing },
  FailedListFolder: { directory: Schema.String },
  RequestedOpenTooltip: { id: Schema.String },
  RequestedCloseTooltip: { id: Schema.String },
});
export type FileBreadcrumbsMessage = typeof FileBreadcrumbsMessage.Type;

export const FileBreadcrumbsEvents = UiSchema.TaggedEnum({
  RequestedOpenFile: { path: Schema.String },
});
export type FileBreadcrumbsEvents = typeof FileBreadcrumbsEvents.Type;

class ListFolder extends Command.Service<ListFolder>()("t3/files/ListFolder", {
  args: { cwd: Schema.String, directory: Schema.String },
  success: FileBreadcrumbsMessage,
  stream: true,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const context = yield* Effect.context<FileQueries.FileQueries | Query.Cache>();
      return ({ cwd, directory }) => {
        const args = { cwd, directoryPath: directory };
        return cachedThenFresh(
          FileQueries.ListDirectoryQuery.peek(args),
          FileQueries.ListDirectoryQuery.get(args),
        ).pipe(
          Stream.map((listing) =>
            FileBreadcrumbsMessage.SucceededListFolder({ directory, listing }),
          ),
          Stream.catch(() =>
            Stream.succeed(FileBreadcrumbsMessage.FailedListFolder({ directory })),
          ),
          Stream.provideContext(context),
        );
      };
    }),
  );
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** apps/web's fileBreadcrumbChildren: a folder's own entries, folders first, in natural order. */
const folderChildren = (entries: ReadonlyArray<WorkspaceEntry>, directory: string) => {
  const prefix = directory ? `${directory}/` : "";
  return entries
    .flatMap((entry) => {
      const label = entry.path.startsWith(prefix) ? entry.path.slice(prefix.length) : "";
      return label && !label.includes("/") ? [{ ...entry, label }] : [];
    })
    .sort((left, right) =>
      left.kind !== right.kind
        ? left.kind === "directory"
          ? -1
          : 1
        : collator.compare(left.label, right.label),
    );
};

const parentOf = (directory: string): string | null =>
  directory ? directory.slice(0, Math.max(directory.lastIndexOf("/"), 0)) : null;

const labelOf = (path: string, projectName: string) =>
  path.slice(path.lastIndexOf("/") + 1) || projectName;

type FileBreadcrumbsStep = Component.Update<
  FileBreadcrumbsModel,
  FileBreadcrumbsMessage,
  FileBreadcrumbsEvents,
  FileBreadcrumbsProps
>;

const browse = ($: FileBreadcrumbsStep, root: string, directory: string) => {
  const step = $.evolve({ menu: { root, directory } });
  return $.model.listings[directory] === undefined || $.model.failed[directory] === true
    ? step.run(ListFolder.make({ cwd: $.props.cwd, directory }))
    : step;
};

const CRUMB = "block max-w-40 truncate rounded-sm px-0.5";

/** apps/web's FileBreadcrumbs: the project, then each folder with a menu of its contents. */
export const FileBreadcrumbsNoDeps = Html.component({
  name: "FileBreadcrumbs",
  props: FileBreadcrumbsProps,
  model: FileBreadcrumbsModel,
  message: FileBreadcrumbsMessage,
  events: FileBreadcrumbsEvents,
  reads: { i18n: I18n },
  restore: false,
}).make({
  init: () => ({ menu: null, listings: {}, failed: {}, tooltip: null }),
  update: {
    RequestedOpenFolderMenu: ($, { root }) => browse($, root, root),
    RequestedCloseFolderMenu: ($) => $.evolve({ menu: null }),
    PickedFolderMenuItem: ($, { value }) => {
      const menu = $.model.menu;
      if (menu === null) return $;
      const [kind, ...rest] = value.split(":");
      const path = rest.join(":");
      if (kind === "file") {
        return $.evolve({ menu: null }).emit(FileBreadcrumbsEvents.RequestedOpenFile({ path }));
      }
      return kind === "dir" || kind === "back" ? browse($, menu.root, path) : $;
    },
    SucceededListFolder: ($, { directory, listing }) =>
      $.evolve({
        listings: (prev) => ({ ...prev, [directory]: listing }),
        failed: (prev) => ({ ...prev, [directory]: false }),
      }),
    FailedListFolder: ($, { directory }) =>
      $.evolve({ failed: (prev) => ({ ...prev, [directory]: true }) }),
    RequestedOpenTooltip: ($, { id }) => $.evolve({ tooltip: id }),
    RequestedCloseTooltip: ($, { id }) => $.evolve({ tooltip: closedTooltip($.model.tooltip, id) }),
  },
  view: (h, model) => {
    const props = h.props;
    const m = messagesFor(h.reads.i18n.locale);
    const tips: Tips<FileBreadcrumbsMessage> = {
      openId: model.tooltip,
      onOpen: (id) => FileBreadcrumbsMessage.RequestedOpenTooltip({ id }),
      onClose: (id) => FileBreadcrumbsMessage.RequestedCloseTooltip({ id }),
    };
    const parts = props.relativePath.split("/").filter(Boolean);
    const crumbs = [
      { label: props.projectName, path: "" },
      ...parts.map((part, index) => ({ label: part, path: parts.slice(0, index + 1).join("/") })),
    ];

    const folderMenu = (root: string, label: string) => {
      const open = model.menu?.root === root;
      const directory = open && model.menu !== null ? model.menu.directory : root;
      const listing = model.listings[directory];
      const children = listing ? folderChildren(listing.entries, directory) : [];
      const parent = parentOf(directory);
      const canGoBack =
        directory !== root &&
        parent !== null &&
        (root === "" || parent === root || parent.startsWith(`${root}/`));
      const items = [
        ...(canGoBack && parent !== null
          ? [{ value: `back:${parent}`, label: labelOf(parent, props.projectName) }]
          : []),
        ...children.map((entry) => ({
          value: `${entry.kind === "directory" ? "dir" : "file"}:${entry.path}`,
          label: entry.label,
          checked: entry.kind !== "directory" && entry.path === props.relativePath,
        })),
      ];
      return Menu.Root(h, {
        key: `crumb:${root}`,
        props: { open, items, side: "bottom", align: "start" },
        onEmit: Menu.events(h, {
          onOpen: () => FileBreadcrumbsMessage.RequestedOpenFolderMenu({ root }),
          onClose: () => FileBreadcrumbsMessage.RequestedCloseFolderMenu(),
          onPick: (value) => FileBreadcrumbsMessage.PickedFolderMenuItem({ value }),
        }),
        view: (menu) =>
          h.span.class("contents").children(
            menu
              .trigger({ element: h.button })
              .attr("type", "button")
              .attr("aria-label", m(msg("Browse {folder}", { folder: label })))
              .class(
                "relative mx-0.5 flex h-5 w-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground/60 outline-none pointer-coarse:after:absolute pointer-coarse:after:-inset-3 hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-accent data-popup-open:text-foreground",
              )
              .children(
                LucideIcon(h, ChevronRight, { size: 14 }).attr(
                  "class",
                  "pointer-events-none size-3.5",
                ),
              ),
            Menu.Popup(h, menu).children(
              canGoBack && parent !== null
                ? [
                    Menu.Item(h, menu, { value: `back:${parent}`, closeOnClick: false })
                      .key("back")
                      .children(
                        LucideIcon(h, ArrowLeft, { size: 16 }).attr("aria-hidden", "true"),
                        h.span.class("truncate").children(
                          m(
                            msg("Back to {folder}", {
                              folder: labelOf(parent, props.projectName),
                            }),
                          ),
                        ),
                      ),
                    Menu.Separator(h, menu).key("back-separator"),
                  ]
                : null,
              listing === undefined && model.failed[directory] !== true
                ? h.div
                    .key("loading")
                    .class(
                      "flex min-h-7 items-center gap-2 px-2 py-1 text-sm text-muted-foreground opacity-64",
                    )
                    .children(Spinner(h, { size: 14 }), m(msg("Loading folder…")))
                : listing === undefined
                  ? h.div
                      .key("failed")
                      .class("flex min-h-7 items-center px-2 py-1 text-sm text-muted-foreground")
                      .children(m(msg("This folder is no longer available.")))
                  : children.length === 0
                    ? h.div
                        .key("empty")
                        .class("flex min-h-7 items-center px-2 py-1 text-sm text-muted-foreground")
                        .children(
                          listing.truncated
                            ? m(
                                msg(
                                  "No entries from this folder are available in the partial workspace index.",
                                ),
                              )
                            : m(msg("This folder is empty.")),
                        )
                    : menu.radioGroup(h.div).children(
                        children.map((entry) =>
                          entry.kind === "directory"
                            ? Menu.Item(h, menu, {
                                value: `dir:${entry.path}`,
                                closeOnClick: false,
                              })
                                .key(entry.path)
                                .children(
                                  LucideIcon(h, Folder, { size: 16 }).attr("aria-hidden", "true"),
                                  h.span
                                    .class(
                                      "min-w-0 flex-1 truncate",
                                      entry.ignored ? "text-muted-foreground" : "",
                                    )
                                    .children(entry.label),
                                  LucideIcon(h, ChevronRight, { size: 16 }).attr(
                                    "aria-hidden",
                                    "true",
                                  ),
                                )
                            : Menu.RadioItem(h, menu, { value: `file:${entry.path}` })
                                .key(entry.path)
                                .attr(
                                  "aria-current",
                                  entry.path === props.relativePath ? "page" : undefined,
                                )
                                .children(
                                  h.span
                                    .class("flex min-w-0 items-center gap-2")
                                    .children(
                                      FileTypeIcon(h, entry.path, 16),
                                      h.span
                                        .class(
                                          "min-w-0 flex-1 truncate",
                                          entry.ignored ? "text-muted-foreground" : "",
                                        )
                                        .children(entry.label),
                                    ),
                                ),
                        ),
                      ),
              listing?.truncated === true && children.length > 0
                ? [
                    Menu.Separator(h, menu).key("truncated-separator"),
                    h.div
                      .key("truncated")
                      .class("flex min-h-7 items-center px-2 py-1 text-sm text-muted-foreground")
                      .children(m(msg("Some workspace entries are not shown."))),
                  ]
                : null,
            ),
          ),
      });
    };

    return h.nav
      .attr("aria-label", m(msg("File path")))
      .class("flex h-full")
      .children(
        h.ol.class("flex items-center").children(
          crumbs.map((crumb, index) => {
            const current = index === crumbs.length - 1;
            return h.li
              .key(crumb.path || "project")
              .attr("data-file-crumb", "")
              .attr("data-current-file-crumb", current ? "true" : "false")
              .class("flex min-w-0 shrink-0 items-center")
              .children(
                WithTooltip(h, tips, {
                  id: `crumb:${crumb.path}`,
                  label: crumb.path || props.projectName,
                  trigger: (tooltip) =>
                    tooltip
                      .trigger(h.button)
                      .attr("type", "button")
                      .attr("tabindex", "-1")
                      .attr("aria-current", current ? "page" : undefined)
                      .class(
                        CRUMB,
                        "cursor-default text-left outline-none",
                        current ? "font-medium text-foreground" : "text-muted-foreground",
                      )
                      .children(crumb.label),
                }),
                current ? null : folderMenu(crumb.path, crumb.label),
              );
          }),
        ),
      );
  },
});

export const FileBreadcrumbs = FileBreadcrumbsNoDeps.pipe(
  Component.provide(ListFolder.layer.pipe(Layer.provide(FileQueries.layer))),
);
