import { Html } from "effect/ui/html";
import { projectKey, threadKey } from "@t3tools/client-runtime/state/entities";
import type { SnoozePreset } from "@t3tools/client-runtime/state/thread-settled";
import { msg, plural, part, part as gtPart } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  Check,
  CircleAlert,
  Folder,
  FolderGit2,
  TriangleAlert,
  FolderPlus,
  GitBranch,
  Laptop,
  Pin,
  PinOff,
  Search,
  Settings,
} from "lucide";

import {
  Alert,
  Button,
  Dialog,
  Input,
  ListRow,
  LucideIcon,
  type LucideIconNode,
  Menu,
  NativeSelect,
  Popover,
  PreviewCard,
  Spinner,
  ContextMenu,
} from "../../ui/index.ts";

import { Icons } from "../Icons.ts";
import { SidebarIcons } from "./SidebarIcons.ts";
import {
  filterProjectsByQuery,
  includesProject,
  type SidebarProject,
  type SidebarThread,
} from "./sidebarLogic.ts";
import type { SidebarMenuItem } from "./sidebarMenus.ts";
import {
  ProjectBadge,
  RenameInput,
  snoozeTriggerId,
  THREAD_PREVIEW_ID,
  threadOfPreviewTrigger,
  threadPreviewTriggerId,
} from "./SidebarRows.ts";
import { MenuIcon, ProjectAvatar, ProviderGlyph } from "./sidebarVisuals.ts";
import { PullRequestMiniList } from "./sidebarLinkedItems.ts";
import {
  SidebarMessage,
  type SidebarMenu,
  type SidebarModel,
  type UnsentDraft,
} from "./sidebarSchema.ts";

type H = Html.H<SidebarMessage>;

export const AddProjectInput = Html.ref("SidebarAddProjectInput", "input");
export const CustomSnoozeInput = Html.ref("SidebarCustomSnoozeInput", "input");
/** A project filter row, by `projectKey`: the arrow keys scroll the active one into view. */
export const ProjectScopeRow = Html.ref("SidebarProjectScopeRow", "div");
const projectRowId = (key: string) => `sidebar-project-scope-${encodeURIComponent(key)}`;

function kitItems(items: ReadonlyArray<SidebarMenuItem>) {
  return items.map((item) => ({
    value: item.id,
    label: item.label,
    disabled: item.disabled,
    checked: item.checked,
  }));
}

function MenuEntryContent(h: H, item: SidebarMenuItem) {
  return [
    item.checked === undefined && item.icon !== undefined ? MenuIcon(h, item.icon) : null,
    h.span.class("min-w-0 flex-1 truncate").children(item.label),
    item.detail === undefined ? null : Menu.Detail(h).children(item.detail),
  ];
}

function LeafEntry(h: H, menu: Menu.MenuParts, item: SidebarMenuItem) {
  return item.checked !== undefined
    ? Menu.CheckboxItem(h, menu, { value: item.id, closeOnClick: true })
        .attr("aria-label", item.label)
        .children(MenuEntryContent(h, item))
    : Menu.Item(h, menu, {
        value: item.id,
        variant: item.destructive ? "destructive" : "default",
      })
        .attr("aria-label", item.label)
        .children(MenuEntryContent(h, item));
}

function SeparatorBefore(h: H, menu: Menu.MenuParts, item: SidebarMenuItem, index: number) {
  return item.separatorBefore && index > 0 ? Menu.Separator(h, menu).key(`sep:${item.id}`) : null;
}

function SidebarSubmenu(h: H, parent: Menu.MenuParts, item: SidebarMenuItem, owner: SidebarMenu) {
  const children = item.children ?? [];
  return Menu.Root(h, {
    key: item.id,
    props: { open: owner.submenu === item.id, items: kitItems(children), parentItem: item.id },
    onEmit: Menu.events(h, {
      onOpen: () => SidebarMessage.OpenedSubmenu({ menuItemId: item.id }),
      onClose: () => SidebarMessage.ClosedSubmenu(),
      // Picking in a submenu also closes the root, which may land first; carry the menu along.
      onPick: (value) => SidebarMessage.PickedSubmenuItem({ menuItemId: value, menu: owner }),
    }),
    view: (submenu) =>
      h.div.class("contents").children(
        Menu.SubmenuTrigger(h, parent, submenu, {
          value: item.id,
          onOpen: SidebarMessage.OpenedSubmenu({ menuItemId: item.id }),
        })
          .attr("aria-label", item.label)
          .children(MenuEntryContent(h, item), Menu.SubmenuChevron(h)),
        Menu.Popup(h, submenu, { maxHeight: "70vh", maxWidth: "available" })
          .attr("aria-label", item.label)
          .class("w-max")
          .children(
            children.flatMap((child, index) => [
              SeparatorBefore(h, submenu, child, index),
              LeafEntry(h, submenu, child),
            ]),
          ),
      ),
  });
}

/** A context menu at the pointer, with one level of submenus beside it. */
export function SidebarContextMenu(
  h: H,
  menu: SidebarMenu,
  items: ReadonlyArray<SidebarMenuItem>,
  label: string,
) {
  const submenuIds = new Set(items.filter((item) => item.children).map((item) => item.id));
  return Menu.Root(h, {
    key: `${menu.target}:${menu.target === "project" ? projectKey(menu.project) : threadKey(menu.thread)}`,
    props: {
      open: true,
      items: kitItems(items),
      anchor: { x: menu.x, y: menu.y, width: 0, height: 0 },
      sideOffset: 0,
      side: "bottom",
      align: "start",
    },
    onEmit: Menu.events(h, {
      onClose: () => SidebarMessage.DismissedMenu(),
      onPick: (value) =>
        submenuIds.has(value) ? undefined : SidebarMessage.PressedMenuItem({ menuItemId: value }),
    }),
    view: (root) =>
      ContextMenu.Popup(h, root, { maxWidth: "available" })
        .attr("aria-label", label)
        .class("w-max")
        .children(
          items.flatMap((item, index) => [
            SeparatorBefore(h, root, item, index),
            item.children !== undefined
              ? SidebarSubmenu(h, root, item, menu)
              : LeafEntry(h, root, item),
          ]),
        ),
  });
}

const SCOPE_ROW =
  "group/scope-row flex min-h-8 w-full cursor-pointer select-none items-center gap-2 rounded-sm px-2 py-1 text-left text-base outline-none hover:bg-foreground/[0.09] focus-visible:bg-foreground/[0.09] data-highlighted:bg-foreground/[0.09] sm:min-h-7 sm:text-sm";

/** apps/web's ProjectScopeRowIcon badge: a check on the row's icon when it's in the filter. */
function ScopeCheck(h: H, selected: boolean) {
  return (
    selected &&
    h.span
      .class(
        "pointer-events-none absolute -right-1 -bottom-1 grid size-3 place-items-center rounded-full bg-primary ring-2 ring-popover",
      )
      .children(
        LucideIcon(h, Check, { size: 8, strokeWidth: 4 }).attr(
          "class",
          "size-2 text-primary-foreground",
        ),
      )
  );
}

// Keeps "Add project" and "All projects" as tall as the project rows.
const ActionSpacer = (h: H) => h.span.class("ml-auto size-7 shrink-0 sm:size-6");

function ScopeRowAction(h: H, title: string, onPress: SidebarMessage, icon: LucideIconNode) {
  return Button(h, { variant: "ghost-muted", size: "icon-xs", onPress })
    .attr("tabindex", "-1")
    .attr("aria-hidden", "true")
    .attr("title", title)
    .children(LucideIcon(h, icon, { size: 14 }).attr("class", "size-3.5"));
}

/** apps/web's project scope combobox popup: a search field over Add project, All projects and the projects. */
export function ProjectScopePopover(
  h: H,
  m: M,
  model: SidebarModel,
  projects: ReadonlyArray<SidebarProject>,
  popover: Pick<Popover.PopoverParts, "portal" | "positioner" | "popup">,
) {
  const visible = filterProjectsByQuery(projects, model.projectQuery);
  const active = visible.some((project) => projectKey(project.ref) === model.projectActive)
    ? model.projectActive
    : null;
  const scope = model.projectScope;
  const inScope = (project: SidebarProject) => includesProject(scope, project.ref);
  return Popover.Content(h, popover, {
    padding: "none",
    popupClass: "flex w-[min(18rem,var(--available-width))] flex-col overflow-hidden",
    children: [
      h.label.class("block min-w-0 shrink-0 cursor-text px-3 pt-2.5").children(
        h.div
          .class(
            "relative -translate-y-px border-b border-border/70 pb-1.5 transition-colors focus-within:border-ring",
          )
          .children(
            LucideIcon(h, Search, { size: 16 }).attr(
              "class",
              "pointer-events-none absolute top-1.5 left-0 size-4 shrink-0 text-muted-foreground/55",
            ),
            h.input
              .attr("type", "text")
              .attr("aria-label", m(msg("Search projects")))
              .attr("placeholder", m(msg("Search projects...")))
              .attr("autocomplete", "off")
              .attr("role", "combobox")
              .attr("aria-expanded", "true")
              .attr("aria-activedescendant", active === null ? undefined : projectRowId(active))
              .attr("spellcheck", "false")
              .class(
                "h-7.5 w-full min-w-0 bg-transparent ps-5 font-sans text-sm leading-7.5 text-foreground outline-none placeholder:text-placeholder sm:h-6.5 sm:leading-6.5",
              )
              .value(model.projectQuery)
              .on("input", ({ value }) => SidebarMessage.UpdatedProjectQuery({ value }))
              .on(
                "keydown",
                ({ key, shift }) =>
                  key === "Enter" || key === "Escape" || key === "ArrowDown" || key === "ArrowUp"
                    ? SidebarMessage.PressedProjectQueryKey({ key, shift })
                    : undefined,
                { preventDefault: true },
              ),
          ),
      ),
      visible.length === 0 &&
        model.projectQuery.trim().length > 0 &&
        h.div
          .attr("role", "status")
          .class("p-2 text-center text-base text-muted-foreground sm:text-sm")
          .children(m(msg("No matching projects."))),
      h.div
        .attr("role", "listbox")
        .attr("aria-multiselectable", "true")
        .attr("aria-label", m(msg("Projects")))
        .class("max-h-[min(var(--available-height),23rem)] overflow-y-auto overscroll-contain p-1")
        .children(
          model.addProjectPath !== null
            ? h.form
                .class("flex flex-col gap-1.5 p-1")
                .on("submit", () => SidebarMessage.SubmittedAddProject())
                .children(
                  Input(h, {
                    value: model.addProjectPath,
                    size: "sm",
                    onUpdate: (value) => SidebarMessage.UpdatedAddProjectPath({ value }),
                  })
                    .ref(AddProjectInput)
                    .attr("aria-label", m(msg("Project path")))
                    .attr("placeholder", m(msg("Enter project path (e.g. ~/projects/my-app)")))
                    .on(
                      "keydown",
                      ({ key }) =>
                        key === "Escape" ? SidebarMessage.CancelledAddProject() : undefined,
                      { preventDefault: true },
                    ),
                  h.div.class("flex justify-end gap-1").children(
                    Button(h, {
                      variant: "ghost-muted",
                      size: "micro",
                      onPress: SidebarMessage.CancelledAddProject(),
                    }).children(m(msg("Cancel"))),
                    Button(h, {
                      size: "micro",
                      type: "submit",
                      disabled: model.addProjectPath.trim().length === 0,
                    }).children(m(msg("Add project"))),
                  ),
                )
            : h.div
                .attr("role", "option")
                .attr("aria-selected", "false")
                .attr("aria-label", m(msg("Add project")))
                .class(SCOPE_ROW)
                .on("click", SidebarMessage.PressedAddProject())
                .children(
                  LucideIcon(h, FolderPlus, { size: 16 }).attr(
                    "class",
                    "size-4 shrink-0 text-muted-foreground",
                  ),
                  h.span.class("min-w-0 truncate text-sm").children(m(msg("Add project"))),
                  ActionSpacer(h),
                ),
          h.div
            .attr("role", "option")
            .attr("aria-selected", scope.length === 0 ? "true" : "false")
            .attr("aria-label", m(msg("All projects")))
            .class(SCOPE_ROW)
            .on("click", SidebarMessage.SelectedProjectFilter({ project: null }))
            .children(
              h.span
                .class("relative flex shrink-0")
                .children(
                  LucideIcon(h, Folder, { size: 16 }).attr(
                    "class",
                    "size-4 shrink-0 text-muted-foreground",
                  ),
                  ScopeCheck(h, scope.length === 0),
                ),
              h.span.class("min-w-0 truncate text-sm").children(m(msg("All projects"))),
              ActionSpacer(h),
            ),
          visible.map((project) => {
            const pinned = project.pinned === true;
            const pinLabel = pinned
              ? m(msg`Unpin ${{ name: project.title }}`)
              : m(msg`Pin ${{ name: project.title }}`);
            const key = projectKey(project.ref);
            return (
              h.div
                .key(key)
                .ref(ProjectScopeRow.at(key))
                .attr("id", projectRowId(key))
                .attr("data-highlighted", key === active ? "" : undefined)
                .attr("role", "option")
                .attr("aria-selected", inScope(project) ? "true" : "false")
                .attr("aria-label", project.title)
                .class(SCOPE_ROW)
                // Shift+click adds the project to the filter instead of replacing it.
                .on("click", ({ shift }) =>
                  shift
                    ? SidebarMessage.ToggledProjectInFilter({ project: project.ref })
                    : SidebarMessage.SelectedProjectFilter({ project: project.ref }),
                )
                // apps/web: a right-click on a filter row opens the project's settings.
                .on(
                  "contextmenu",
                  () =>
                    SidebarMessage.PressedProjectRowAction({
                      project: project.ref,
                      menuItemId: "project-settings",
                    }),
                  { preventDefault: true },
                )
                .children(
                  h.span
                    .class("relative flex shrink-0")
                    .children(ProjectBadge(h, project), ScopeCheck(h, inScope(project))),
                  h.span.class("min-w-0 truncate text-sm").children(project.title),
                  h.span.class("ml-auto flex shrink-0 items-center").children(
                    h.span.class("invisible flex group-hover/scope-row:visible").children(
                      ScopeRowAction(
                        h,
                        m(msg`Project settings for ${{ project: project.title }}`),
                        SidebarMessage.PressedProjectRowAction({
                          project: project.ref,
                          menuItemId: "project-settings",
                        }),
                        Settings,
                      ),
                    ),
                    h.span
                      .class(
                        "ml-auto flex",
                        !pinned && "opacity-0 group-hover/scope-row:opacity-100",
                      )
                      .children(
                        ScopeRowAction(
                          h,
                          pinLabel,
                          SidebarMessage.PressedProjectRowAction({
                            project: project.ref,
                            menuItemId: pinned ? "unpin" : "pin",
                          }),
                          pinned ? PinOff : Pin,
                        ),
                      ),
                  ),
                )
            );
          }),
        ),
    ],
  });
}

export function ConfirmDialog(h: H, m: M, confirm: NonNullable<SidebarModel["confirm"]>) {
  const removing = confirm.kind === "remove-project";
  const archiving = confirm.kind === "archive-thread";
  const count =
    confirm.kind === "remove-project" ? confirm.projects.length : confirm.threads.length;
  const heading = removing
    ? m(msg`Remove project "${{ label: confirm.title }}"?`)
    : archiving
      ? m(msg`Archive thread "${{ title: confirm.title }}"?`)
      : count === 1
        ? m(msg`Delete thread "${{ title: confirm.title }}"?`)
        : m(
            msg`${plural({ count }, { one: part`Delete ${{ count }} thread?`, other: part`Delete ${{ count }} threads?` })}`,
          );
  const body = removing
    ? m(msg("Its threads stay in the database; the folder on disk is not touched."))
    : archiving
      ? m(msg("You can restore it later from Settings, Archived threads."))
      : count === 1
        ? m(msg("This permanently clears conversation history for this thread."))
        : m(msg("This permanently clears conversation history for these threads."));
  return Dialog.AlertRoot(h, {
    key: "confirm",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => SidebarMessage.CancelledDialog() }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        size: "sm",
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(heading),
            Dialog.Description(h, dialog).children(body),
          ),
          Dialog.Footer(h).children(
            Button(h, {
              variant: "outline",
              size: "sm",
              onPress: SidebarMessage.CancelledDialog(),
            }).children(m(msg("Cancel"))),
            Button(h, {
              variant: archiving ? "default" : "destructive",
              size: "sm",
              onPress: SidebarMessage.ConfirmedDialog(),
            }).children(
              removing
                ? m(msg("Remove"))
                : archiving
                  ? m(msg("Archive"))
                  : m(msg({ context: "verb, delete the thread" })`Delete`),
            ),
          ),
        ],
      }),
  });
}

const SNOOZE_UNITS = [
  { value: "minutes", label: msg("Minutes") },
  { value: "hours", label: msg("Hours") },
  { value: "days", label: msg("Days") },
] as const;

export function CustomSnoozeDialog(h: H, m: M, custom: NonNullable<SidebarModel["customSnooze"]>) {
  return Dialog.Root(h, {
    key: "custom-snooze",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => SidebarMessage.CancelledDialog() }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        size: "sm",
        children: [
          h.form
            .on("submit", () => SidebarMessage.SubmittedCustomSnooze())
            .children(
              Dialog.Header(h).children(Dialog.Title(h, dialog).children(m(msg("Snooze for")))),
              h.div.class("flex gap-2 px-5").children(
                Input(h, {
                  value: custom.amount,
                  size: "sm",
                  width: "w-20",
                  onUpdate: (value) => SidebarMessage.UpdatedCustomSnoozeAmount({ value }),
                })
                  .ref(CustomSnoozeInput)
                  .attr("type", "number")
                  .attr("min", "1")
                  .attr("aria-label", m(msg("Snooze amount"))),
                NativeSelect(h, {
                  label: m(msg("Snooze unit")),
                  value: custom.unit,
                  options: SNOOZE_UNITS.map((unit) => ({
                    value: unit.value,
                    label: m(unit.label),
                  })),
                  size: "sm",
                  onChange: (value) => SidebarMessage.SelectedCustomSnoozeUnit({ value }),
                }).class("flex-1"),
              ),
              Dialog.Footer(h).children(
                Button(h, {
                  variant: "outline",
                  size: "sm",
                  onPress: SidebarMessage.CancelledDialog(),
                }).children(m(msg("Cancel"))),
                Button(h, { size: "sm", type: "submit" }).children(
                  m(msg({ context: "verb, snooze the thread" })`Snooze`),
                ),
              ),
            ),
        ],
      }),
  });
}

export function RenameProjectDialog(h: H, m: M, title: string) {
  return Dialog.Root(h, {
    key: "rename-project",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => SidebarMessage.CancelledDialog() }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        size: "sm",
        children: [
          Dialog.Header(h).children(Dialog.Title(h, dialog).children(m(msg("Rename project")))),
          h.div.class("px-5").children(
            Input(h, {
              value: title,
              size: "sm",
              onUpdate: (value) => SidebarMessage.UpdatedRenameTitle({ value }),
            })
              .ref(RenameInput)
              .attr("aria-label", m(msg("Project name")))
              .on(
                "keydown",
                ({ key }) =>
                  key === "Enter" || key === "Escape"
                    ? SidebarMessage.PressedRenameKey({ key })
                    : undefined,
                { preventDefault: true },
              ),
          ),
          Dialog.Footer(h).children(
            Button(h, {
              variant: "outline",
              size: "sm",
              onPress: SidebarMessage.CancelledDialog(),
            }).children(m(msg("Cancel"))),
            Button(h, {
              size: "sm",
              onPress: SidebarMessage.PressedRenameKey({ key: "Enter" }),
            }).children(m(msg("Save"))),
          ),
        ],
      }),
  });
}

// Short enough to sit beside the dock icons, as in apps/web's SidebarThreadUndoNotice.
const UNDO_SUMMARY = {
  Settled: ({ count }: { readonly count: number }) =>
    msg`${plural({ count }, { "=1": "Settled,", other: gtPart`Settled ${{ count }},` })}`,
  Snoozed: ({ count }: { readonly count: number }) =>
    msg`${plural({ count }, { "=1": "Snoozed,", other: gtPart`Snoozed ${{ count }},` })}`,
  Unpinned: ({ count }: { readonly count: number }) =>
    msg`${plural({ count }, { "=1": "Unpinned,", other: gtPart`Unpinned ${{ count }},` })}`,
  Archived: ({ count }: { readonly count: number }) =>
    msg`${plural({ count }, { "=1": "Archived,", other: gtPart`Archived ${{ count }},` })}`,
} satisfies Record<
  NonNullable<SidebarModel["undo"]>["action"],
  (values: { readonly count: number }) => unknown
>;

// What screen readers hear, as apps/web's announcement.
const UNDO_ANNOUNCEMENT = {
  Settled: ({ count }: { readonly count: number }) =>
    msg`Settled ${plural({ count }, { one: gtPart`${{ count }} thread`, other: gtPart`${{ count }} threads` })}`,
  Snoozed: ({ count }: { readonly count: number }) =>
    msg`Snoozed ${plural({ count }, { one: gtPart`${{ count }} thread`, other: gtPart`${{ count }} threads` })}`,
  Unpinned: ({ count }: { readonly count: number }) =>
    msg`Unpinned ${plural({ count }, { one: gtPart`${{ count }} thread`, other: gtPart`${{ count }} threads` })}`,
  Archived: ({ count }: { readonly count: number }) =>
    msg`Archived ${plural({ count }, { one: gtPart`${{ count }} thread`, other: gtPart`${{ count }} threads` })}`,
} satisfies Record<
  NonNullable<SidebarModel["undo"]>["action"],
  (values: { readonly count: number }) => unknown
>;

export function UndoNotice(
  h: H,
  m: M,
  undo: NonNullable<SidebarModel["undo"]>,
  shortcut: string | null,
) {
  return h.div
    .attr("role", "status")
    .class(
      "flex min-w-0 flex-1 items-center justify-end gap-1 overflow-hidden whitespace-nowrap text-[11px] text-sidebar-muted-foreground",
    )
    .children(
      h.span
        .class("sr-only")
        .children(
          m(
            msg`${{ summary: m(UNDO_ANNOUNCEMENT[undo.action]({ count: undo.count })) }}, ${{ label: shortcut ? m(msg`${{ shortcut }} to undo`) : m(msg("Undo")) }}`,
          ),
        ),
      h.span
        .attr("aria-hidden", "true")
        .class("truncate")
        .children(m(UNDO_SUMMARY[undo.action]({ count: undo.count }))),
      Button(h, { variant: "link", size: "micro", onPress: SidebarMessage.PressedUndo() })
        .attr("aria-label", m(msg("Undo")))
        .attr("title", shortcut ? m(msg`${{ shortcut }} to undo`) : m(msg("Undo")))
        .class("text-foreground")
        .children(
          SidebarIcons.undo(h, 11),
          shortcut ? m(msg`${{ shortcut }} to undo`) : m(msg("Undo")),
        ),
    );
}

export function ErrorNotice(h: H, m: M, message: string) {
  return Alert(h, { variant: "error", size: "sm" })
    .class("relative z-10 mx-2 mb-1 flex items-start gap-2")
    .children(
      h.span.class("min-w-0 flex-1").children(message),
      Button(h, {
        variant: "ghost-destructive",
        size: "icon-micro",
        onPress: SidebarMessage.DismissedError(),
      })
        .attr("aria-label", m(msg("Dismiss error")))
        .children(Icons.x(h, 11)),
    );
}

/** The clock button's preset menu, anchored to the row it was opened from. */
export function SnoozePresetMenu(
  h: H,
  m: M,
  thread: SidebarThread,
  presets: ReadonlyArray<SnoozePreset>,
) {
  const items = [
    ...presets.map((preset) => ({ value: preset.id, label: preset.label })),
    { value: "custom", label: m(msg("Custom…")) },
  ];
  return Menu.Root(h, {
    key: `snooze:${threadKey(thread.ref)}`,
    props: {
      open: true,
      items,
      anchor: snoozeTriggerId(thread.ref),
      side: "bottom",
      align: "end",
    },
    onEmit: Menu.events(h, {
      onClose: () => SidebarMessage.ClosedSnoozeMenu(),
      onPick: (value) => SidebarMessage.PickedSnoozePreset({ thread: thread.ref, presetId: value }),
    }),
    view: (menu) =>
      Menu.Popup(h, menu)
        .attr("aria-label", m(msg("Snooze thread")))
        .class("w-60")
        .children(
          presets.map((preset) =>
            Menu.Item(h, menu, { value: preset.id })
              .attr("aria-label", preset.label)
              .children(
                h.span.class("min-w-0 flex-1 truncate").children(preset.label),
                Menu.Detail(h).children(preset.whenLabel),
              ),
          ),
          presets.length > 0 ? Menu.Separator(h, menu) : null,
          Menu.Item(h, menu, { value: "custom" })
            .attr("aria-label", m(msg("Custom…")))
            .children(m(msg("Custom…"))),
        ),
  });
}

const PREVIEW_ROW = "flex min-w-0 items-center gap-2";
const PREVIEW_TEXT = "min-w-0 truncate text-foreground/75";

/** apps/web's ThreadHoverCard: a glass tooltip with the title over project, machine, branch and model. */
export function ThreadPreviewCard(
  h: H,
  m: M,
  options: {
    readonly thread: SidebarThread | undefined;
    readonly project: SidebarProject | undefined;
    /** The row's project name; grouped rows draw their own project's icon beside the group's name. */
    readonly projectLabel: string | null;
    readonly environmentLabel: string | null;
    readonly driver: string | undefined;
    /** The model's display name from the server config, else its slug. */
    readonly modelLabel: string;
    readonly dark: boolean;
    /** The machine-load note when this thread's agent is among the heaviest on a pressed host. */
    readonly hostPressureNote: string | null;
  },
) {
  const { thread, project } = options;
  const icon = (node: LucideIconNode) =>
    LucideIcon(h, node, { size: 12 }).attr("class", "size-3 shrink-0 stroke-muted-foreground");
  const provider = ProviderGlyph(h, options.driver, options.dark);
  return PreviewCard.Root(h, {
    key: "thread-preview",
    props: {
      open: thread !== undefined,
      id: THREAD_PREVIEW_ID,
      triggerId: thread ? threadPreviewTriggerId(thread.ref) : null,
      side: "right",
      align: "start",
      sideOffset: 14,
    },
    onEmit: (event) => {
      if (event._tag === "RequestedOpen") {
        const opened =
          event.triggerId === null ? undefined : threadOfPreviewTrigger(event.triggerId);
        return opened === undefined
          ? undefined
          : SidebarMessage.RequestedOpenThreadPreview({ thread: opened });
      }
      return event._tag === "RequestedClose"
        ? SidebarMessage.RequestedCloseThreadPreview()
        : undefined;
    },
    view: (previewCard) =>
      h.div
        .class("contents")
        .children(
          previewCard
            .portal(h.div)
            ?.children(
              previewCard
                .positioner(h.div.class("z-[140] max-w-(--available-width)"))
                .children(
                  previewCard
                    .popup(
                      h.div.class(
                        "dropdown-glass relative flex w-max max-w-80 origin-(--transform-origin) rounded-md text-left text-xs leading-snug whitespace-normal text-popover-foreground shadow-xl shadow-black/25 outline-none transition-[scale,opacity] [overflow-wrap:anywhere] data-starting-style:scale-98 data-starting-style:opacity-0 data-ending-style:scale-98 data-ending-style:opacity-0",
                      ),
                    )
                    .children(
                      thread !== undefined &&
                        h.div
                          .class("min-w-0 px-2 py-1")
                          .children(
                            h.div
                              .class("flex min-w-0 max-w-80 flex-col gap-2 px-1 py-2")
                              .children(
                                h.div
                                  .class(
                                    "min-w-0 truncate text-xs leading-tight font-medium text-foreground",
                                  )
                                  .children(thread.title),
                                h.div
                                  .class("grid gap-1.5 pl-0.5 text-xs text-muted-foreground")
                                  .children(
                                    project !== undefined &&
                                      h.div
                                        .class(PREVIEW_ROW)
                                        .children(
                                          ProjectAvatar(h, project, 12),
                                          h.div
                                            .class(PREVIEW_TEXT)
                                            .children(options.projectLabel ?? project.title),
                                        ),
                                    options.environmentLabel !== null &&
                                      h.div
                                        .class(PREVIEW_ROW)
                                        .children(
                                          icon(Laptop),
                                          h.div
                                            .class(PREVIEW_TEXT)
                                            .children(options.environmentLabel),
                                        ),
                                    thread.branch &&
                                      h.div
                                        .class(PREVIEW_ROW)
                                        .children(
                                          icon(GitBranch),
                                          h.div.class(PREVIEW_TEXT).children(thread.branch),
                                        ),
                                    thread.worktreePath &&
                                      h.div
                                        .class(PREVIEW_ROW)
                                        .children(
                                          icon(FolderGit2),
                                          h.div.class(PREVIEW_TEXT).children(thread.worktreePath),
                                        ),
                                    options.hostPressureNote !== null &&
                                      h.div
                                        .class("flex min-w-0 items-start gap-2 text-warning")
                                        .children(
                                          LucideIcon(h, TriangleAlert, { size: 12 }).attr(
                                            "class",
                                            "mt-0.5 size-3 shrink-0 stroke-current",
                                          ),
                                          h.div
                                            .class("min-w-0 flex-1 wrap-break-word")
                                            .children(options.hostPressureNote),
                                        ),
                                    provider !== null &&
                                      h.div
                                        .class(PREVIEW_ROW)
                                        .children(
                                          provider.attr("class", "size-3 shrink-0 opacity-60"),
                                          h.div.class(PREVIEW_TEXT).children(options.modelLabel),
                                        ),
                                    thread.lastError &&
                                      h.div
                                        .class(
                                          PREVIEW_ROW,
                                          thread.lastErrorClass === "usage_limit"
                                            ? "text-warning"
                                            : "text-error",
                                        )
                                        .children(
                                          LucideIcon(h, CircleAlert, { size: 12 }).attr(
                                            "class",
                                            "size-3 shrink-0 stroke-current",
                                          ),
                                          h.div
                                            .class("min-w-0 truncate")
                                            .children(
                                              thread.lastErrorClass === "usage_limit"
                                                ? m(msg("Usage limit reached"))
                                                : m(msg("Error occurred")),
                                            ),
                                        ),
                                  ),
                                (thread.pullRequests?.length ?? 0) > 0 &&
                                  h.div
                                    .class(
                                      "border-t border-border/60 pt-2 pl-0.5 text-xs text-muted-foreground",
                                    )
                                    .children(PullRequestMiniList(h, m, thread, thread.title)),
                              ),
                          ),
                    ),
                ),
            ) ?? null,
        ),
  });
}

export function GuestShareDialog(h: H, m: M, share: NonNullable<SidebarModel["guestShare"]>) {
  return Dialog.Root(h, {
    key: "guest-share",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => SidebarMessage.CancelledDialog() }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        size: "sm",
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(m(msg("Share with guest"))),
            Dialog.Description(h, dialog).children(
              m(
                msg(
                  "The guest sees the thread as you do, including command output and the agent's reasoning. Each message they send waits for you.",
                ),
              ),
            ),
          ),
          Dialog.Panel(h).children(
            share.url === null
              ? share.creating
                ? h.div
                    .class("flex items-center gap-2 text-sm text-muted-foreground")
                    .children(Spinner(h, { size: 14 }), m(msg("Creating...")))
                : [
                    h.p
                      .class("text-sm text-muted-foreground")
                      .children(m(msg("The link works once and expires in 24 hours."))),
                    share.error !== null &&
                      h.p.attr("role", "alert").class("text-sm text-error").children(share.error),
                  ]
              : [
                  Input(h, { value: share.url, size: "sm" })
                    .attr("readonly", "")
                    .attr("aria-label", m(msg("Guest link"))),
                  share.expiresAt !== null &&
                    h.p
                      .class("text-xs text-muted-foreground")
                      .children(
                        m(msg`Expires ${{ time: new Date(share.expiresAt).toLocaleString() }}`),
                      ),
                ],
          ),
          Dialog.Footer(h).children(
            share.url !== null &&
              Button(h, {
                variant: "destructive-outline",
                size: "sm",
                onPress: SidebarMessage.PressedStopGuestShare(),
              }).children(m(msg("Stop sharing"))),
            Button(h, {
              variant: "outline",
              size: "sm",
              onPress: SidebarMessage.CancelledDialog(),
            }).children(m(msg("Close"))),
            share.url !== null
              ? Button(h, { size: "sm", onPress: SidebarMessage.PressedCopyGuestLink() }).children(
                  SidebarIcons.copy(h, 12),
                  m(msg("Copy link")),
                )
              : Button(h, {
                  size: "sm",
                  disabled: share.creating,
                  onPress: SidebarMessage.PressedCreateGuestShare(),
                }).children(m(msg("Create link"))),
          ),
        ],
      }),
  });
}

/** New-thread drafts the composer kept, above the thread list. */
export function DraftBlock(
  h: H,
  drafts: ReadonlyArray<UnsentDraft>,
  /** By `projectKey`, which new-thread drafts are stored under. */
  projectByKey: ReadonlyMap<string, SidebarProject>,
  m: M,
) {
  return drafts.map((draft) => {
    const ofProject =
      draft.projectKey ?? (draft.key.startsWith("new:") ? draft.key.slice("new:".length) : "");
    const project = projectByKey.get(ofProject);
    // apps/web: the count stands in for the text only when the draft has none.
    const attachments =
      draft.preview || draft.attachments === 0
        ? null
        : m(
            msg`${plural({ count: draft.attachments }, { one: part`${{ count: draft.attachments }} attachment`, other: part`${{ count: draft.attachments }} attachments` })}`,
          );
    return h.li
      .key(`draft:${draft.key}`)
      .class("list-none py-0.5")
      .children(
        ListRow(h, {
          tone: "sidebar",
          label: project
            ? m(msg`Open unsent draft in ${{ project: project.title }}`)
            : m(msg("Open unsent draft")),
          onPress: SidebarMessage.PressedOpenDraft({ key: draft.key }),
          icon: h.span
            .class("flex items-center gap-1.5")
            .children(
              h.span.class("inline-flex text-warning-foreground").children(Icons.squarePen(h, 12)),
              ProjectBadge(h, project),
            ),
          title: m(msg("Unsent draft")),
          description: draft.preview || attachments || (project?.title ?? ""),
          revealActions: true,
          actions: Button(h, {
            variant: "ghost-muted",
            size: "icon-micro",
            onPress: SidebarMessage.PressedDiscardDraft({ key: draft.key }),
          })
            .attr("aria-label", m(msg("Discard draft")))
            .children(Icons.x(h, 11)),
          highlight: "warning",
        }),
      );
  });
}
