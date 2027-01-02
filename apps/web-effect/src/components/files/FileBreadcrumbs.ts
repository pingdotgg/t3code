import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import { projectEntryPath, projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import * as Html from "effect/ui/html/Html";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import { ArrowLeft, ChevronRight, Folder, RefreshCw } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { ListDirectory } from "../../queries/ListDirectory.ts";
import type { WorkspaceEntry } from "../../services/FilesApi.ts";
import { LucideIcon, Menu, Spinner, Tooltip } from "../../ui/index.ts";
import { closedTooltip, OpenTooltip, type Tips, WithTooltip } from "../panel/chrome.ts";
import { FileTypeIcon } from "../panel/panelIcons.ts";

export const FileBreadcrumbsProps = Schema.Struct({
  environmentId: EnvironmentId,
  cwd: Schema.String,
  projectName: Schema.String,
  relativePath: Schema.String,
  /** Makes folder crumbs buttons that emit `RequestedNavigateFolder`, as apps/web's are. */
  canNavigateFolder: Schema.optional(Schema.Boolean),
});
export type FileBreadcrumbsProps = typeof FileBreadcrumbsProps.Type;

export const FileBreadcrumbsModel = Schema.Struct({
  /** The crumb whose folder menu is open, by folder path, and the folder it shows now. */
  menu: Schema.NullOr(Schema.Struct({ root: Schema.String, directory: Schema.String })),
  tooltip: OpenTooltip,
});
export type FileBreadcrumbsModel = typeof FileBreadcrumbsModel.Type;

export const FileBreadcrumbsMessage = UiSchema.TaggedEnum({
  RequestedOpenFolderMenu: { root: Schema.String },
  RequestedCloseFolderMenu: {},
  PickedFolderMenuItem: { value: Schema.String },
  PressedFolderMenuKey: { key: Schema.String },
  PressedCrumb: { path: Schema.String },
  RequestedOpenTooltip: { id: Schema.String },
  RequestedCloseTooltip: { id: Schema.String },
});
export type FileBreadcrumbsMessage = typeof FileBreadcrumbsMessage.Type;

export const FileBreadcrumbsEvents = UiSchema.TaggedEnum({
  RequestedOpenFile: { path: Schema.String },
  /** A folder crumb pressed; "" is the workspace root. Only with `canNavigateFolder`. */
  RequestedNavigateFolder: { path: Schema.String },
});
export type FileBreadcrumbsEvents = typeof FileBreadcrumbsEvents.Type;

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

const CRUMB = "block max-w-40 truncate rounded-sm px-0.5";

/** "Retry loading folder": reads the open menu's folder again. */
class RefreshFolder extends Command.Service<RefreshFolder>()("t3/files/RefreshBreadcrumbFolder", {
  args: ListDirectory.args,
  invalidates: (args) => [ListDirectory.entry(args)],
}) {
  static readonly layer = this.toLayer(() => Effect.void);
}

/** The menu's folder one level up, when that stays within the crumb's own folder. */
const backTarget = (root: string, directory: string) => {
  const parent = parentOf(directory);
  return directory !== root &&
    parent !== null &&
    (root === "" || parent === root || parent.startsWith(`${root}/`))
    ? parent
    : null;
};

/** apps/web's FileBreadcrumbs: the project, then each folder with a menu of its contents. */
export const FileBreadcrumbsNoDeps = Html.component({
  name: "FileBreadcrumbs",
  props: FileBreadcrumbsProps,
  model: FileBreadcrumbsModel,
  message: FileBreadcrumbsMessage,
  events: FileBreadcrumbsEvents,
  reads: { i18n: I18n },
  queries: {
    // The open menu's folder. Another folder's kept listing would mislead, so it shows loading.
    folder: {
      query: ListDirectory,
      args: ({ model, props }) =>
        model.menu === null
          ? undefined
          : {
              environmentId: props.environmentId,
              cwd: props.cwd,
              directoryPath: model.menu.directory,
            },
      dropPrevious: true,
    },
  },
}).make({
  init: () => ({ menu: null, tooltip: null }),
  update: {
    RequestedOpenFolderMenu: ($, { root }) => $.evolve({ menu: { root, directory: root } }),
    RequestedCloseFolderMenu: ($) => $.evolve({ menu: null }),
    PickedFolderMenuItem: ($, { value }) => {
      const menu = $.model.menu;
      if (menu === null) return $;
      const [kind, ...rest] = value.split(":");
      const path = rest.join(":");
      if (kind === "file") {
        return $.evolve({ menu: null }).emit(
          FileBreadcrumbsEvents.RequestedOpenFile({ path: projectPanelPath(path) }),
        );
      }
      if (kind === "retry") {
        return $.run(
          RefreshFolder.make({
            environmentId: $.props.environmentId,
            cwd: $.props.cwd,
            directoryPath: menu.directory,
          }),
        );
      }
      return kind === "dir" || kind === "back"
        ? $.evolve({ menu: { root: menu.root, directory: path } })
        : $;
    },
    // apps/web: ArrowLeft in a folder menu goes back up a level.
    PressedFolderMenuKey: ($, { key }) => {
      const menu = $.model.menu;
      const back =
        menu === null || key !== "ArrowLeft" ? null : backTarget(menu.root, menu.directory);
      return menu === null || back === null
        ? $
        : $.evolve({ menu: { root: menu.root, directory: back } });
    },
    PressedCrumb: ($, { path }) =>
      $.props.canNavigateFolder === true
        ? $.evolve({ menu: null }).emit(
            FileBreadcrumbsEvents.RequestedNavigateFolder({ path: projectPanelPath(path) }),
          )
        : $,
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
    // apps/web: a file under a folder literally named `~` arrives as `./~/...`; it lists as `~/...`.
    const entryPath = projectEntryPath(props.relativePath);
    const parts = entryPath.split("/").filter(Boolean);
    const crumbs = [
      { label: props.projectName, path: "" },
      ...parts.map((part, index) => ({ label: part, path: parts.slice(0, index + 1).join("/") })),
    ];

    const folderMenu = (root: string, label: string) => {
      const open = model.menu?.root === root;
      const directory = open && model.menu !== null ? model.menu.directory : root;
      const folder = h.queries.folder;
      const listing = open ? Option.getOrUndefined(AsyncResult.value(folder)) : undefined;
      const failed = open && AsyncResult.isFailure(folder);
      const retrying = open && AsyncResult.isWaiting(folder);
      const children = listing ? folderChildren(listing.entries, directory) : [];
      const parent = backTarget(root, directory);
      const canGoBack = parent !== null;
      // apps/web: a folder that never loaded offers a retry; one whose reread failed keeps its
      // entries and adds one below them.
      const retryLabel =
        listing === undefined ? m(msg("Retry loading folder")) : m(msg("Refresh failed. Retry"));
      const items = [
        ...(canGoBack && parent !== null
          ? [{ value: `back:${parent}`, label: labelOf(parent, props.projectName) }]
          : []),
        ...(failed && listing === undefined ? [{ value: "retry:", label: retryLabel }] : []),
        ...children.map((entry) => ({
          value: `${entry.kind === "directory" ? "dir" : "file"}:${entry.path}`,
          label: entry.label,
          checked: entry.kind !== "directory" && entry.path === entryPath,
        })),
        ...(failed && listing !== undefined ? [{ value: "retry:", label: retryLabel }] : []),
      ];
      return Menu.Root(h, {
        key: `crumb:${root}`,
        props: { open, items, side: "bottom", align: "start" },
        onEmit: Menu.events(h, {
          onOpen: () => FileBreadcrumbsMessage.RequestedOpenFolderMenu({ root }),
          onClose: () => FileBreadcrumbsMessage.RequestedCloseFolderMenu(),
          onPick: (value) => FileBreadcrumbsMessage.PickedFolderMenuItem({ value }),
        }),
        view: (menu) => {
          const retryItem = () =>
            Menu.Item(h, menu, { value: "retry:", closeOnClick: false })
              .key("retry")
              .children(
                retrying
                  ? Spinner(h, { size: 16 })
                  : LucideIcon(h, RefreshCw, { size: 16 }).attr("aria-hidden", "true"),
                h.span.class("min-w-0 flex-1 truncate").children(retryLabel),
              );
          return h.span.class("contents").children(
            menu
              .trigger({ element: h.button })
              .attr("type", "button")
              .attr("aria-label", m(msg`Browse ${{ folder: label }}`))
              .class(
                "relative mx-0.5 flex h-5 w-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground/60 outline-none pointer-coarse:after:absolute pointer-coarse:after:-inset-3 hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-accent data-popup-open:text-foreground",
              )
              .children(
                LucideIcon(h, ChevronRight, { size: 14 }).attr(
                  "class",
                  "pointer-events-none size-3.5",
                ),
              ),
            Menu.Popup(h, menu)
              .on(
                "keydown",
                ({ key }) =>
                  key === "ArrowLeft" && canGoBack
                    ? FileBreadcrumbsMessage.PressedFolderMenuKey({ key })
                    : undefined,
                { preventDefault: true },
              )
              .children(
                canGoBack && parent !== null
                  ? [
                      Menu.Item(h, menu, { value: `back:${parent}`, closeOnClick: false })
                        .key("back")
                        .children(
                          LucideIcon(h, ArrowLeft, { size: 16 }).attr("aria-hidden", "true"),
                          h.span
                            .class("truncate")
                            .children(
                              m(msg`Back to ${{ folder: labelOf(parent, props.projectName) }}`),
                            ),
                        ),
                      Menu.Separator(h, menu).key("back-separator"),
                    ]
                  : null,
                listing === undefined && !failed
                  ? h.div
                      .key("loading")
                      .class(
                        "flex min-h-7 items-center gap-2 px-2 py-1 text-sm text-muted-foreground opacity-64",
                      )
                      .children(Spinner(h, { size: 14 }), m(msg("Loading folder…")))
                  : listing === undefined
                    ? retryItem()
                    : children.length === 0
                      ? h.div
                          .key("empty")
                          .class(
                            "flex min-h-7 items-center px-2 py-1 text-sm text-muted-foreground",
                          )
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
                                      .attr("title", entry.path)
                                      .attr("dir", "ltr")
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
                                    entry.path === entryPath ? "page" : undefined,
                                  )
                                  .children(
                                    h.span.class("flex min-w-0 items-center gap-2").children(
                                      FileTypeIcon(h, entry.path, 16),
                                      h.span
                                        .attr("title", entry.path)
                                        .attr("dir", "ltr")
                                        .class(
                                          "min-w-0 flex-1 truncate",
                                          entry.ignored ? "text-muted-foreground" : "",
                                        )
                                        .children(entry.label),
                                    ),
                                  ),
                          ),
                        ),
                failed && listing !== undefined
                  ? [Menu.Separator(h, menu).key("retry-separator"), retryItem()]
                  : null,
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
          );
        },
      });
    };

    return h.nav
      .attr("aria-label", m(msg("File path")))
      .class("flex h-full")
      .children(
        h.ol.class("flex items-center").children(
          crumbs.map((crumb, index) => {
            const current = index === crumbs.length - 1;
            // apps/web: a folder's name reads left to right; the project's name, as named.
            const dir = crumb.path ? "ltr" : "auto";
            return h.li
              .key(crumb.path || "project")
              .attr("data-file-crumb", "")
              .attr("data-current-file-crumb", current ? "true" : "false")
              .class("flex min-w-0 shrink-0 items-center")
              .children(
                WithTooltip(h, tips, {
                  id: `crumb:${crumb.path}`,
                  label: crumb.path ? Tooltip.Path(h, crumb.path) : props.projectName,
                  trigger: (tooltip) =>
                    // apps/web: a folder crumb opens that folder.
                    !current && props.canNavigateFolder === true
                      ? tooltip
                          .trigger(h.button)
                          .attr("type", "button")
                          .class(
                            "relative block max-w-40 cursor-pointer rounded-sm px-0.5 text-left text-muted-foreground outline-none pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-3 hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                          )
                          .on("click", () =>
                            FileBreadcrumbsMessage.PressedCrumb({ path: crumb.path }),
                          )
                          .children(
                            h.span.attr("dir", dir).class("block truncate").children(crumb.label),
                          )
                      : tooltip
                          .trigger(h.button)
                          .attr("type", "button")
                          .attr("tabindex", "-1")
                          .attr("aria-current", current ? "page" : undefined)
                          .attr("dir", dir)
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
  Component.provide(ListDirectory.layer),
  Component.provide(RefreshFolder.layer),
);
