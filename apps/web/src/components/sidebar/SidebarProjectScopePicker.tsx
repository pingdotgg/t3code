import { useAtomValue } from "@effect/atom-react";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { T, useGT } from "gt-react";
import { FolderIcon, FolderPlusIcon } from "lucide-react";
import {
  useEffect,
  useReducer,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";

import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useOrderWhileOpen } from "../../hooks/useOrderWhileOpen";
import { useProjectPin } from "../../hooks/useProjectGroupUpdate";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useTouchLayout } from "../../hooks/useTouchLayout";
import { shortcutLabelForCommand } from "../../keybindings";
import { registerCommands } from "../../shortcuts/dispatcher";
import { useDelegatedUnderParent, useQuietThreadShells } from "../../state/entities";
import { useEnvironmentMachines, usePrimaryEnvironmentId } from "../../state/environments";
import { primaryServerKeybindingsAtom } from "../../state/server";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { ProjectEnvironmentBadge } from "../ProjectEnvironmentBadge";
import { ProjectFavicon } from "../ProjectFavicon";
import { isProjectArchiveShortcut, isProjectPinShortcut } from "../ProjectPinButton";
import {
  ADD_PROJECT_SCOPE_ITEM_VALUE,
  filterSidebarProjectScopeItems,
  reduceSidebarProjectScopeMenuState,
} from "../Sidebar.logic";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
  useComboboxFilter,
} from "../ui/combobox";
import { TooltipScrollDismissArea } from "../ui/tooltip";
import { ProjectPickerStage } from "./ProjectPickerStage";
import {
  layoutProjectPicker,
  projectPickerTileCount,
  rankProjectsForPicker,
  summarizeProjectPickerActivity,
  type ProjectPickerActivity,
  type ProjectPickerSize,
} from "./projectPicker.logic";
import {
  ProjectScopeRowActions,
  ProjectScopeRowIcon,
  type ProjectScopeActionHandlers,
  type ProjectScopeItem,
} from "./ProjectScopeRow";
import { SidebarHeaderIconButton } from "./SidebarThreadHeader";

/**
 * Chat activity per project while the stage shows. A hook of its own, so the compiler caches the
 * walk over every thread and a keystroke in the search field does not repeat it.
 */
function useProjectPickerActivity(
  projects: ReadonlyArray<SidebarProjectSnapshot>,
  enabled: boolean,
): {
  readonly activity: ReadonlyMap<string, ProjectPickerActivity> | null;
  readonly nowMs: number;
} {
  const threads = useQuietThreadShells();
  const delegatedUnderParent = useDelegatedUnderParent();
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00Z`);
  const activity = enabled
    ? summarizeProjectPickerActivity({
        projects,
        threads,
        delegatedUnderParent,
        isWorking: isThreadWorking,
        nowMs,
      })
    : null;
  return { activity, nowMs };
}

/**
 * The sidebar's project scope picker. Phones keep the compact dropdown; wider windows and the
 * car get a large sheet with the most used projects as tiles and the rest A to Z.
 */
export function SidebarProjectScopePicker(props: {
  readonly items: ReadonlyArray<ProjectScopeItem>;
  readonly pickableProjects: ReadonlyArray<SidebarProjectSnapshot>;
  readonly projectGroupByScopeKey: ReadonlyMap<string, SidebarProjectSnapshot>;
  readonly projectScopeKeys: ReadonlyArray<string>;
  readonly scopedProjectGroups: ReadonlyArray<SidebarProjectSnapshot>;
  readonly showProjectEnvironments: boolean;
  readonly isMobile: boolean;
  readonly setProjectScopeKeys: (keys: readonly string[]) => void;
  readonly toggleProjectScopeKey: (key: string) => void;
  readonly openProjectSettings: (project: SidebarProjectSnapshot) => void;
  readonly onAddProject: () => void;
}) {
  const gt = useGT();
  const {
    projectGroupByScopeKey,
    projectScopeKeys,
    scopedProjectGroups,
    setProjectScopeKeys,
    toggleProjectScopeKey,
  } = props;
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const projectPickerShortcutLabel = shortcutLabelForCommand(keybindings, "projectPicker.toggle");
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environmentMachineById = useEnvironmentMachines();
  const touchLayout = useTouchLayout();
  const compactViewport = useMediaQuery("max-lg");
  const size: ProjectPickerSize | null = props.isMobile
    ? null
    : compactViewport
      ? "compact"
      : "full";
  const {
    canPinProjectGroup: canPinProject,
    toggleProjectGroupPin,
    setProjectGroupArchived,
  } = useProjectPin();
  const [menuState, dispatchMenu] = useReducer(reduceSidebarProjectScopeMenuState, {
    open: false,
    query: "",
  });
  const [selectSeveral, setSelectSeveral] = useState(false);
  if (!menuState.open && selectSeveral) setSelectSeveral(false);
  const filter = useComboboxFilter();
  // Safari may click after Ctrl+click opens settings; suppress that selection until the picker reopens.
  const suppressNextScopeChangeRef = useRef(false);
  const highlightedProjectScopeKeyRef = useRef<string | null>(null);

  const toggleFromShortcut = useStableCallback((event: KeyboardEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    dispatchMenu({ type: "open-changed", open: !menuState.open });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers a global key listener
  useEffect(
    () =>
      registerCommands(
        { "projectPicker.toggle": toggleFromShortcut },
        { capture: true, when: () => !props.isMobile },
      ),
    [props.isMobile, toggleFromShortcut],
  );

  const handleProjectSettings = useStableCallback(
    (
      event: ReactMouseEvent<HTMLElement> | ReactKeyboardEvent<HTMLInputElement>,
      project: SidebarProjectSnapshot,
    ) => {
      event.preventDefault();
      event.stopPropagation();
      suppressNextScopeChangeRef.current = true;
      dispatchMenu({ type: "project-settings-opened" });
      props.openProjectSettings(project);
    },
  );
  const actions: ProjectScopeActionHandlers = {
    canPin: canPinProject,
    togglePin: toggleProjectGroupPin,
    archive: (project) => setProjectGroupArchived(project, true),
    openSettings: handleProjectSettings,
    pinShortcutLabel: shortcutLabelForCommand(keybindings, "thread.pin") ?? null,
    archiveShortcutLabel: shortcutLabelForCommand(keybindings, "thread.settle") ?? null,
  };

  // Pinning from a row keeps rows in place while the menu is open.
  const items = useOrderWhileOpen(props.items, (item) => item.value, menuState.open);
  const allItem = items.find((item) => item.value === "all")!;
  const addItem = items.find((item) => item.value === ADD_PROJECT_SCOPE_ITEM_VALUE)!;
  const itemByKey = new Map(items.map((item) => [item.value, item] as const));
  const matches = (item: ProjectScopeItem, query: string) =>
    filter.contains(item, query, (candidate) => candidate.label);

  // True from open until the closing fade ends, so the sheet keeps its tiles as it fades out.
  const [stageShown, setStageShown] = useState(false);
  if (menuState.open && size !== null && !stageShown) setStageShown(true);
  const staging = size !== null && (menuState.open || stageShown);
  // The stage ranks by chat activity; the dropdown keeps the sidebar's order.
  const { activity, nowMs } = useProjectPickerActivity(props.pickableProjects, staging);
  const ranked = useOrderWhileOpen(
    activity === null ? [] : rankProjectsForPicker(props.pickableProjects, activity),
    (project) => project.projectKey,
    staging,
  );
  const stageLayout =
    size === null
      ? null
      : layoutProjectPicker({
          ranked,
          query: menuState.query,
          matches: (project, query) =>
            matches({ value: project.projectKey, label: project.displayName }, query),
          tileCount: projectPickerTileCount(size),
        });

  const filteredItems = filterSidebarProjectScopeItems({
    items,
    query: menuState.query,
    matches,
  });
  // The stage opens on the scoped project, or the first tile, so open-then-Enter picks the top one.
  const firstScopedItem =
    projectScopeKeys[0] === undefined ? undefined : itemByKey.get(projectScopeKeys[0]);
  const value =
    stageLayout !== null
      ? (firstScopedItem ??
        (stageLayout.tiles[0] ? itemByKey.get(stageLayout.tiles[0].projectKey) : undefined) ??
        allItem)
      : projectScopeKeys.length > 1
        ? null
        : (firstScopedItem ?? allItem);

  const handleSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) {
      return;
    }
    const scopeKey = highlightedProjectScopeKeyRef.current;
    const project = scopeKey ? projectGroupByScopeKey.get(scopeKey) : null;
    // The thread pin shortcut pins the highlighted project here.
    if (project && canPinProject(project) && isProjectPinShortcut(event, keybindings)) {
      event.preventDefault();
      event.stopPropagation();
      toggleProjectGroupPin(project);
      return;
    }
    if (project && canPinProject(project) && isProjectArchiveShortcut(event, keybindings)) {
      event.preventDefault();
      event.stopPropagation();
      setProjectGroupArchived(project, true);
      return;
    }
    if (event.ctrlKey || event.altKey || event.metaKey) return;
    if (event.shiftKey && event.key === "Enter") {
      if (!project) return;
      event.preventDefault();
      toggleProjectScopeKey(project.projectKey);
      return;
    }
    if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) {
      return;
    }
    if (project) handleProjectSettings(event, project);
  };
  const handleQueryChange = (query: string) => dispatchMenu({ type: "query-changed", query });

  return (
    <Combobox
      {...(stageLayout === null
        ? { items, filteredItems }
        : // The stage renders its items itself, in grid order, so Base UI reads them from the DOM.
          { grid: true })}
      autoHighlight
      itemToStringLabel={(item) => item.label}
      isItemEqualToValue={(a, b) => a.value === b.value}
      open={menuState.open}
      onOpenChange={(open, eventDetails) => {
        if (eventDetails.isCanceled) return;
        if (open) suppressNextScopeChangeRef.current = false;
        dispatchMenu({ type: "open-changed", open });
      }}
      onOpenChangeComplete={(open) => {
        if (!open) setStageShown(false);
      }}
      onItemHighlighted={(item) => {
        highlightedProjectScopeKeyRef.current = item?.value ?? null;
      }}
      value={value}
      onValueChange={(item, eventDetails) => {
        if (suppressNextScopeChangeRef.current) {
          suppressNextScopeChangeRef.current = false;
          return;
        }
        if (!item) return;
        if (item.value === ADD_PROJECT_SCOPE_ITEM_VALUE) {
          dispatchMenu({ type: "open-changed", open: false });
          props.onAddProject();
        } else if (item.value === "all") {
          setProjectScopeKeys([]);
        } else if (
          selectSeveral ||
          (eventDetails.event instanceof MouseEvent && eventDetails.event.shiftKey)
        ) {
          // Canceling skips Base UI's commit, which would freeze the search query, and its close.
          eventDetails.cancel();
          toggleProjectScopeKey(item.value);
        } else {
          setProjectScopeKeys([item.value]);
        }
      }}
    >
      <ComboboxTrigger
        render={
          <SidebarHeaderIconButton
            label={
              scopedProjectGroups.length > 0
                ? gt`Projects: ${{
                    projects: scopedProjectGroups.map((project) => project.displayName).join(", "),
                  }}`
                : gt`Projects`
            }
            tooltip={
              projectPickerShortcutLabel
                ? gt`Projects (${{ shortcut: projectPickerShortcutLabel }})`
                : gt`Projects`
            }
            // The most-used header control, so it gets a larger
            // icon and a wider hit target than its neighbours: the
            // icon stays square, the button pads out around it.
            className="h-11 w-16 touch:h-12 touch:w-20 touch:[&>svg]:size-8"
          />
        }
      >
        {scopedProjectGroups.length > 1 ? (
          <span className="flex shrink-0">
            {scopedProjectGroups.slice(0, 2).map((project, index) => (
              <span
                key={project.projectKey}
                className={
                  index === 0 ? "flex" : "-ml-2 flex rounded-[25%] bg-sidebar ring-2 ring-sidebar"
                }
              >
                <ProjectFavicon
                  project={project}
                  fallbackProjects={groupIconFallbacks(project.memberProjects, project)}
                  className="size-6"
                />
              </span>
            ))}
          </span>
        ) : scopedProjectGroups[0] ? (
          <span className="flex shrink-0">
            <ProjectFavicon
              project={scopedProjectGroups[0]}
              fallbackProjects={groupIconFallbacks(
                scopedProjectGroups[0].memberProjects,
                scopedProjectGroups[0],
              )}
              className="size-8"
            />
          </span>
        ) : (
          <FolderIcon className="size-8" />
        )}
      </ComboboxTrigger>
      {stageLayout !== null && size !== null ? (
        <ProjectPickerStage
          open={menuState.open}
          size={size}
          touch={touchLayout}
          query={menuState.query}
          onQueryChange={handleQueryChange}
          onSearchKeyDown={handleSearchKeyDown}
          tiles={stageLayout.tiles}
          list={stageLayout.list}
          totalCount={ranked.length}
          activity={activity}
          nowMs={nowMs}
          allItem={allItem}
          addItem={addItem}
          itemByKey={itemByKey}
          projectScopeKeys={projectScopeKeys}
          selectSeveral={selectSeveral}
          onSelectSeveralChange={setSelectSeveral}
          onAddProject={() => {
            dispatchMenu({ type: "open-changed", open: false });
            props.onAddProject();
          }}
          onClose={() => dispatchMenu({ type: "open-changed", open: false })}
          actions={actions}
          showProjectEnvironments={props.showProjectEnvironments}
          primaryEnvironmentId={primaryEnvironmentId}
          environmentMachineById={environmentMachineById}
        />
      ) : (
        // Refocusing the trigger after a pointer close shows its focus ring and opens its tooltip.
        <ComboboxPopup
          align="start"
          collisionAvoidance={{ side: "flip", align: "shift" }}
          className="w-[min(18rem,var(--available-width))] overflow-hidden"
          finalFocus={(closeType) => closeType === "keyboard"}
          render={<TooltipScrollDismissArea holdPositionOnExit />}
        >
          <ComboboxSearchInput
            aria-label={gt`Search projects`}
            placeholder={gt`Search projects...`}
            value={menuState.query}
            onKeyDown={handleSearchKeyDown}
            onChange={(event) => handleQueryChange(event.target.value)}
          />
          <ComboboxEmpty>
            <T>No matching projects.</T>
          </ComboboxEmpty>
          <ComboboxList aria-multiselectable>
            {(item: ProjectScopeItem) => {
              if (item.value === ADD_PROJECT_SCOPE_ITEM_VALUE) {
                return (
                  <ComboboxItem key={item.value} hideIndicator value={item}>
                    <FolderPlusIcon className="size-4 shrink-0" />
                    <span className="min-w-0 truncate text-sm">{item.label}</span>
                    {/* Keeps "Add project" as tall as the project rows. */}
                    <span className="ml-auto size-7 shrink-0 sm:size-6" />
                  </ComboboxItem>
                );
              }
              const project = projectGroupByScopeKey.get(item.value) ?? null;
              const isSelected = project
                ? projectScopeKeys.includes(item.value)
                : projectScopeKeys.length === 0;
              return (
                <ComboboxItem
                  key={item.value}
                  hideIndicator
                  value={item}
                  className="touch:min-h-12"
                  aria-selected={isSelected}
                  // The icon badge marks selection; Base UI's single value would shade one row.
                  data-selected={undefined}
                  onContextMenu={(event) => {
                    if (project) handleProjectSettings(event, project);
                  }}
                >
                  <ProjectScopeRowIcon isSelected={isSelected}>
                    {project ? (
                      <ProjectFavicon
                        project={project}
                        fallbackProjects={groupIconFallbacks(project.memberProjects, project)}
                        className="size-4 shrink-0"
                      />
                    ) : (
                      <FolderIcon className="size-4 shrink-0" />
                    )}
                  </ProjectScopeRowIcon>
                  <span className="min-w-0 truncate text-sm touch:text-base">{item.label}</span>
                  {project && props.showProjectEnvironments ? (
                    <ProjectEnvironmentBadge
                      group={project}
                      primaryEnvironmentId={primaryEnvironmentId}
                      machineByEnvironmentId={environmentMachineById}
                    />
                  ) : null}
                  {project ? (
                    <ProjectScopeRowActions project={project} actions={actions} />
                  ) : (
                    // Keeps "All projects" as tall as the project rows.
                    <span className="ml-auto size-7 shrink-0 sm:size-6" />
                  )}
                </ComboboxItem>
              );
            }}
          </ComboboxList>
        </ComboboxPopup>
      )}
    </Combobox>
  );
}
