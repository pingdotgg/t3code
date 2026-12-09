import { useAtomValue } from "@effect/atom-react";
import { part, plural, T, useGT } from "gt-react";
import { ListFilterIcon, SearchIcon } from "lucide-react";
import { useEffect, useId, useState, type KeyboardEvent, type ReactNode } from "react";

import { shortcutLabelForCommand } from "~/keybindings";
import { cn } from "~/lib/utils";
import { registerCommands } from "~/shortcuts/dispatcher";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { CheckboxMark } from "../ui/checkbox";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { useSidebar } from "../ui/sidebar";
import {
  clearNeedsYouFilter,
  setListOrder,
  updateListLens,
  useNeedsYouFilterStore,
} from "./needsYouFilterStore";
import { SidebarHeaderIconButton } from "./SidebarThreadHeader";
import { rovingTargetIndex } from "./sidebarKeyboard.logic";
import { SavedViewsPanel } from "./SidebarViewsSection";
import {
  activeFilterCount,
  isLensFiltering,
  isProjectOptionChosen,
  lensMatchesNeedsYou,
  lensProjectNames,
  orderedStatuses,
  THREAD_LIST_ORDERS,
  THREAD_STATUS_FILTERS,
  toggleLensValue,
  toggleProjectOption,
  unknownProjectIds,
  type LensProjectOption,
  type ThreadListLens,
  type ThreadListOrder,
  type ThreadStatusFilter,
} from "./threadListLens";
import { useListOrder, type SidebarThreadFilter } from "./useSidebarThreadFilter";

/** Projects past this many get a search field in the filter. */
const PROJECT_SEARCH_THRESHOLD = 8;

/** Words for statuses, orders and whole lenses, shared by the filter and its chips. */
export function useLensWords() {
  const gt = useGT();
  const status: Record<ThreadStatusFilter, string> = {
    working: gt({ context: "thread status filter" })`Working`,
    "needs-input": gt({ context: "thread status filter" })`Waiting on you`,
    blocked: gt({ context: "thread status filter" })`Blocked`,
    done: gt({ context: "thread status filter: finished and not yet seen" })`Done`,
    idle: gt({ context: "thread status filter: finished and seen" })`Idle`,
  };
  const order: Record<ThreadListOrder, string> = {
    manual: gt({ context: "thread list order: the user's drag-and-drop order" })`Manual`,
    created: gt({ context: "thread list order: newest first" })`Created`,
    activity: gt({ context: "thread list order" })`Recent activity`,
  };
  /** What a lens filters, in words: "Needs you" for the rail's whole set, or its statuses and projects. */
  const describeFilter = (
    lens: ThreadListLens,
    projects: ReadonlyArray<LensProjectOption>,
  ): string => {
    const statuses =
      lensMatchesNeedsYou(lens) === "all"
        ? gt`Inbox`
        : orderedStatuses(lens.statuses)
            .map((value) => status[value])
            .join(", ");
    const { names, unknownCount } = lensProjectNames(lens.projectIds, projects);
    const projectText = [
      ...names,
      ...(unknownCount > 0
        ? [
            gt`${plural({ count: unknownCount }, { one: part`${{ count: unknownCount }} other project`, other: part`${{ count: unknownCount }} other projects` })}`,
          ]
        : []),
    ].join(", ");
    if (statuses === "") return projectText;
    if (projectText === "") return statuses;
    return gt`${{ statuses }} in ${{ projects: projectText }}`;
  };
  return { status, order, describeFilter };
}

/** The sidebar's project focus (the folder button), which the Project section nests inside. */
export interface ProjectFocus {
  /** Project keys the sidebar is focused on; empty for every project. */
  readonly keys: ReadonlyArray<string>;
  readonly labels: ReadonlyArray<string>;
  readonly onClear: () => void;
}

const NO_FOCUS: ProjectFocus = { keys: [], labels: [], onClear: () => {} };

const OPTION_ROW =
  "flex min-h-7 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left text-sm outline-hidden ring-ring hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-inset";

export function PanelSection({
  label,
  children,
  role = "group",
  action,
}: {
  label: string;
  children: ReactNode;
  role?: "group" | "radiogroup";
  action?: ReactNode;
}) {
  const id = useId();
  return (
    <div aria-labelledby={id} className="flex flex-col py-1.5" data-panel-section="" role={role}>
      <div className="flex min-h-5 items-center justify-between gap-2 px-2 pb-1">
        <span className="text-2xs font-medium text-muted-foreground" id={id}>
          {label}
        </span>
        {action}
      </div>
      {children}
    </div>
  );
}

function CheckRow({
  checked,
  onToggle,
  children,
}: {
  checked: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <button
      aria-checked={checked}
      className={OPTION_ROW}
      data-panel-item=""
      onClick={onToggle}
      role="checkbox"
      type="button"
    >
      <CheckboxMark checked={checked} />
      <span className="min-w-0 flex-1 truncate">{children}</span>
    </button>
  );
}

/** Arrow keys move between the sort options and choose, as a radio group does. */
function radioDelta(event: KeyboardEvent<HTMLButtonElement>): number {
  if (event.key === "ArrowDown" || event.key === "ArrowRight") return 1;
  if (event.key === "ArrowUp" || event.key === "ArrowLeft") return -1;
  return 0;
}

/**
 * Up, Down, Home and End move between the options of one panel section; in a saved view's row,
 * Left and Right move between its apply, pin and delete buttons. Tab still visits every control.
 * Text fields and the sort radios keep their own keys.
 */
function movePanelFocus(event: KeyboardEvent<HTMLElement>) {
  const target = event.target;
  if (event.defaultPrevented || !(target instanceof HTMLElement) || target.matches("input")) return;
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const row = target.closest<HTMLElement>("[data-panel-row]");
  const horizontal = event.key === "ArrowLeft" || event.key === "ArrowRight";
  const scope = horizontal ? row : target.closest<HTMLElement>("[data-panel-section]");
  if (!scope) return;
  const items = Array.from(
    scope.querySelectorAll<HTMLElement>(horizontal ? "button" : "[data-panel-item]"),
  );
  // From a view's pin or delete button, Up and Down move from that view's row.
  const anchor = horizontal
    ? target
    : (row?.querySelector<HTMLElement>("[data-panel-item]") ?? target);
  const next = rovingTargetIndex(
    event.key,
    items.indexOf(anchor),
    items.length,
    horizontal ? "horizontal" : "vertical",
  );
  if (next === null) return;
  event.preventDefault();
  items[next]?.focus();
}

/**
 * The thread list's one filter and sort control: a button that says how many filters apply,
 * and a panel with Status, Project, Sort and saved views. A filter change makes the lens a bare
 * one, which can be saved; the sort is a saved setting.
 */
export function SidebarListLensMenu({
  projects,
  filter,
  focus = NO_FOCUS,
  scopeProjectId,
}: {
  readonly projects: ReadonlyArray<LensProjectOption>;
  /** The filtered list, for saving it as a view; without it saved views are left out. */
  readonly filter?: SidebarThreadFilter | undefined;
  readonly focus?: ProjectFocus | undefined;
  /** The project a new view keeps: set when the sidebar is focused on exactly one project. */
  readonly scopeProjectId?: string | undefined;
}) {
  const gt = useGT();
  const words = useLensWords();
  const lens = useNeedsYouFilterStore();
  const order = useListOrder();
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const sidebar = useSidebar();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const openShortcut = shortcutLabelForCommand(keybindings, "sidebar.openFilter");
  const changeOpen = (next: boolean) => {
    setOpen(next);
    if (!next) setQuery("");
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the open-filter shortcut while the filter button is mounted
  useEffect(
    () =>
      registerCommands({
        "sidebar.openFilter": (event) => {
          event.preventDefault();
          if (event.repeat) return;
          // A hidden list would anchor the panel off screen.
          if (!sidebar.isMobile && !sidebar.open) sidebar.setOpen(true);
          setOpen(!open);
          if (open) setQuery("");
        },
      }),
    [sidebar, open],
  );
  const filtering = isLensFiltering(lens);
  const count = activeFilterCount(lens, projects);
  const unknownIds = unknownProjectIds(lens.projectIds, projects);
  const focused = new Set(focus.keys);
  // A focus narrows the list first, so the filter offers only the focused projects, plus any
  // chosen outside the focus (from before the focus, or a view), so they can be unchecked here.
  // One focused project already narrows the list; a checkbox for it would do nothing.
  const offered =
    focused.size === 0
      ? projects
      : projects.filter(
          (project) =>
            (focused.size > 1 && focused.has(project.key)) ||
            (!focused.has(project.key) && isProjectOptionChosen(project, lens.projectIds)),
        );
  const searchable = offered.length > PROJECT_SEARCH_THRESHOLD;
  const needle = query.trim().toLocaleLowerCase();
  const shownProjects =
    searchable && needle !== ""
      ? offered.filter((project) => project.label.toLocaleLowerCase().includes(needle))
      : offered;
  const withShortcut = (label: string) => (openShortcut ? `${label} (${openShortcut})` : label);
  const triggerLabel = filtering
    ? gt`Filter and sort threads: ${{ summary: words.describeFilter(lens, projects) }}; sorted by ${{ order: words.order[order] }}`
    : gt`Filter and sort threads: sorted by ${{ order: words.order[order] }}`;
  const moveOrder = (event: KeyboardEvent<HTMLButtonElement>) => {
    const delta = radioDelta(event);
    if (delta === 0) return;
    event.preventDefault();
    const index = THREAD_LIST_ORDERS.indexOf(order);
    const next =
      THREAD_LIST_ORDERS[(index + delta + THREAD_LIST_ORDERS.length) % THREAD_LIST_ORDERS.length]!;
    void setListOrder(next);
    event.currentTarget.parentElement
      ?.querySelector<HTMLElement>(`[data-sort-option="${next}"]`)
      ?.focus();
  };

  return (
    <Popover onOpenChange={changeOpen} open={open}>
      <PopoverTrigger
        render={
          <SidebarHeaderIconButton
            data-testid="sidebar-list-lens-trigger"
            label={triggerLabel}
            tooltip={withShortcut(
              filtering
                ? gt`Filter & sort: ${plural({ count }, { one: part`${{ count }} filter`, other: part`${{ count }} filters` })}`
                : order === "manual"
                  ? gt`Filter & sort`
                  : gt`Filter & sort: ${{ order: words.order[order] }}`,
            )}
          />
        }
      >
        <ListFilterIcon className={cn("size-4", filtering && "text-sidebar-foreground")} />
        {filtering ? (
          <span
            aria-hidden="true"
            className="absolute top-0 right-0 min-w-3.5 rounded-full bg-primary px-0.5 text-center text-4xs leading-3.5 font-semibold text-primary-foreground tabular-nums"
            data-testid="sidebar-list-lens-count"
          >
            {count > 9 ? "9+" : count}
          </span>
        ) : order === "manual" ? null : (
          // A saved sort persists and turns off dragging, so the button marks it even unfiltered.
          <span
            aria-hidden="true"
            className="absolute top-1 right-1 size-1.5 rounded-full bg-sidebar-muted-foreground"
            data-testid="sidebar-list-lens-sorted"
          />
        )}
      </PopoverTrigger>
      <PopoverPopup
        align="end"
        aria-label={gt`Filter and sort threads`}
        className="w-72"
        collisionAvoidance={{ side: "flip", align: "shift" }}
        padding="compact"
      >
        <div className="flex flex-col divide-y divide-border/60 text-sm" onKeyDown={movePanelFocus}>
          <div className="flex items-center justify-between gap-2 px-2 pb-1.5">
            <span className="text-xs font-semibold">
              <T>Filter & sort</T>
            </span>
            <button
              className="rounded-sm px-1 text-xs text-muted-foreground outline-hidden ring-ring hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset disabled:pointer-events-none disabled:opacity-50"
              disabled={!filtering}
              onClick={clearNeedsYouFilter}
              type="button"
            >
              <T>Clear filters</T>
            </button>
          </div>
          <PanelSection label={gt({ context: "thread list filter" })`Status`}>
            {THREAD_STATUS_FILTERS.map((status) => (
              <CheckRow
                checked={lens.statuses.includes(status)}
                key={status}
                onToggle={() =>
                  updateListLens({ statuses: toggleLensValue(lens.statuses, status) })
                }
              >
                {words.status[status]}
              </CheckRow>
            ))}
          </PanelSection>
          {projects.length > 0 || unknownIds.length > 0 ? (
            <PanelSection label={gt({ context: "thread list filter" })`Project`}>
              {focused.size > 0 ? (
                <p className="flex min-w-0 items-center gap-1 px-2 pb-1 text-xs text-muted-foreground">
                  <span className="min-w-0 truncate">
                    {gt`Focused on ${{ projects: focus.labels.join(", ") }}`}
                  </span>
                  <button
                    className="shrink-0 rounded-sm px-1 font-medium text-foreground underline-offset-2 outline-hidden ring-ring hover:underline focus-visible:ring-2 focus-visible:ring-inset"
                    onClick={focus.onClear}
                    type="button"
                  >
                    <T>Show all</T>
                  </button>
                </p>
              ) : null}
              {searchable ? (
                <label className="mx-1 mb-1 flex h-7 items-center gap-1.5 rounded-md border border-input px-2 focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring">
                  <SearchIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
                  <input
                    aria-label={gt`Search projects`}
                    className="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-muted-foreground"
                    onChange={(event) => setQuery(event.currentTarget.value)}
                    placeholder={gt`Search projects…`}
                    type="search"
                    value={query}
                  />
                </label>
              ) : null}
              {offered.length === 0 ? null : (
                <div className={cn("flex flex-col", searchable && "max-h-48 overflow-y-auto")}>
                  {shownProjects.map((project) => (
                    <CheckRow
                      checked={isProjectOptionChosen(project, lens.projectIds)}
                      key={project.key}
                      onToggle={() =>
                        updateListLens({
                          projectIds: toggleProjectOption(lens.projectIds, project),
                        })
                      }
                    >
                      {project.label}
                    </CheckRow>
                  ))}
                  {searchable && shownProjects.length === 0 ? (
                    <p className="px-2 py-1 text-xs text-muted-foreground">
                      <T>No matching projects</T>
                    </p>
                  ) : null}
                </div>
              )}
              {unknownIds.length > 0 ? (
                // Ids of archived, removed or unloaded projects: shown so they can be dropped.
                <CheckRow
                  checked
                  onToggle={() =>
                    updateListLens({
                      projectIds: lens.projectIds.filter((id) => !unknownIds.includes(id)),
                    })
                  }
                >
                  {gt`${plural({ count: unknownIds.length }, { one: part`${{ count: unknownIds.length }} other project`, other: part`${{ count: unknownIds.length }} other projects` })}`}
                </CheckRow>
              ) : null}
            </PanelSection>
          ) : null}
          <PanelSection label={gt({ context: "thread list order" })`Sort`} role="radiogroup">
            {THREAD_LIST_ORDERS.map((option) => {
              const checked = option === order;
              return (
                <button
                  aria-checked={checked}
                  className={OPTION_ROW}
                  data-sort-option={option}
                  key={option}
                  onClick={() => void setListOrder(option)}
                  onKeyDown={moveOrder}
                  role="radio"
                  tabIndex={checked ? 0 : -1}
                  type="button"
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      "flex size-4 shrink-0 items-center justify-center rounded-full border border-input",
                      checked && "border-primary bg-primary",
                    )}
                  >
                    {checked ? (
                      <span className="size-1.5 rounded-full bg-primary-foreground" />
                    ) : null}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{words.order[option]}</span>
                  {option === "manual" ? (
                    <span className="shrink-0 text-2xs text-muted-foreground">
                      <T>drag to reorder</T>
                    </span>
                  ) : null}
                </button>
              );
            })}
          </PanelSection>
          {filter ? (
            <SavedViewsPanel filter={filter} projects={projects} scopeProjectId={scopeProjectId} />
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
