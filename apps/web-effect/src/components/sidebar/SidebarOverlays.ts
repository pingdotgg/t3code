import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import * as Html from "effect/ui/html/Html";
import { PICKER_HIGHLIGHTED_FORCED_COLORS } from "../../ui/internal.ts";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { isPinShortcut } from "../settings/connections/environmentPin.ts";
import { shortcutLabelForCommand } from "../../lib/keybindings.ts";
import { projectKey, threadKey } from "@t3tools/client-runtime/state/entities";
import {
  searchableThreadGroups,
  threadGroupName,
  threadGroupSearch,
} from "@t3tools/client-runtime/state/thread-groups";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import type { SnoozePreset } from "@t3tools/client-runtime/state/thread-settled";
import { markdownProseDirection, textDirection } from "@t3tools/shared/textDirection";
import { msg, plural, part, part as gtPart } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  ArrowRightLeft,
  Check,
  ChevronDown,
  ChevronUp,
  Server,
  CircleAlert,
  Folder,
  FolderPlus,
  ListTree,
  Pin,
  PinOff,
  Search,
  Settings,
  Terminal,
  Undo2,
} from "lucide";

import {
  Alert,
  Button,
  Checkbox,
  PlainButton,
  Dialog,
  InlineButton,
  Input,
  LucideIcon,
  type LucideIconNode,
  Menu,
  Popover,
  PreviewCard,
  ProjectIcon,
  Spinner,
  ContextMenu,
  VirtualList,
} from "../../ui/index.ts";
import { DataProjectIconPicker } from "../settings/DataProjectIconPicker.ts";

import { Icons } from "../Icons.ts";
import { draftIdOfComposerKey } from "./draftSessions.ts";
import { SidebarIcons } from "./SidebarIcons.ts";
import {
  filterProjectsByQuery,
  includesProject,
  type SidebarProject,
  type SidebarThread,
} from "./sidebarLogic.ts";
import type { SidebarMenuItem } from "./sidebarMenus.ts";
import {
  draftCardHeightRem,
  ProjectBadge,
  snoozeTriggerId,
  THREAD_PREVIEW_ID,
  threadOfPreviewTrigger,
  threadPreviewTriggerId,
} from "./SidebarRows.ts";
import { MenuIcon, ProjectAvatar, sidebarTip } from "./sidebarVisuals.ts";
import type { SidebarRowLayout } from "@t3tools/client-runtime/thread-row-layout";
import { PullRequestMiniList } from "./sidebarLinkedItems.ts";
import { draftRowId, ThreadRowRef, treeKeyOf } from "./sidebarTree.ts";
import { SidebarPreviewCheckout } from "./SidebarBranchMismatch.ts";
import { MachineIcon } from "../settings/AgentsMachineIcon.ts";
import { type SubagentBrand, subagentMark } from "../thread/SubagentHoverCard.ts";
import {
  SidebarMessage,
  type SidebarMenu,
  type SidebarModel,
  type SidebarProps,
  type UnsentDraft,
} from "./sidebarSchema.ts";

type H = Html.H<SidebarMessage>;

export const AddProjectInput = Html.ref("SidebarAddProjectInput", "input");
/** A project filter row, by `projectKey`: the arrow keys scroll the active one into view. */
// Keys of the two rows above the projects; a project key never starts with a colon.
const ADD_ROW = ":add-project";
const ALL_ROW = ":all-projects";
const projectRowId = (key: string) => `sidebar-project-scope-${encodeURIComponent(key)}`;

function kitItems(items: ReadonlyArray<SidebarMenuItem>) {
  return items.map((item) => ({
    value: item.id,
    label: item.label,
    disabled: item.disabled,
    checked: item.checked,
  }));
}

function MenuEntryContent<Msg>(h: Html.H<Msg>, item: SidebarMenuItem) {
  return [
    item.checked === undefined && item.icon !== undefined ? MenuIcon(h, item.icon) : null,
    h.span.class("min-w-0 flex-1 truncate").children(item.label),
    item.detail === undefined ? null : Menu.Detail(h).children(item.detail),
  ];
}

function LeafEntry<Msg>(h: Html.H<Msg>, menu: Menu.MenuParts, item: SidebarMenuItem) {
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

function SeparatorBefore<Msg>(
  h: Html.H<Msg>,
  menu: Menu.MenuParts,
  item: SidebarMenuItem,
  index: number,
) {
  return item.separatorBefore && index > 0 ? Menu.Separator(h, menu).key(`sep:${item.id}`) : null;
}

/** What a sidebar menu's choices send: the sidebar's own messages, or a pop-out's that relay them. */
export interface SidebarMenuMessages<Msg> {
  readonly dismissed: () => Msg;
  readonly picked: (menuItemId: string) => Msg;
  readonly openedSubmenu: (menuItemId: string) => Msg;
  readonly closedSubmenu: () => Msg;
  /** Picking in a submenu also closes the root, which may land first; carry the menu along. */
  readonly pickedSubmenuItem: (menuItemId: string, menu: SidebarMenu) => Msg;
}

export const sidebarMenuMessages: SidebarMenuMessages<SidebarMessage> = {
  dismissed: () => SidebarMessage.DismissedMenu(),
  picked: (menuItemId) => SidebarMessage.PressedMenuItem({ menuItemId }),
  openedSubmenu: (menuItemId) => SidebarMessage.OpenedSubmenu({ menuItemId }),
  closedSubmenu: () => SidebarMessage.ClosedSubmenu(),
  pickedSubmenuItem: (menuItemId, menu) => SidebarMessage.PickedSubmenuItem({ menuItemId, menu }),
};

function SidebarSubmenu<Msg>(
  h: Html.H<Msg>,
  parent: Menu.MenuParts,
  item: SidebarMenuItem,
  owner: SidebarMenu,
  on: SidebarMenuMessages<Msg>,
) {
  const children = item.children ?? [];
  return Menu.Root(h, {
    key: item.id,
    props: { open: owner.submenu === item.id, items: kitItems(children), parentItem: item.id },
    onEmit: Menu.events(h, {
      onOpen: () => on.openedSubmenu(item.id),
      onClose: () => on.closedSubmenu(),
      onPick: (value) => on.pickedSubmenuItem(value, owner),
    }),
    view: (submenu) =>
      h.div.class("contents").children(
        Menu.SubmenuTrigger(h, parent, submenu, {
          value: item.id,
          onOpen: on.openedSubmenu(item.id),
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
export function SidebarContextMenu<Msg>(
  h: Html.H<Msg>,
  menu: SidebarMenu,
  items: ReadonlyArray<SidebarMenuItem>,
  label: string,
  on: SidebarMenuMessages<Msg>,
) {
  const submenuIds = new Set(items.filter((item) => item.children).map((item) => item.id));
  return Menu.Root(h, {
    key: `${menu.target}:${menu.target === "project" ? projectKey(menu.project) : menu.target === "draft" ? menu.draft : menu.target === "group" ? `${menu.section}:${menu.groupId}` : threadKey(menu.thread)}`,
    props: {
      open: true,
      items: kitItems(items),
      anchor: { x: menu.x, y: menu.y, width: 0, height: 0 },
      sideOffset: 0,
      side: "bottom",
      align: "start",
    },
    onEmit: Menu.events(h, {
      onClose: () => on.dismissed(),
      onPick: (value) => (submenuIds.has(value) ? undefined : on.picked(value)),
    }),
    view: (root) =>
      // apps/web: a thread's menu gets more room than the popup's default minimum.
      ContextMenu.Popup(h, root, {
        maxWidth: "available",
        ...(menu.target === "thread" ? { minWidth: "176px" as const } : {}),
      })
        .attr("aria-label", label)
        .class("w-max")
        .children(
          items.flatMap((item, index) => [
            SeparatorBefore(h, root, item, index),
            item.children !== undefined
              ? SidebarSubmenu(h, root, item, menu, on)
              : LeafEntry(h, root, item),
          ]),
        ),
  });
}

const SCOPE_ROW = `group/scope-row flex min-h-8 w-full cursor-pointer select-none items-center gap-2 rounded-sm px-2 py-1 text-left text-base outline-none hover:bg-foreground/[0.09] focus-visible:bg-foreground/[0.09] data-highlighted:bg-foreground/[0.09] sm:min-h-7 sm:text-sm ${PICKER_HIGHLIGHTED_FORCED_COLORS}`;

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

/** apps/web's environment filter as the project filter shows it: which machines it lists and hides. */
export const environmentFilterOf = (m: M, filter: SidebarProps["environmentFilter"]) => {
  const environments = filter?.environments ?? [];
  const excluded = filter?.excluded ?? [];
  const selected = environments.filter(
    (environment) => !excluded.includes(environment.environmentId),
  );
  const filtered = selected.length < environments.length;
  const count = selected.length;
  return {
    environments,
    excluded,
    selectedCount: count,
    filtered,
    // apps/web lists the machines once there are two, or while one is hidden.
    shown: environments.length > 1 || filtered,
    label: !filtered
      ? m(msg("All environments"))
      : count === 0
        ? m(msg("No environments"))
        : count === 1
          ? selected[0]!.label
          : m(
              msg`${plural({ count }, { one: part`${{ count }} environments`, other: part`${{ count }} environments` })}`,
            ),
  };
};
type EnvironmentFilter = ReturnType<typeof environmentFilterOf>;

const ENVIRONMENT_ROW =
  "flex min-h-8 cursor-pointer items-center gap-2 rounded-sm px-2 py-1 text-base hover:bg-accent sm:min-h-7 sm:text-sm";

/** apps/web's SidebarEnvironmentFilter: the machines under the project list, each one a checkbox. */
function EnvironmentFilterSection(
  h: H,
  m: M,
  model: SidebarModel,
  filter: EnvironmentFilter,
  machines: Readonly<Record<string, EnvironmentMachineKind>>,
  primaryEnvironmentId: string | null,
) {
  const allSelected = filter.selectedCount === filter.environments.length;
  const expanded = model.environmentFilterExpanded;
  return h.div
    .key("environment-filter")
    .class("shrink-0 border-t border-border/70 p-1")
    .children(
      h.button
        .attr("type", "button")
        .attr("aria-expanded", expanded ? "true" : "false")
        .attr("aria-controls", ENVIRONMENT_FILTER_ID)
        .class(
          "flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1 text-left text-base outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:min-h-7 sm:text-sm",
        )
        .on("click", SidebarMessage.ToggledEnvironmentFilterList())
        .children(
          LucideIcon(h, Server, { size: 16 }).attr(
            "class",
            "size-4 shrink-0 text-muted-foreground",
          ),
          h.span.class("min-w-0 flex-1 truncate").children(filter.label),
          LucideIcon(h, expanded ? ChevronUp : ChevronDown, { size: 14 }).attr(
            "class",
            "size-3.5 shrink-0 text-muted-foreground",
          ),
        ),
      expanded &&
        h.div
          .attr("id", ENVIRONMENT_FILTER_ID)
          .attr("role", "group")
          .attr("aria-label", m(msg("Filter environments")))
          .class("max-h-[min(14rem,calc(var(--available-height)-10rem))] overflow-y-auto")
          .children(
            h.label
              .key("all")
              .class(ENVIRONMENT_ROW)
              .children(
                Checkbox(h, {
                  key: "environment-filter:all",
                  checked: allSelected,
                  indeterminate: !allSelected && filter.selectedCount > 0,
                  label: m(msg("All environments")),
                  onCheckedChange: (checked) =>
                    SidebarMessage.ChangedEnvironmentFilter({
                      excluded: checked
                        ? []
                        : [
                            ...new Set([
                              ...filter.excluded,
                              ...filter.environments.map(
                                (environment) => environment.environmentId,
                              ),
                            ]),
                          ],
                    }),
                }),
                h.span.children(m(msg("All environments"))),
              ),
            ...filter.environments.map((environment) => {
              const id = environment.environmentId;
              return h.label
                .key(id)
                .class(ENVIRONMENT_ROW)
                .children(
                  Checkbox(h, {
                    key: `environment-filter:${id}`,
                    checked: !filter.excluded.includes(id),
                    label: environment.label,
                    onCheckedChange: (checked) =>
                      SidebarMessage.ChangedEnvironmentFilter({
                        excluded: checked
                          ? filter.excluded.filter((candidate) => candidate !== id)
                          : [...filter.excluded, id],
                      }),
                  }),
                  MachineIcon(h, machines[id] ?? "server", 14).attr(
                    "class",
                    "size-3.5 shrink-0 text-muted-foreground",
                  ),
                  h.span
                    .attr("dir", "auto")
                    .class("min-w-0 flex-1 truncate")
                    .children(environment.label),
                  id === primaryEnvironmentId &&
                    h.span.class("text-xs text-muted-foreground").children(m(msg("This machine"))),
                );
            }),
          ),
    );
}

const ENVIRONMENT_FILTER_ID = "sidebar-environment-filter";

/** apps/web's project scope combobox popup: a search field over Add project, All projects and the projects. */
export function ProjectScopePopover(
  h: H,
  m: M,
  model: SidebarModel,
  projects: ReadonlyArray<SidebarProject>,
  popover: Pick<Popover.PopoverParts, "portal" | "positioner" | "popup">,
  keybindings: ResolvedKeybindingsConfig,
  environmentFilter: EnvironmentFilter,
  machines: Readonly<Record<string, EnvironmentMachineKind>>,
  primaryEnvironmentId: string | null,
) {
  const visible = filterProjectsByQuery(projects, model.projectQuery);
  const active = visible.some((project) => projectKey(project.ref) === model.projectActive)
    ? model.projectActive
    : null;
  const activeProject = visible.find((project) => projectKey(project.ref) === active);
  const pinShortcut = shortcutLabelForCommand("thread.pin", { keybindings });
  const scope = model.projectScope;
  const inScope = (project: SidebarProject) => includesProject(scope, project.ref);
  // apps/web: a typed search shows only the matching projects.
  const fixedRows = model.projectQuery.trim().length > 0 ? [] : [ADD_ROW, ALL_ROW];
  const rowKeys = [...fixedRows, ...visible.map((project) => projectKey(project.ref))];
  const activeIndex = active === null ? -1 : rowKeys.indexOf(active);
  const addRow = () =>
    model.addProjectPath !== null
      ? h.div.attr("role", "none").children(
          h.form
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
          );
  const allRow = () =>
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
      );
  const projectRow = (project: SidebarProject) => {
    const pinned = project.pinned === true;
    const pinAction = pinned
      ? m(msg`Unpin ${{ name: project.title }}`)
      : m(msg`Pin ${{ name: project.title }}`);
    const pinLabel =
      pinShortcut === null
        ? pinAction
        : m(msg`${{ action: pinAction }} (${{ shortcut: pinShortcut }})`);
    const key = projectKey(project.ref);
    return (
      h.div
        .key(key)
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
          h.span
            .class("min-w-0 truncate text-sm")
            .attr("dir", textDirection(project.title))
            .children(project.title),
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
              .class("ml-auto flex", !pinned && "opacity-0 group-hover/scope-row:opacity-100")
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
  };
  return Popover.Content(h, popover, {
    padding: "none",
    popupClass: `flex w-[min(18rem,var(--available-width))] flex-col overflow-hidden${
      environmentFilter.shown ? " max-h-(--available-height)" : ""
    }`,
    popupAttributes: { "aria-label": m(msg("Projects")) },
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
                (press) =>
                  // apps/web: the thread pin shortcut pins the highlighted project.
                  activeProject !== undefined && isPinShortcut(press, keybindings)
                    ? SidebarMessage.PressedProjectRowAction({
                        project: activeProject.ref,
                        menuItemId: activeProject.pinned === true ? "unpin" : "pin",
                        held: press.repeat,
                      })
                    : press.key === "Enter" ||
                        press.key === "Escape" ||
                        press.key === "ArrowDown" ||
                        press.key === "ArrowUp"
                      ? SidebarMessage.PressedProjectQueryKey({
                          key: press.key,
                          shift: press.shift,
                        })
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
      // As apps/web's VirtualizedComboboxList: only the rows near the visible ones render, so a
      // key press with a thousand projects redraws a screenful.
      VirtualList.Root(h, {
        key: "project-scope-rows",
        props: {
          keys: rowKeys,
          itemSize: 32,
          initialCount: 16,
          overscan: 6,
          ...(activeIndex >= 0 ? { keepRange: [activeIndex, activeIndex + 1] } : {}),
          scrollTo:
            active !== null
              ? {
                  target: VirtualList.ScrollTarget.Key({ key: active }),
                  align: "nearest",
                  id: active,
                }
              : {
                  target: VirtualList.ScrollTarget.Offset({ offset: 0 }),
                  id: `query:${model.projectQuery.trim()}`,
                },
        },
        view: (virtualList) =>
          VirtualList.Viewport(h, virtualList)
            .class("max-h-[min(var(--available-height),23rem)] p-1")
            .children(
              VirtualList.List(h, virtualList)
                .attr("role", "listbox")
                .attr("aria-multiselectable", "true")
                .attr("aria-label", m(msg("Projects")))
                .children(
                  virtualList.items.map((index) => {
                    const key = rowKeys[index]!;
                    const project =
                      key === ADD_ROW || key === ALL_ROW
                        ? undefined
                        : visible[index - fixedRows.length];
                    return virtualList.item({
                      element:
                        key === ADD_ROW
                          ? addRow().key(key)
                          : project === undefined
                            ? allRow().key(key)
                            : projectRow(project),
                      index,
                    });
                  }),
                ),
            ),
      }),
      environmentFilter.shown &&
        EnvironmentFilterSection(h, m, model, environmentFilter, machines, primaryEnvironmentId),
    ],
  });
}

export function ConfirmDialog(h: H, m: M, confirm: NonNullable<SidebarModel["confirm"]>) {
  const archiving = confirm.kind === "archive-thread";
  const unpinning = confirm.kind === "unpin-threads";
  const count = confirm.threads.length;
  const heading = unpinning
    ? count === 1
      ? m(msg`Unpin thread "${{ title: confirm.title }}"?`)
      : m(
          msg`${plural({ count }, { one: part`Unpin ${{ count }} thread?`, other: part`Unpin ${{ count }} threads?` })}`,
        )
    : archiving
      ? m(msg`Archive thread "${{ title: confirm.title }}"?`)
      : count === 1
        ? m(msg`Delete thread "${{ title: confirm.title }}"?`)
        : m(
            msg`${plural({ count }, { one: part`Delete ${{ count }} thread?`, other: part`Delete ${{ count }} threads?` })}`,
          );
  const body = unpinning
    ? count === 1
      ? m(msg("This will move the thread out of your pinned section."))
      : m(msg("This will move these threads out of your pinned section."))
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
              variant: archiving || unpinning ? "default" : "destructive",
              size: "sm",
              onPress: SidebarMessage.ConfirmedDialog(),
            }).children(
              unpinning
                ? m(msg({ context: "verb, unpin the thread" })`Unpin`)
                : archiving
                  ? m(msg("Archive"))
                  : m(msg({ context: "verb, delete the thread" })`Delete`),
            ),
          ),
        ],
      }),
  });
}

const UNDO_SUMMARY = {
  Settled: ({ count }: { readonly count: number }) =>
    msg`${plural({ count }, { "=1": "Settled,", other: gtPart`Settled ${{ count }},` })}`,
  Snoozed: ({ count }: { readonly count: number }) =>
    msg`${plural({ count }, { "=1": "Snoozed,", other: gtPart`Snoozed ${{ count }},` })}`,
  Unpinned: ({ count }: { readonly count: number }) =>
    msg`${plural({ count }, { "=1": "Unpinned,", other: gtPart`Unpinned ${{ count }},` })}`,
  Archived: ({ count }: { readonly count: number }) =>
    msg`${plural({ count }, { "=1": "Archived,", other: gtPart`Archived ${{ count }},` })}`,
  Discarded: ({ count }: { readonly count: number }) =>
    msg`${plural({ count }, { "=1": "Discarded,", other: gtPart`Discarded ${{ count }},` })}`,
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
  Discarded: ({ count }: { readonly count: number }) =>
    msg`Discarded ${plural({ count }, { one: gtPart`${{ count }} draft`, other: gtPart`${{ count }} drafts` })}`,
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
  const label = shortcut ? m(msg`${{ shortcut }} to undo`) : m(msg("Undo"));
  return h.div
    .attr("role", "status")
    .class("@container flex min-w-0 flex-1")
    .children(
      h.span
        .class("sr-only")
        .children(
          m(
            msg`${{ summary: m(UNDO_ANNOUNCEMENT[undo.action]({ count: undo.count })) }}, ${{ label }}`,
          ),
        ),
      // apps/web's reversed wrap: a summary that does not fit beside the button drops to a
      // second line that overflow hides, instead of truncating mid-word.
      h.div
        .class(
          "flex h-6 min-w-0 flex-1 flex-row-reverse flex-wrap gap-x-1 overflow-hidden text-2xs leading-6 whitespace-nowrap text-sidebar-muted-foreground transition-opacity duration-200 ease-out starting:opacity-0",
        )
        .children(
          InlineButton(h, { onPress: SidebarMessage.PressedUndo() })
            .attr("aria-label", m(msg("Undo")))
            .attr("title", label)
            .class("min-w-0 shrink!")
            .children(
              // The icon's negative margin cancels its width, so beside the label it sits in
              // clipped space; once the label wraps away, the icon shows.
              h.span
                .class("flex h-6 min-w-0 flex-wrap justify-end overflow-hidden")
                .children(
                  LucideIcon(h, Undo2, { size: 16 }).attr(
                    "class",
                    "-ml-4 h-6 w-4 @max-[1rem]:invisible",
                  ),
                  h.span.children(label),
                ),
            ),
          h.span
            .attr("aria-hidden", "true")
            .children(m(UNDO_SUMMARY[undo.action]({ count: undo.count }))),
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

const DISMISS_WOKE = "dismiss-woke";

/** The clock button's preset menu, anchored to the row it was opened from. */
export function SnoozePresetMenu(
  h: H,
  m: M,
  thread: SidebarThread,
  presets: ReadonlyArray<SnoozePreset>,
  /** The row shows Woke: apps/web's menu leads with dismissing it. */
  woke = false,
) {
  const dismissWoke = m(msg("Dismiss Woke notification"));
  const items = [
    ...(woke ? [{ value: DISMISS_WOKE, label: dismissWoke }] : []),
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
      onPick: (value) =>
        value === DISMISS_WOKE
          ? SidebarMessage.PressedDismissWoke({ thread: thread.ref })
          : SidebarMessage.PickedSnoozePreset({ thread: thread.ref, presetId: value }),
    }),
    view: (menu) =>
      Menu.Popup(h, menu)
        .attr("aria-label", m(msg("Snooze thread")))
        .class("w-60")
        .children(
          woke &&
            Menu.Item(h, menu, { value: DISMISS_WOKE })
              .attr("aria-label", dismissWoke)
              .children(dismissWoke),
          woke && Menu.Separator(h, menu),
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

/** apps/web's terminalProcessLabel. */
const terminalProcessLabel = (count: number, m: M) =>
  m(
    msg`${plural(
      { count },
      {
        one: part`${{ count }} terminal process running`,
        other: part`${{ count }} terminal processes running`,
      },
    )}`,
  );

/**
 * apps/web's SidebarThreadTooltip in its ThreadHoverCard: the title over project, machine,
 * checkout, model, earlier providers, running terminals and the last error, with the linked
 * pull requests below.
 */
export function ThreadPreviewCard(
  h: H,
  m: M,
  options: {
    readonly thread: SidebarThread | undefined;
    readonly project: SidebarProject | undefined;
    /** The row's project name; grouped rows draw their own project's icon beside the group's name. */
    readonly projectLabel: string | null;
    readonly environmentLabel: string | null;
    readonly machineKind: EnvironmentMachineKind;
    /** The thread's provider instance as its machine names it; null when the machine doesn't know it. */
    readonly brand: SubagentBrand | null;
    /** The model's display name from the server config, else its slug. */
    readonly modelLabel: string;
    /** The earlier providers' names, for "Handed off from". */
    readonly previousProviders: ReadonlyArray<string>;
    readonly runningTerminals: number;
    /** The machine-load note when this thread's agent is among the heaviest on a pressed host. */
    readonly hostPressureNote: string | null;
    /** The folder the thread works in, read live while the card is open. */
    readonly checkout: {
      readonly cwd: string | null;
      readonly tracksFolders: boolean;
      /** A local thread's branch, compared with its project's checkout. */
      readonly comparedBranch: string | null;
    };
    /** The thread's machine answered, so its pull requests are listed (apps/web's gate). */
    readonly listsPullRequests: boolean;
  },
) {
  const { thread, project, brand } = options;
  const icon = (node: LucideIconNode) =>
    LucideIcon(h, node, { size: 12 }).attr("class", "size-3 shrink-0 stroke-muted-foreground");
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
      h.div.class("contents").children(
        previewCard.portal(h.div)?.children(
          previewCard.positioner(h.div.class("z-[140] max-w-(--available-width)")).children(
            previewCard
              .popup(
                h.div.class(
                  "dropdown-glass relative flex w-max max-w-80 origin-(--transform-origin) rounded-md text-left text-xs leading-snug whitespace-normal text-popover-foreground shadow-xl shadow-black/25 outline-none transition-[scale,opacity] [overflow-wrap:anywhere] data-starting-style:scale-98 data-starting-style:opacity-0 data-ending-style:scale-98 data-ending-style:opacity-0",
                ),
              )
              .children(
                thread !== undefined &&
                  h.div.class("min-w-0 px-2 py-1").children(
                    h.div.class("flex min-w-0 max-w-80 flex-col gap-2 px-1 py-2").children(
                      h.div
                        .class("min-w-0 truncate text-xs leading-tight font-medium text-foreground")
                        .attr("dir", textDirection(thread.title))
                        .children(thread.title),
                      h.div.class("grid gap-1.5 pl-0.5 text-xs text-muted-foreground").children(
                        options.projectLabel !== null &&
                          h.div
                            .class(PREVIEW_ROW)
                            .children(
                              project !== undefined && ProjectAvatar(h, project, 12),
                              h.div
                                .class(PREVIEW_TEXT)
                                .attr("dir", textDirection(options.projectLabel))
                                .children(options.projectLabel),
                            ),
                        options.environmentLabel !== null &&
                          h.div
                            .class(PREVIEW_ROW)
                            .children(
                              MachineIcon(h, options.machineKind, 12).attr(
                                "class",
                                "size-3 shrink-0 stroke-muted-foreground",
                              ),
                              h.div
                                .class(PREVIEW_TEXT)
                                .attr("dir", textDirection(options.environmentLabel))
                                .children(options.environmentLabel),
                            ),
                        SidebarPreviewCheckout(h, {
                          key: `preview-checkout:${threadKey(thread.ref)}`,
                          props: {
                            environmentId: thread.ref.environmentId,
                            cwd: options.checkout.cwd,
                            branch: thread.branch,
                            worktreePath: thread.worktreePath ?? null,
                            tracksFolders: options.checkout.tracksFolders,
                            comparedBranch: options.checkout.comparedBranch,
                            hostPressureNote: options.hostPressureNote,
                          },
                        }),
                        brand !== null &&
                          h.div.class(PREVIEW_ROW).children(
                            // apps/web shows the instance badge as a plain dot, and only in an accent.
                            subagentMark(
                              h,
                              {
                                ...brand,
                                showBadge: brand.showBadge && brand.accentColor !== undefined,
                              },
                              { size: 12, badge: "dot" },
                            ).class("opacity-60"),
                            h.div
                              .class(PREVIEW_TEXT)
                              .children(
                                brand.showBadge
                                  ? `${options.modelLabel} · ${brand.displayName}`
                                  : options.modelLabel,
                              ),
                          ),
                        options.previousProviders.length > 0 &&
                          h.div
                            .class(PREVIEW_ROW)
                            .children(
                              icon(ArrowRightLeft),
                              h.div
                                .class(PREVIEW_TEXT)
                                .children(
                                  m(
                                    msg`Handed off from ${{ providers: options.previousProviders.join(", ") }}`,
                                  ),
                                ),
                            ),
                        options.runningTerminals > 0 &&
                          h.div
                            .class(PREVIEW_ROW)
                            .children(
                              LucideIcon(h, Terminal, { size: 12 })
                                .attr("aria-hidden", "true")
                                .attr(
                                  "class",
                                  "size-3 shrink-0 text-teal-600 dark:text-teal-300/90",
                                ),
                              h.div
                                .class(PREVIEW_TEXT)
                                .children(terminalProcessLabel(options.runningTerminals, m)),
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
                      options.listsPullRequests &&
                        visibleThreadPullRequests(thread.pullRequests ?? []).length > 0 &&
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
                    .attr("aria-label", m(msg("Guest link")))
                    .attr("data-broadcast-field", ""),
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

/**
 * apps/web's ThreadGroupDialog: name a group to add threads to, joining a listed one by its name or
 * a press; or rename a group, or ungroup its threads.
 */
export function ThreadGroupDialog(
  h: H,
  m: M,
  dialog: NonNullable<SidebarModel["groupDialog"]>,
  groups: ReadonlyArray<ThreadGroup>,
  /** Edit group's preview count: the group's loaded members. */
  memberCount = 0,
) {
  const removing = dialog.kind === "dissolve";
  const name = threadGroupName(dialog.name) ?? "";
  const named =
    dialog.kind === "add"
      ? groups.find((group) => group.name.toLowerCase() === name.toLowerCase())
      : undefined;
  const title =
    dialog.kind === "rename"
      ? m(msg("Edit group"))
      : removing
        ? m(msg("Ungroup threads"))
        : m(msg("Add to group"));
  // Groups that do not already hold every thread, matching the typed text.
  const matchesSearch = threadGroupSearch(name);
  const joinable =
    dialog.kind === "add"
      ? searchableThreadGroups(groups)
          .filter(matchesSearch)
          .map(({ group }) => group)
      : [];
  // apps/web's ThreadGroupIconEditor: the picker sits in the dialog and keeps its own draft.
  const picker =
    dialog.kind === "rename"
      ? DataProjectIconPicker(h, {
          key: "thread-group-icon",
          props: {
            projectName: dialog.group?.name ?? "",
            current: dialog.icon ?? null,
            forGroup: true,
            inline: true,
          },
          onEmit: {
            Changed: ({ icon }) => SidebarMessage.ChangedGroupIcon({ icon }),
            Picked: () => undefined,
            Cancelled: () => undefined,
          },
        })
      : null;
  return Dialog.Root(h, {
    key: "thread-group",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => SidebarMessage.ClosedGroupDialog() }),
    view: (parts) =>
      Dialog.Content(h, parts, {
        size: dialog.kind === "rename" ? "xl" : "md",
        children: [
          h.form
            .class("flex min-h-0 flex-col")
            .on("submit", () => SidebarMessage.SubmittedGroupDialog({}), { preventDefault: true })
            .children(
              Dialog.Header(h).children(
                Dialog.Title(h, parts).children(
                  h.span
                    .class("flex items-center gap-2")
                    .children(LucideIcon(h, ListTree, { size: 16 }), title),
                ),
                removing &&
                  Dialog.Description(h, parts).children(
                    m(msg("Threads stay in their current lists.")),
                  ),
                dialog.kind === "rename" &&
                  Dialog.Description(h, parts).children(
                    m(msg("Change the group's name, icon, and color.")),
                  ),
              ),
              Dialog.Panel(h).children(
                removing
                  ? null
                  : Input(h, {
                      value: dialog.name,
                      onUpdate: (value) => SidebarMessage.UpdatedGroupName({ value }),
                    })
                      .attr("autofocus", "")
                      .attr("aria-label", m(msg("Group name")))
                      .attr("dir", "auto")
                      .attr("placeholder", m(msg("Group name")))
                      .attr("maxlength", "80"),
                dialog.kind === "rename" &&
                  h.div
                    .class("mt-4 space-y-4")
                    .children(GroupIconPreview(h, m, dialog, memberCount), picker),
                joinable.length > 0 &&
                  h.div.class("mt-3 flex flex-col").children(
                    joinable.map((group) =>
                      PlainButton(h, {
                        onPress: SidebarMessage.SubmittedGroupDialog({ group }),
                        props: { disabled: dialog.saving === true },
                      })
                        .key(group.id)
                        .class(
                          "flex h-9 cursor-pointer items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-accent",
                        )
                        .children(
                          group.icon === undefined
                            ? LucideIcon(h, ListTree, { size: 16 }).attr(
                                "class",
                                "size-4 shrink-0 text-muted-foreground",
                              )
                            : ProjectIcon(h, { title: group.name, icon: group.icon, size: 16 }),
                          h.span
                            .class("truncate")
                            .attr("dir", textDirection(group.name))
                            .children(group.name),
                        ),
                    ),
                  ),
              ),
              Dialog.Footer(h).children(
                Button(h, {
                  variant: "outline",
                  size: "sm",
                  onPress: SidebarMessage.ClosedGroupDialog(),
                  disabled: dialog.saving === true,
                }).children(m(msg("Cancel"))),
                Button(h, {
                  size: "sm",
                  disabled:
                    dialog.saving === true ||
                    (!removing && (name === "" || dialog.iconInvalid === true)),
                  type: "submit",
                }).children(
                  removing
                    ? title
                    : dialog.kind === "rename"
                      ? m(msg("Save"))
                      : named !== undefined
                        ? m(msg("Add to group"))
                        : m(msg("Create group")),
                ),
              ),
            ),
        ],
      }),
  });
}

/** apps/web ThreadGroupIconEditor's preview: the heading as it will show, and its icon actions. */
function GroupIconPreview(
  h: H,
  m: M,
  dialog: NonNullable<SidebarModel["groupDialog"]>,
  memberCount: number,
) {
  const shownName = threadGroupName(dialog.name) ?? dialog.group?.name ?? "";
  return h.div.class("space-y-1.5").children(
    h.div.class("flex h-6 items-center justify-between gap-2").children(
      h.span.class("text-sm font-medium").children(m(msg("Preview"))),
      dialog.icon !== undefined &&
        Button(h, {
          variant: "ghost-destructive",
          size: "xs",
          onPress: SidebarMessage.PressedRemoveGroupIcon(),
        }).children(m(msg("Remove icon"))),
    ),
    h.div
      .attr("aria-hidden", "true")
      .class(
        "flex h-9 items-center gap-2 rounded-lg border border-border/60 px-2 text-sm font-medium",
      )
      .children(
        dialog.icon === undefined
          ? null
          : ProjectIcon(h, { title: shownName, icon: dialog.icon, size: 16 }),
        h.span
          .class("min-w-0 flex-1 truncate")
          .attr("dir", textDirection(shownName))
          .children(shownName),
        h.span
          .class("text-xs font-normal text-secondary-label tabular-nums")
          .children(String(memberCount)),
      ),
  );
}

/** apps/web's SidebarDraftBlock: new-thread drafts the composer kept, as cards above the list. */
export function DraftBlock(
  h: H,
  drafts: ReadonlyArray<UnsentDraft>,
  /** By `projectKey`, which new-thread drafts are stored under. */
  projectByKey: ReadonlyMap<string, SidebarProject>,
  m: M,
  options: {
    readonly layout: SidebarRowLayout;
    /** The draft the route shows, which apps/web draws as the active row. */
    readonly activeKey: string | null;
    /** The draft row a file drag is over. */
    readonly fileDragOver?: string | null;
  },
) {
  const height = draftCardHeightRem(options.layout);
  if (drafts.length === 0) return [];
  // apps/web's divider between the drafts and the threads.
  const divider = h.li
    .key("draft-divider")
    .attr("aria-hidden", "true")
    .class("mx-2.5 my-1.5 h-px list-none bg-sidebar-border/60");
  const cards = drafts.map((draft) => {
    const ofProject =
      draft.projectKey ?? (draft.key.startsWith("new:") ? draft.key.slice("new:".length) : "");
    const project = projectByKey.get(ofProject);
    const active = draft.key === options.activeKey;
    // apps/web: the count stands in for the text only when the draft has none; a draft with
    // only pasted keys says so.
    const preview =
      draft.preview ||
      (draft.attachments === 0 && draft.pendingKeys === true
        ? m(msg("API key"))
        : m(
            msg`${plural({ count: draft.attachments }, { one: part`${{ count: draft.attachments }} attachment`, other: part`${{ count: draft.attachments }} attachments` })}`,
          ));
    const label = [preview, m(msg("Unsent draft")), project?.title ?? null]
      .filter((entry) => entry !== null && entry !== "")
      .join(", ");
    // apps/web: files dropped on a draft session's row go to its composer.
    const takesFiles = draftIdOfComposerKey(draft.key) !== null;
    const surface = h.div
      .attr("role", "button")
      .attr("tabindex", "0")
      .attr("aria-label", label)
      .attr("aria-current", active ? "page" : undefined)
      .ref(ThreadRowRef.at(draftRowId(draft.key)))
      .attr("data-sidebar-row", draftRowId(draft.key))
      .class(
        "group/sidebar-row relative w-full cursor-pointer overflow-hidden rounded-md text-left text-sidebar-foreground outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        active
          ? "bg-sidebar-row-active forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
          : "bg-warning/4 hover:bg-warning/8",
        options.fileDragOver === draft.key ? "ring-1 ring-inset ring-primary/70" : "",
      );
    const row = takesFiles
      ? surface
          .dropTarget({ accepts: ["Files"], dropEffect: "copy" })
          .on("dragenter", () => SidebarMessage.EnteredDraftFileDrop({ key: draft.key }))
          .on("dragleave", () => SidebarMessage.LeftDraftFileDrop({ key: draft.key }))
          .on("drop", ({ files }) =>
            SidebarMessage.DroppedFilesOnDraft({ key: draft.key, files: [...files] }),
          )
      : surface;
    return h.li
      .key(`draft:${draft.key}`)
      .class("list-none py-0.5")
      .children(
        row
          .on("click", () => SidebarMessage.PressedOpenDraft({ key: draft.key }))
          .on(
            "keydown",
            (key) =>
              treeKeyOf(draftRowId(draft.key))(key) ??
              // As apps/web, a modified key belongs to a shortcut, not the row.
              (key.composing || key.meta || key.ctrl || key.alt
                ? undefined
                : key.key === "ContextMenu" || (key.key === "F10" && key.shift)
                  ? SidebarMessage.PressedDraftMenuKey({ key: draft.key })
                  : !key.shift && (key.key === "Enter" || key.key === " ")
                    ? SidebarMessage.PressedOpenDraft({ key: draft.key })
                    : undefined),
            { preventDefault: true },
          )
          .on(
            "contextmenu",
            ({ x, y }) => SidebarMessage.RightClickedDraft({ key: draft.key, x, y }),
            { preventDefault: true },
          )
          .children(
            h.div
              .class(
                "relative z-10 h-(--sidebar-card-height) px-(--sidebar-row-content-inset) py-(--sidebar-content-inset)",
              )
              .attr("style", `--sidebar-card-height: ${height}rem`)
              .children(
                h.div.class("flex h-5 min-w-0 items-center gap-1.5").children(
                  h.span
                    .attr("aria-hidden", "true")
                    .class("inline-flex shrink-0 text-warning-foreground")
                    .children(Icons.squarePen(h, 12)),
                  project === undefined ? null : ProjectBadge(h, project),
                  h.span
                    .class("min-w-0 flex-1 truncate text-xs font-medium text-secondary-label")
                    .attr("dir", project === undefined ? undefined : textDirection(project.title))
                    .children(project?.title ?? ""),
                  h.span
                    .class("ml-auto flex h-5 min-w-5 shrink-0 items-center justify-end")
                    .children(
                      sidebarTip(h, {
                        id: `discard-draft:${draft.key}`,
                        label: m(msg("Discard draft")),
                        element: PlainButton(h, {
                          onPress: SidebarMessage.PressedDiscardDraft({ key: draft.key }),
                        })
                          .attr("aria-label", m(msg("Discard draft")))
                          .class(
                            "pointer-events-none inline-flex cursor-pointer items-center rounded-md bg-transparent px-1 text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover/sidebar-row:pointer-events-auto group-hover/sidebar-row:opacity-100",
                          )
                          .children(Icons.x(h, 12)),
                      }),
                    ),
                ),
                h.div
                  .class("mt-0.5 truncate text-start text-sm font-medium text-foreground/90")
                  .attr("dir", markdownProseDirection(preview))
                  .children(preview),
              ),
          ),
      );
  });
  return [...cards, divider];
}
