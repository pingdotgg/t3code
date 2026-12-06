import type { LegendListRef } from "@legendapp/list/react";
import type {
  EnvironmentId,
  EnvironmentMachineKind,
  ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { CheckIcon, FolderIcon, FolderPlusIcon, SettingsIcon } from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  useReducer,
  useRef,
} from "react";

import { useOrderWhileOpen } from "../../hooks/useOrderWhileOpen";
import { useStableCallback } from "../../hooks/useStableCallback";
import { shortcutLabelForCommand } from "../../keybindings";
import {
  groupIconFallbacks,
  pickableProjectGroups,
} from "@t3tools/client-runtime/state/project-grouping";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { ProjectRowActions } from "../ProjectComboboxRow";
import { ProjectEnvironmentBadge } from "../ProjectEnvironmentBadge";
import { ProjectFavicon } from "../ProjectFavicon";
import { isProjectPinShortcut, ProjectPinButton } from "../ProjectPinButton";
import {
  ADD_PROJECT_SCOPE_ITEM_VALUE,
  filterSidebarProjectScopeItems,
  reduceSidebarProjectScopeMenuState,
} from "../Sidebar.logic";
import {
  scrollVirtualizedComboboxRowIntoView,
  VirtualizedComboboxList,
} from "../VirtualizedComboboxList";
import { Button } from "../ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
  useComboboxFilter,
} from "../ui/combobox";
import { TooltipScrollDismissArea } from "../ui/tooltip";
import { SidebarHeaderIconButton } from "./SidebarThreadHeader";

const PROJECT_SCOPE_ROW_HEIGHT = 32;
// Popup caps at 23rem (368px); subtracting the search input (~44px) and list padding (8px) leaves 316px.
const PROJECT_SCOPE_LIST_MAX_HEIGHT = 316;

interface ProjectScopeMenuItem {
  readonly value: string;
  readonly label: string;
}

function ProjectScopeRowIcon(props: { isSelected: boolean; children: ReactNode }) {
  return (
    <span className="relative flex shrink-0">
      {props.children}
      {props.isSelected ? (
        <span className="pointer-events-none absolute -right-1 -bottom-1 grid size-3 place-items-center rounded-full bg-primary ring-2 ring-popover">
          <CheckIcon className="size-2 text-primary-foreground" strokeWidth={4} aria-hidden />
        </span>
      ) : null}
    </span>
  );
}

export interface SidebarProjectScopeMenuProps {
  readonly projectGroups: readonly SidebarProjectSnapshot[];
  readonly scopedProjectGroups: readonly SidebarProjectSnapshot[];
  readonly projectScopeKeys: readonly string[];
  readonly showProjectEnvironments: boolean;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly environmentMachineById: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly canPinProject: (projectGroup: SidebarProjectSnapshot) => boolean;
  readonly onToggleProjectPin: (projectGroup: SidebarProjectSnapshot) => void;
  readonly onSetProjectScopeKeys: (keys: readonly string[]) => void;
  readonly onToggleProjectScopeKey: (key: string) => void;
  readonly onOpenAddProject: () => void;
  readonly onOpenProjectSettings: (projectGroup: SidebarProjectSnapshot) => void;
}

export function SidebarProjectScopeMenu({
  projectGroups,
  scopedProjectGroups,
  projectScopeKeys,
  showProjectEnvironments,
  primaryEnvironmentId,
  environmentMachineById,
  keybindings,
  canPinProject,
  onToggleProjectPin,
  onSetProjectScopeKeys,
  onToggleProjectScopeKey,
  onOpenAddProject,
  onOpenProjectSettings,
}: SidebarProjectScopeMenuProps) {
  const gt = useGT();
  const [menuState, dispatchMenu] = useReducer(reduceSidebarProjectScopeMenuState, {
    open: false,
    query: "",
  });
  const projectScopeFilter = useComboboxFilter();
  // Safari may click after Ctrl+click opens settings; suppress that selection until the picker reopens.
  const suppressNextScopeChangeRef = useRef(false);
  const returnFocusOnCloseRef = useRef(false);
  const highlightedProjectScopeKeyRef = useRef<string | null>(null);
  const listRef = useRef<LegendListRef | null>(null);

  const projectGroupByScopeKey = new Map(
    projectGroups.map((project) => [project.projectKey, project] as const),
  );
  const lookupProjectScopeItems: readonly ProjectScopeMenuItem[] = [
    { value: ADD_PROJECT_SCOPE_ITEM_VALUE, label: gt`Add project` },
    { value: "all", label: gt`All projects` },
    ...pickableProjectGroups(projectGroups).map((project) => ({
      value: project.projectKey,
      label: project.displayName,
    })),
  ];
  // Pinning from a row keeps rows in place while the menu is open.
  const projectScopeItems = useOrderWhileOpen(
    lookupProjectScopeItems,
    (item) => item.value,
    menuState.open,
  );
  const selectedProjectScopeItem =
    projectScopeKeys.length > 1
      ? null
      : (projectScopeItems.find((item) => item.value === (projectScopeKeys[0] ?? "all")) ??
        projectScopeItems.find((item) => item.value === "all")!);
  const filteredProjectScopeItems = filterSidebarProjectScopeItems({
    items: projectScopeItems,
    query: menuState.query,
    matches: (item, query) =>
      projectScopeFilter.contains(item, query, (candidate) => candidate.label),
  });
  const selectedProjectScopeIndex =
    selectedProjectScopeItem === null
      ? projectScopeKeys.length > 0
        ? filteredProjectScopeItems.findIndex((item) => item.value === projectScopeKeys[0])
        : -1
      : filteredProjectScopeItems.findIndex(
          (item) => item.value === selectedProjectScopeItem.value,
        );
  const pinShortcutLabel = shortcutLabelForCommand(keybindings, "thread.pin");

  const handleProjectSettings = useStableCallback(
    (
      event: ReactMouseEvent<HTMLElement> | ReactKeyboardEvent<HTMLInputElement>,
      projectGroup: SidebarProjectSnapshot,
    ) => {
      event.preventDefault();
      event.stopPropagation();
      suppressNextScopeChangeRef.current = true;
      dispatchMenu({ type: "project-settings-opened" });
      onOpenProjectSettings(projectGroup);
    },
  );

  const commitScopeSelection = (item: ProjectScopeMenuItem) => {
    if (item.value === ADD_PROJECT_SCOPE_ITEM_VALUE) {
      dispatchMenu({ type: "open-changed", open: false });
      onOpenAddProject();
    } else if (item.value === "all") {
      onSetProjectScopeKeys([]);
    } else {
      onSetProjectScopeKeys([item.value]);
    }
  };

  const renderScopeItem = (item: ProjectScopeMenuItem, index: number) => {
    if (item.value === ADD_PROJECT_SCOPE_ITEM_VALUE) {
      return (
        <ComboboxItem
          key={item.value}
          index={index}
          aria-posinset={index + 1}
          aria-setsize={filteredProjectScopeItems.length}
          hideIndicator
          value={item}
        >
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
        index={index}
        aria-posinset={index + 1}
        aria-setsize={filteredProjectScopeItems.length}
        hideIndicator
        value={item}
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
        <span className="min-w-0 truncate text-sm">{item.label}</span>
        {project && showProjectEnvironments ? (
          <ProjectEnvironmentBadge
            group={project}
            primaryEnvironmentId={primaryEnvironmentId}
            machineByEnvironmentId={environmentMachineById}
          />
        ) : null}
        {project ? (
          <ProjectRowActions
            pin={
              canPinProject(project) ? (
                <ProjectPinButton
                  name={project.displayName}
                  pinned={project.pinned}
                  shortcutLabel={pinShortcutLabel}
                  onToggle={() => onToggleProjectPin(project)}
                />
              ) : null
            }
            settings={
              <Button
                size="icon-xs"
                variant="ghost-muted"
                tabIndex={-1}
                aria-hidden="true"
                title={gt`Project settings for ${{ project: project.displayName }}`}
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  handleProjectSettings(event, project);
                }}
              >
                <SettingsIcon className="size-3.5" />
              </Button>
            }
          />
        ) : (
          // Keeps "All projects" as tall as the project rows.
          <span className="ml-auto size-7 shrink-0 sm:size-6" />
        )}
      </ComboboxItem>
    );
  };

  const listExtraData = {
    filteredProjectScopeItems,
    projectScopeKeys,
    projectGroupByScopeKey,
    showProjectEnvironments,
    primaryEnvironmentId,
    environmentMachineById,
    pinShortcutLabel,
    canPinProject,
    onToggleProjectPin,
  };

  return (
    <Combobox
      items={projectScopeItems}
      filteredItems={filteredProjectScopeItems}
      autoHighlight
      virtualized
      itemToStringLabel={(item) => item.label}
      isItemEqualToValue={(a, b) => a.value === b.value}
      open={menuState.open}
      onOpenChange={(open, eventDetails) => {
        if (eventDetails.isCanceled) return;
        returnFocusOnCloseRef.current = false;
        if (open) suppressNextScopeChangeRef.current = false;
        else highlightedProjectScopeKeyRef.current = null;
        dispatchMenu({ type: "open-changed", open });
      }}
      onItemHighlighted={(item, eventDetails) => {
        highlightedProjectScopeKeyRef.current = item?.value ?? null;
        if (!menuState.open || eventDetails.index < 0 || eventDetails.reason === "pointer") {
          return;
        }
        scrollVirtualizedComboboxRowIntoView(listRef.current, eventDetails.index);
      }}
      value={selectedProjectScopeItem}
      onValueChange={(item, eventDetails) => {
        if (suppressNextScopeChangeRef.current) {
          suppressNextScopeChangeRef.current = false;
          return;
        }
        if (!item) return;
        if (
          item.value !== ADD_PROJECT_SCOPE_ITEM_VALUE &&
          item.value !== "all" &&
          eventDetails.event instanceof MouseEvent &&
          eventDetails.event.shiftKey
        ) {
          // Canceling skips Base UI's commit, which would freeze the search query, and its close.
          eventDetails.cancel();
          onToggleProjectScopeKey(item.value);
        } else {
          commitScopeSelection(item);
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
          />
        }
      >
        {scopedProjectGroups.length > 1 ? (
          <span className="flex shrink-0">
            {scopedProjectGroups.slice(0, 2).map((project, index) => (
              <span
                key={project.projectKey}
                className={
                  index === 0 ? "flex" : "-ml-1 flex rounded-[25%] bg-sidebar ring-2 ring-sidebar"
                }
              >
                <ProjectFavicon
                  project={project}
                  fallbackProjects={groupIconFallbacks(project.memberProjects, project)}
                  className="size-3.5"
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
              className="size-4"
            />
          </span>
        ) : (
          <FolderIcon className="size-4" />
        )}
      </ComboboxTrigger>
      {/* Refocusing the trigger after a pointer close shows its focus ring and opens its tooltip. */}
      <ComboboxPopup
        align="start"
        collisionAvoidance={{ side: "flip", align: "shift" }}
        className="w-[min(18rem,var(--available-width))] overflow-hidden"
        finalFocus={(closeType) => {
          const shouldReturnFocus = closeType === "keyboard" || returnFocusOnCloseRef.current;
          returnFocusOnCloseRef.current = false;
          return shouldReturnFocus;
        }}
        render={<TooltipScrollDismissArea holdPositionOnExit />}
      >
        <ComboboxSearchInput
          aria-label={gt`Search projects`}
          placeholder={gt`Search projects...`}
          value={menuState.query}
          onKeyDown={(event) => {
            if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) {
              return;
            }
            const scopeKey = highlightedProjectScopeKeyRef.current;
            const project = scopeKey ? projectGroupByScopeKey.get(scopeKey) : null;
            // The thread pin shortcut pins the highlighted project here.
            if (project && canPinProject(project) && isProjectPinShortcut(event, keybindings)) {
              event.preventDefault();
              event.stopPropagation();
              onToggleProjectPin(project);
              return;
            }
            if (event.ctrlKey || event.altKey || event.metaKey) return;
            if (event.shiftKey && event.key === "Enter") {
              if (!project) return;
              event.preventDefault();
              onToggleProjectScopeKey(project.projectKey);
              return;
            }
            if (!event.shiftKey && event.key === "Enter") {
              const highlightedItem =
                scopeKey === null
                  ? null
                  : (filteredProjectScopeItems.find((candidate) => candidate.value === scopeKey) ??
                    null);
              if (!highlightedItem) return;
              (
                event as typeof event & { preventBaseUIHandler?: () => void }
              ).preventBaseUIHandler?.();
              event.preventDefault();
              event.stopPropagation();
              returnFocusOnCloseRef.current =
                highlightedItem.value !== ADD_PROJECT_SCOPE_ITEM_VALUE;
              dispatchMenu({ type: "open-changed", open: false });
              commitScopeSelection(highlightedItem);
              return;
            }
            if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) {
              return;
            }
            if (project) handleProjectSettings(event, project);
          }}
          onChange={(event) => {
            const nextQuery = event.target.value;
            dispatchMenu({
              type: "query-changed",
              query: nextQuery,
            });
            if (nextQuery.trim().length > 0) {
              void listRef.current?.scrollToOffset?.({ offset: 0, animated: false });
            }
          }}
        />
        <ComboboxEmpty>
          <T>No matching projects.</T>
        </ComboboxEmpty>
        <VirtualizedComboboxList
          listRef={listRef}
          items={filteredProjectScopeItems}
          keyExtractor={(item) => item.value}
          renderItem={renderScopeItem}
          estimatedItemSize={PROJECT_SCOPE_ROW_HEIGHT}
          maxHeight={PROJECT_SCOPE_LIST_MAX_HEIGHT}
          initialSelectedIndex={
            menuState.query.trim().length === 0 && selectedProjectScopeIndex >= 0
              ? selectedProjectScopeIndex
              : undefined
          }
          extraData={listExtraData}
          ariaMultiselectable
        />
      </ComboboxPopup>
    </Combobox>
  );
}
