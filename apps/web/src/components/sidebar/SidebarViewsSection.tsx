import {
  SAVED_VIEW_NAME_MAX_LENGTH,
  savedViewNameError,
} from "@t3tools/client-runtime/saved-views";
import { part, plural, T, useGT, useMessages } from "gt-react";
import {
  BookmarkIcon,
  BookmarkPlusIcon,
  FolderIcon,
  PinIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useId, useRef, useState, type ReactNode } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { persistClientSettingsUpdate, useClientSettings } from "../../hooks/useSettings";
import { cn, randomUUID } from "../../lib/utils";
import { useIssuesSupported } from "../../state/environments";
import { ISSUE_SAVED_VIEWS } from "../issue/issueSavedViews";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { toastManager } from "../ui/toast";
import {
  applyListLens,
  clearNeedsYouFilter,
  updateListLens,
  useNeedsYouFilterStore,
} from "./needsYouFilterStore";
import { adoViewSearch, nextNeedsYouFilter } from "./persistentRail.logic";
import {
  createViewFromFilter,
  savedIssueViewShortcuts,
  savedViewLens,
  shouldApplySavedView,
  toggleIssueViewPin,
  unpinSidebarView,
} from "./sidebarThreadFilter.logic";
import {
  removeView,
  staleAdoViews,
  togglePin,
  uniqueSidebarViewsState,
  type SidebarView,
  type SidebarViewsState,
} from "./sidebarViews";
import { PanelSection, useLensWords, type ProjectFocus } from "./SidebarListLensMenu";
import {
  isProjectOptionChosen,
  lensMatchesNeedsYou,
  orderedStatuses,
  toggleProjectOption,
  unknownProjectIds,
  viewLens,
  type LensProjectOption,
} from "./threadListLens";
import { useAppPageNavigation } from "./useAppPageNavigation";
import type { SidebarThreadFilter } from "./useSidebarThreadFilter";

/** Opens a Work items view's saved list, or says it is gone instead of opening another list. */
export function useOpenWorkItemsView() {
  const gt = useGT();
  const pages = useAppPageNavigation();
  const [savedViews] = useLocalStorage(
    ISSUE_SAVED_VIEWS.storageKey,
    ISSUE_SAVED_VIEWS.empty,
    ISSUE_SAVED_VIEWS.schema,
  );
  return (view: SidebarView) => {
    const search = adoViewSearch(savedViews, view.adoViewId);
    if (search === null) {
      toastManager.add({
        type: "warning",
        title: gt`${{ name: view.name }} is no longer in Work items`,
        description: gt`Its saved view was deleted. Unpin it from the sidebar's views.`,
      });
      return;
    }
    pages.openWorkItems(search);
  };
}

/** Resolves true once the views are saved, or false when saving failed. */
function writeViewsState(
  update: (state: SidebarViewsState) => SidebarViewsState,
): Promise<boolean> {
  // The update runs on the hydrated settings after any pending write, so a write made before
  // settings load, or two quick writes, never replace saved views with a stale list.
  return persistClientSettingsUpdate((current) => {
    const next = update(
      uniqueSidebarViewsState(current.sidebarSavedViews, current.sidebarPinnedViewIds),
    );
    return { ...current, sidebarSavedViews: next.views, sidebarPinnedViewIds: next.pinnedIds };
  }).then(
    () => true,
    (error: unknown) => {
      console.error("[sidebar views] saving views failed", error);
      return false;
    },
  );
}

function IconAction(props: {
  label: string;
  onClick: () => void;
  pressed?: boolean;
  children: ReactNode;
}) {
  return (
    <Button
      aria-label={props.label}
      {...(props.pressed === undefined ? {} : { "aria-pressed": props.pressed })}
      className="shrink-0"
      onClick={props.onClick}
      size="icon-xs"
      title={props.label}
      variant="ghost-muted"
    >
      {props.children}
    </Button>
  );
}

/**
 * The filter panel's saved views: threads views and Work items views, each applied with one
 * click and pinned to the rail or deleted beside it, and a form that saves the current filter.
 */
export function SavedViewsPanel({
  filter,
  projects,
  scopeProjectId,
}: {
  filter: SidebarThreadFilter;
  projects: ReadonlyArray<LensProjectOption>;
  scopeProjectId?: string | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const words = useLensWords();
  const inputId = useId();
  const errorId = useId();
  const [draftName, setDraftName] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const state = useClientSettings((settings) =>
    uniqueSidebarViewsState(settings.sidebarSavedViews, settings.sidebarPinnedViewIds),
  );
  const activeViewId = useNeedsYouFilterStore((store) => store.viewId);
  const issuesSupported = useIssuesSupported();
  const [savedIssueViews] = useLocalStorage(
    ISSUE_SAVED_VIEWS.storageKey,
    ISSUE_SAVED_VIEWS.empty,
    ISSUE_SAVED_VIEWS.schema,
  );
  const openWorkItemsView = useOpenWorkItemsView();
  const nameError =
    draftName === null ? null : savedViewNameError(draftName, state.views, undefined, messages);
  const canSave = filter.active && filter.view === null;

  const threadViews = state.views.filter((view) => view.kind === "threads");
  // A Work items view shows here as a view; applying it opens Work items with its list. Its
  // pin is a separate sidebar view, which the row stands for.
  const workItemsViews = issuesSupported
    ? savedIssueViewShortcuts(savedIssueViews, state).map(({ savedView, pin }) => ({
        view: pin ?? {
          id: savedView.id,
          name: savedView.name,
          kind: "ado" as const,
          filter: "all" as const,
          adoViewId: savedView.id,
        },
        pinned: pin !== null,
      }))
    : [];
  const staleViews = staleAdoViews(
    state,
    savedIssueViews.map((view) => view.id),
  );
  const rows: Array<{ view: SidebarView; pinned: boolean; stale: boolean }> = [
    ...threadViews.map((view) => ({
      view,
      pinned: state.pinnedIds.includes(view.id),
      stale: false,
    })),
    ...workItemsViews.map((row) => ({ ...row, stale: false })),
    ...staleViews.map((view) => ({ view, pinned: true, stale: true })),
  ];

  const apply = (view: SidebarView) => {
    if (view.kind === "ado") {
      openWorkItemsView(view);
      return;
    }
    const next = nextNeedsYouFilter(useNeedsYouFilterStore.getState(), {
      ...viewLens(view),
      viewId: view.id,
    });
    applyListLens(next, next.viewId);
  };
  const togglePinOf = (view: SidebarView, pinned: boolean) => {
    if (view.kind === "ado" && !pinned) {
      void writeViewsState((current) =>
        toggleIssueViewPin(current, { id: view.id, name: view.name }, randomUUID()),
      );
    } else if (pinned) {
      void writeViewsState((current) => unpinSidebarView(current, view));
    } else {
      void writeViewsState((current) => togglePin(current, view.id));
    }
  };
  const remove = (view: SidebarView) => {
    if (activeViewId === view.id) clearNeedsYouFilter();
    void writeViewsState((current) => removeView(current, view.id));
  };
  const save = (name: string) => {
    if (!canSave || saving) return;
    const id = randomUUID();
    const savedFrom = {
      statuses: filter.statuses,
      projectIds: filter.projectIds,
      order: filter.order,
    };
    const lens = savedViewLens(savedFrom, scopeProjectId);
    setSaving(true);
    void writeViewsState((current) => createViewFromFilter(current, { id, name, lens })).then(
      (saved) => {
        setSaving(false);
        if (!saved) {
          toastManager.add({
            type: "warning",
            title: gt`Couldn't save ${{ name }}`,
            description: gt`The filter is still applied. Try saving it again.`,
          });
          return;
        }
        // Applied once saved, so the view (and its project) applies from the first render.
        if (shouldApplySavedView(useNeedsYouFilterStore.getState(), savedFrom)) {
          applyListLens(lens, id);
        }
      },
    );
  };

  return (
    <PanelSection
      label={gt`Saved views`}
      action={
        canSave && draftName === null ? (
          <button
            className="inline-flex items-center gap-1 rounded-sm px-1 text-xs text-muted-foreground outline-hidden ring-ring hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset disabled:opacity-50"
            disabled={saving}
            onClick={() => setDraftName("")}
            type="button"
          >
            <BookmarkPlusIcon aria-hidden="true" className="size-3.5" />
            <T>Save current</T>
          </button>
        ) : null
      }
    >
      {draftName !== null ? (
        <form
          aria-label={gt`Save filter as a view`}
          className="flex flex-col gap-1 px-1 pb-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            if (nameError !== null || saving) return;
            save(draftName.trim());
            setDraftName(null);
          }}
        >
          <label className="px-1 text-2xs text-muted-foreground" htmlFor={inputId}>
            {gt`Name for ${{ label: words.describeFilter(filter, projects) }}`}
          </label>
          <div className="flex items-center gap-1">
            <input
              aria-describedby={nameError && draftName ? errorId : undefined}
              aria-invalid={Boolean(draftName && nameError)}
              autoFocus
              className="h-7 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              id={inputId}
              maxLength={SAVED_VIEW_NAME_MAX_LENGTH}
              onChange={(event) => setDraftName(event.target.value)}
              onKeyDown={(event) => {
                // Escape leaves the form, not the whole panel.
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  setDraftName(null);
                }
              }}
              placeholder={gt`View name`}
              value={draftName}
            />
            <Button disabled={nameError !== null || saving} size="compact" type="submit">
              <T>Save</T>
            </Button>
            <IconAction label={gt`Cancel`} onClick={() => setDraftName(null)}>
              <XIcon aria-hidden="true" />
            </IconAction>
          </div>
          {nameError && draftName ? (
            <p className="px-1 text-2xs text-destructive-foreground" id={errorId}>
              {nameError}
            </p>
          ) : null}
        </form>
      ) : null}
      {rows.length === 0 ? (
        <p className="px-2 pb-1 text-xs text-muted-foreground">
          {canSave ? (
            <T>Save the current filter to reuse it here and on the rail.</T>
          ) : (
            <T>Choose a filter, then save it to reuse it here and on the rail.</T>
          )}
        </p>
      ) : (
        <ul aria-label={gt`Saved views`} className="flex flex-col">
          {rows.map(({ view, pinned, stale }) => (
            <li className="flex flex-col" key={view.id}>
              <div className="flex min-w-0 items-center gap-0.5" data-panel-row="">
                <button
                  {...(view.kind === "threads" ? { "aria-pressed": activeViewId === view.id } : {})}
                  data-panel-item=""
                  className="flex min-h-7 min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1 text-left text-sm outline-hidden ring-ring hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-inset aria-pressed:bg-accent aria-pressed:font-medium aria-pressed:text-accent-foreground"
                  onClick={() => apply(view)}
                  type="button"
                >
                  <BookmarkIcon
                    aria-hidden="true"
                    className={cn(
                      "size-3.5 shrink-0 text-muted-foreground",
                      activeViewId === view.id && "fill-current text-foreground",
                    )}
                  />
                  <span className="min-w-0 flex-1 truncate">{view.name}</span>
                  {view.kind === "ado" ? (
                    <span className="shrink-0 text-2xs text-muted-foreground">
                      <T>Work items</T>
                    </span>
                  ) : null}
                </button>
                <IconAction
                  label={
                    pinned
                      ? gt`Unpin ${{ name: view.name }} from the rail`
                      : gt`Pin ${{ name: view.name }} to the rail`
                  }
                  onClick={() => togglePinOf(view, pinned)}
                  pressed={pinned}
                >
                  <PinIcon
                    aria-hidden="true"
                    className={cn(pinned && "fill-current text-foreground")}
                  />
                </IconAction>
                {view.kind === "threads" ? (
                  <IconAction
                    label={gt`Delete ${{ name: view.name }}`}
                    onClick={() => remove(view)}
                  >
                    <Trash2Icon aria-hidden="true" />
                  </IconAction>
                ) : null}
              </div>
              {stale ? (
                <p className="px-2 text-2xs text-warning-foreground">
                  <T>This view was deleted in Work items. Unpin it to remove it.</T>
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </PanelSection>
  );
}

function FilterChip({
  label,
  removeLabel,
  icon,
  onRemove,
}: {
  label: string;
  removeLabel: string;
  icon?: ReactNode;
  onRemove: () => void;
}) {
  return (
    <li className="inline-flex h-5 max-w-full min-w-0 items-center gap-1 rounded-full bg-accent pr-0.5 pl-2 text-2xs text-accent-foreground">
      {icon}
      <span className="min-w-0 truncate">{label}</span>
      <button
        aria-label={removeLabel}
        className="flex size-4 shrink-0 items-center justify-center rounded-full text-sidebar-muted-foreground outline-hidden ring-ring hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset"
        data-filter-chip-remove=""
        onClick={onRemove}
        type="button"
      >
        <XIcon aria-hidden="true" className="size-3" />
      </button>
    </li>
  );
}

/**
 * The filters applied to the thread list, under the search field: one chip per status, project
 * or view, each removable, the project focus when it also narrows, and Clear all. Nothing
 * renders while nothing filters.
 */
export function SidebarFilterChips({
  filter,
  projects,
  focus,
}: {
  filter: SidebarThreadFilter;
  projects: ReadonlyArray<LensProjectOption>;
  focus?: ProjectFocus | undefined;
}) {
  const gt = useGT();
  const words = useLensWords();
  const rowRef = useRef<HTMLDivElement>(null);
  if (!filter.active) return null;

  // A removed chip unmounts with its button; focus goes to the next chip, else the filter button.
  const thenRefocus = (action: () => void) => () => {
    const row = rowRef.current;
    const header = row?.parentElement;
    const removes = [...(row?.querySelectorAll<HTMLElement>("[data-filter-chip-remove]") ?? [])];
    const index = removes.indexOf(document.activeElement as HTMLElement);
    action();
    requestAnimationFrame(() => {
      const next = [
        ...(rowRef.current?.querySelectorAll<HTMLElement>("[data-filter-chip-remove]") ?? []),
      ];
      const target =
        next[Math.min(Math.max(index, 0), next.length - 1)] ??
        header?.querySelector<HTMLElement>('[data-testid="sidebar-list-lens-trigger"]');
      target?.focus();
    });
  };

  const lens = { statuses: filter.statuses, projectIds: filter.projectIds, order: filter.order };
  const chips: ReactNode[] = [];
  if (filter.view !== null) {
    chips.push(
      <FilterChip
        icon={<BookmarkIcon aria-hidden="true" className="size-3 shrink-0 fill-current" />}
        key="view"
        label={filter.view.name}
        onRemove={thenRefocus(clearNeedsYouFilter)}
        removeLabel={gt`Clear the ${{ name: filter.view.name }} view`}
      />,
    );
  } else {
    if (lensMatchesNeedsYou(lens) === "all") {
      chips.push(
        <FilterChip
          key="needs-you"
          label={gt`Inbox`}
          onRemove={thenRefocus(() => updateListLens({ statuses: [] }))}
          removeLabel={gt`Remove ${{ label: gt`Inbox` }} filter`}
        />,
      );
    } else {
      for (const status of orderedStatuses(filter.statuses)) {
        chips.push(
          <FilterChip
            key={`status:${status}`}
            label={words.status[status]}
            onRemove={thenRefocus(() =>
              updateListLens({ statuses: filter.statuses.filter((value) => value !== status) }),
            )}
            removeLabel={gt`Remove ${{ label: words.status[status] }} filter`}
          />,
        );
      }
    }
    for (const project of projects) {
      if (!isProjectOptionChosen(project, filter.projectIds)) continue;
      chips.push(
        <FilterChip
          icon={<FolderIcon aria-hidden="true" className="size-3 shrink-0" />}
          key={`project:${project.key}`}
          label={project.label}
          onRemove={thenRefocus(() =>
            updateListLens({ projectIds: toggleProjectOption(filter.projectIds, project) }),
          )}
          removeLabel={gt`Remove ${{ label: project.label }} filter`}
        />,
      );
    }
    const unknownIds = unknownProjectIds(filter.projectIds, projects);
    if (unknownIds.length > 0) {
      const label = gt`${plural({ count: unknownIds.length }, { one: part`${{ count: unknownIds.length }} other project`, other: part`${{ count: unknownIds.length }} other projects` })}`;
      chips.push(
        <FilterChip
          icon={<FolderIcon aria-hidden="true" className="size-3 shrink-0" />}
          key="project:unknown"
          label={label}
          onRemove={thenRefocus(() =>
            updateListLens({
              projectIds: filter.projectIds.filter((id) => !unknownIds.includes(id)),
            }),
          )}
          removeLabel={gt`Remove ${{ label }} filter`}
        />,
      );
    }
  }
  const focusLabel = focus && focus.keys.length > 0 ? focus.labels.join(", ") : null;
  const shelvedDetail = gt`${plural({ count: filter.shelvedCount }, { one: part`${{ count: filter.shelvedCount }} more match is settled or snoozed, so it is not listed`, other: part`${{ count: filter.shelvedCount }} more matches are settled or snoozed, so they are not listed` })}`;

  return (
    <div className="px-1 pt-1.5" data-testid="sidebar-active-filter" ref={rowRef}>
      <ul aria-label={gt`Active filters`} className="flex min-w-0 flex-wrap items-center gap-1">
        {chips}
        {focusLabel === null ? null : (
          <FilterChip
            icon={<FolderIcon aria-hidden="true" className="size-3 shrink-0" />}
            label={gt`Focus: ${{ projects: focusLabel }}`}
            onRemove={thenRefocus(() => focus?.onClear())}
            removeLabel={gt`Show all projects`}
          />
        )}
        <li className="inline-flex h-5 items-center gap-1.5 px-1 text-2xs text-sidebar-muted-foreground">
          <button
            className="rounded-sm font-medium text-sidebar-foreground outline-hidden ring-ring hover:underline focus-visible:ring-2 focus-visible:ring-inset"
            onClick={thenRefocus(() => {
              clearNeedsYouFilter();
              focus?.onClear();
            })}
            type="button"
          >
            <T>Clear all</T>
          </button>
          <span aria-hidden="true">·</span>
          <span className="tabular-nums">
            {gt`${plural({ count: filter.count }, { one: part`${{ count: filter.count }} match`, other: part`${{ count: filter.count }} matches` })}`}
          </span>
          {filter.shelvedCount > 0 ? (
            <>
              <span aria-hidden="true">·</span>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span
                      aria-label={shelvedDetail}
                      className="tabular-nums underline decoration-dotted underline-offset-2"
                      tabIndex={0}
                    />
                  }
                >
                  {gt`+${{ count: filter.shelvedCount }} settled`}
                </TooltipTrigger>
                <TooltipPopup side="bottom">{shelvedDetail}</TooltipPopup>
              </Tooltip>
            </>
          ) : null}
        </li>
      </ul>
    </div>
  );
}

/**
 * What the filter leaves unsaid above the thread list: matches the project focus hides,
 * unplaced matches, and an empty state that offers to clear the filters.
 */
export function SidebarFilterStatus({
  filter,
  isSearching,
  onShowAllProjects,
}: {
  filter: SidebarThreadFilter;
  isSearching: boolean;
  onShowAllProjects: () => void;
}) {
  const gt = useGT();
  if (!filter.active || isSearching) return null;
  const notes: ReactNode[] = [];
  if (filter.outsideScopeCount > 0) {
    notes.push(
      <p className="flex flex-wrap items-center gap-1" key="scope">
        <span>
          {gt`${plural({ count: filter.outsideScopeCount }, { one: part`${{ count: filter.outsideScopeCount }} match is outside the focused projects`, other: part`${{ count: filter.outsideScopeCount }} matches are outside the focused projects` })}`}
        </span>
        <button
          className="rounded-sm font-medium text-sidebar-foreground underline outline-hidden ring-ring focus-visible:ring-2 focus-visible:ring-inset"
          onClick={onShowAllProjects}
          type="button"
        >
          <T>Show all projects</T>
        </button>
      </p>,
    );
  }
  if (filter.unplacedCount > 0) {
    notes.push(
      <p className="text-warning-foreground" key="unplaced" role="note">
        {gt`${plural({ count: filter.unplacedCount }, { one: part`${{ count: filter.unplacedCount }} needs you but has no row in the list: its parent is archived or not loaded`, other: part`${{ count: filter.unplacedCount }} need you but have no row in the list: their parents are archived or not loaded` })}`}
      </p>,
    );
  }
  if (notes.length === 0 && !filter.isEmpty) return null;

  return (
    <div className="flex flex-col gap-1 px-2 pb-2 text-2xs text-sidebar-muted-foreground">
      {notes}
      {filter.isEmpty ? (
        <div
          className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-sidebar-border px-3 py-5 text-center text-xs"
          data-testid="sidebar-filter-empty"
        >
          <span className="font-medium text-sidebar-foreground">
            {filter.shelvedCount > 0 ? (
              <T>Only settled or snoozed threads match</T>
            ) : (
              <T>No threads match these filters</T>
            )}
          </span>
          {filter.routeShownUnmatched ? (
            <span>
              <T>The open thread stays listed below.</T>
            </span>
          ) : null}
          <button
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-2xs font-medium text-sidebar-muted-foreground outline-hidden ring-ring transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset"
            onClick={() => {
              clearNeedsYouFilter();
              // The empty state goes with the filter; the filter button keeps the focus nearby.
              requestAnimationFrame(() =>
                document
                  .querySelector<HTMLElement>('[data-testid="sidebar-list-lens-trigger"]')
                  ?.focus(),
              );
            }}
            type="button"
          >
            <T>Clear filters</T>
          </button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Says what a filter change left in the list, for screen readers: "12 matches, 3 settled hidden",
 * or "Filters cleared". It stays mounted so the change is heard, and speaks only when the filter
 * itself changes, not when a thread's status moves a count.
 */
export function SidebarFilterAnnouncer({ filter }: { filter: SidebarThreadFilter }) {
  const gt = useGT();
  const signature = filter.active
    ? JSON.stringify([filter.statuses, filter.projectIds, filter.view?.id ?? null])
    : "";
  const [announced, setAnnounced] = useState({ signature, text: "" });
  if (announced.signature !== signature) {
    const matches = gt`${plural({ count: filter.count }, { one: part`${{ count: filter.count }} match`, other: part`${{ count: filter.count }} matches` })}`;
    const summary =
      filter.shelvedCount > 0
        ? gt`${{ matches }}, ${{ count: filter.shelvedCount }} settled hidden`
        : matches;
    const text = !filter.active
      ? gt`Filters cleared`
      : filter.view === null
        ? summary
        : gt`${{ name: filter.view.name }} view: ${{ summary }}`;
    setAnnounced({ signature, text });
  }
  return (
    <div aria-atomic="true" aria-live="polite" className="sr-only" role="status">
      {announced.text}
    </div>
  );
}
